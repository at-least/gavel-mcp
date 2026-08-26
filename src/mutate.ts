import { spawn } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runAcceptance } from "./runner.js";

// The mutation gate, redesigned for the oracle boundary. Essence:
// take the uncommitted work, delete one added line at a time, and
// require the acceptance to turn red for every deletion. A surviving
// mutant means the acceptance does not cover the change.
//
// Deliberately NOT a port of gavel/mutate. The scheduler's gate
// stages the builder's output (git add -A) and restores via
// git checkout -- because it owns the tree between dispatch and
// checkpoint. This tool runs inside the CALLER's working tree, where
// staging the caller's files is a side effect an oracle has no right
// to. Instead: tracked changes from `git diff HEAD`, untracked files
// from `git ls-files --others` (both read-only), and every mutant is
// restored by writing the exact original bytes back. Git state is
// never modified. (Corollary: a hard crash mid-gate can leave one
// file mutated — rerun the gate or `git restore`. The scheduler
// version had the same window between mutate and checkout.)
//
// The two-run survivor protocol is kept verbatim — it is the core:
// first-run red = killed (a phantom kill never blocks); first-run
// green = confirm once on the SAME mutated tree: green again →
// survivor, green-then-red → flaky acceptance, counted as killed and
// tallied separately so it is not mistaken for a coverage hole.

export interface VerifyOptions {
  cwd?: string;
  timeoutSec?: number;
  k?: number;
}

export interface VerifyResult {
  passed: boolean;
  // Non-empty when the gate abstained (git read failure, no HEAD
  // baseline, no candidates, restore failure with no survivors):
  // a git quirk must not block work whose cold acceptance passed.
  skipped?: string;
  // Non-empty when the acceptance command was refused by the lint —
  // never executed, never measured. Not a coverage verdict.
  refused?: string;
  clean: { passed: boolean; exitCode: number };
  killed: number;
  survivors: string[]; // "file:line: content" evidence
  flaky: number;
  runs: number; // total acceptance runs, including the clean pre-check
  output: string;
}

const DEFAULT_K = 8;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

// Files whose lines are never mutated. The Go version matches these
// with a doublestar glob engine; the default set only ever needs
// three shapes — exact names, name suffixes, directory segments.
const SKIP_EXACT = [
  "go.mod",
  "go.sum",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
];
const SKIP_SUFFIX = [".md", ".markdown", ".txt", ".gen.go", ".min.js", ".min.css"];
const SKIP_DIR = ["vendor", "node_modules", ".gavel", ".fable"];

function skippedPath(path: string): boolean {
  if (SKIP_EXACT.includes(path)) return true;
  if (SKIP_SUFFIX.some((s) => path.endsWith(s))) return true;
  return path.split("/").some((seg) => SKIP_DIR.includes(seg));
}

interface Mutant {
  file: string; // repo-relative path
  line: number; // 1-based line number in the working-tree file
  content: string; // the line content (without trailing newline)
}

function git(repo: string, args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    const p = spawn("git", args, {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const cap = (b: Buffer) => {
      out += b.toString("utf8");
    };
    p.stdout!.on("data", cap);
    p.stderr!.on("data", cap);
    p.on("error", rej);
    p.on("close", (code) => {
      if (code === 0) res(out);
      else rej(new Error(`git ${args.join(" ")}: ${out.trim()}`));
    });
  });
}

const emsg = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export async function runVerify(
  cmd: string,
  opts: VerifyOptions = {},
): Promise<VerifyResult> {
  const repo = resolve(opts.cwd ?? process.cwd());
  const k = opts.k && opts.k > 0 ? Math.min(opts.k, 256) : DEFAULT_K;
  let runs = 0;

  // The gate only means something on a green tree: a broken acceptance
  // would "kill" every mutant and pass vacuously.
  const clean = await runAcceptance(cmd, {
    cwd: repo,
    timeoutSec: opts.timeoutSec,
  });
  runs++;
  if (!clean.passed) {
    const common = {
      killed: 0,
      survivors: [] as string[],
      flaky: 0,
      runs,
      clean: { passed: false, exitCode: clean.exitCode },
    };
    if (clean.refused) {
      return {
        ...common,
        passed: false,
        refused: clean.refused,
        output: `acceptance refused: ${clean.refused}; mutation gate not run`,
      };
    }
    return {
      ...common,
      passed: false,
      output: `acceptance red on clean tree (exit ${clean.exitCode}); mutation gate not run`,
    };
  }
  const cleanInfo = { passed: true, exitCode: clean.exitCode };
  const runAcc = async () => {
    const r = await runAcceptance(cmd, {
      cwd: repo,
      timeoutSec: opts.timeoutSec,
    });
    runs++;
    return r;
  };
  const abstain = (why: string): VerifyResult => ({
    passed: true,
    skipped: why,
    clean: cleanInfo,
    killed: 0,
    survivors: [],
    flaky: 0,
    runs,
    output: why,
  });

  const mutants = await collectMutants(repo);
  if (typeof mutants === "string") return abstain(mutants);

  const gate = await gateLoop(repo, sample(mutants, k), runAcc);
  return summarize(cleanInfo, runs, gate);
}

// collectMutants reads the uncommitted work and returns the candidate
// lines to mutate. A string return is an abstention reason: no HEAD
// baseline to diff against, a git read failure, or nothing semantic
// to mutate — the gate cannot run, which is not a verdict.
async function collectMutants(repo: string): Promise<Mutant[] | string> {
  try {
    // A HEAD commit is required: the diff is work-vs-last-commit.
    await git(repo, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    return "no HEAD baseline; skipped";
  }
  try {
    const diff = await git(repo, [
      "diff",
      "HEAD",
      "--unified=0",
      "--no-color",
      "--no-prefix",
    ]);
    const untracked = (await git(repo, ["ls-files", "--others", "--exclude-standard"]))
      .split("\n")
      .filter(Boolean);
    const candidates = await collectCandidates(repo, diff, untracked);
    return candidates.length === 0 ? "no candidates" : candidates;
  } catch (e) {
    return `git read failed: ${emsg(e)}`;
  }
}

interface GateOutcome {
  killed: number;
  flaky: number;
  survivors: string[];
  flakyEv: string[];
  abort: string;
}

// gateLoop runs the two-run survivor protocol for each mutant: delete
// the line, run the acceptance, confirm a first-run green once on the
// same mutated tree, restore the original bytes. A restore failure
// aborts the loop — continuing would measure the remaining mutants
// against a mutated tree — but the tallies so far stand.
async function gateLoop(
  repo: string,
  candidates: Mutant[],
  runAcc: () => Promise<{ passed: boolean }>,
): Promise<GateOutcome> {
  const out: GateOutcome = {
    killed: 0,
    flaky: 0,
    survivors: [],
    flakyEv: [],
    abort: "",
  };
  for (const c of candidates) {
    const original = await applyMutant(repo, c);
    if (original === null) continue; // stale candidate or unwritable — skip
    const first = await runAcc();
    if (!first.passed) {
      out.killed++;
    } else {
      const confirm = await runAcc();
      if (confirm.passed) {
        out.survivors.push(`${c.file}:${c.line}: ${c.content}`);
      } else {
        out.killed++;
        out.flaky++;
        out.flakyEv.push(
          `${c.file}:${c.line}: ${c.content} [flaky acceptance — green, then red on the confirm re-run; counted as killed, not a coverage hole]`,
        );
      }
    }
    try {
      await writeFile(resolve(repo, c.file), original);
    } catch (e) {
      out.abort = `restore failed: ${emsg(e)}`;
      break;
    }
  }
  return out;
}

function summarize(
  clean: VerifyResult["clean"],
  runs: number,
  gate: GateOutcome,
): VerifyResult {
  const { killed, flaky, survivors, flakyEv } = gate;
  const passed = survivors.length === 0;
  let output: string;
  if (gate.abort && !passed) {
    output = `restore failed after ${killed} killed / ${survivors.length} survivors: ${gate.abort}`;
  } else if (gate.abort) {
    output = `restore failed, gate aborted after ${killed} killed: ${gate.abort}`;
  } else if (flaky > 0) {
    output = `${killed} killed / ${survivors.length} survivors / ${flaky} flaky`;
  } else {
    output = `${killed} killed / ${survivors.length} survivors`;
  }
  if (flakyEv.length > 0) output += "\n" + flakyEv.join("\n");
  if (survivors.length > 0) output += "\nsurvivors:\n" + survivors.join("\n");
  return { passed, clean, killed, survivors, flaky, runs, output };
}

async function collectCandidates(
  repo: string,
  diff: string,
  untracked: string[],
): Promise<Mutant[]> {
  const out = parseDiff(diff);
  // Untracked files are entirely "added": every semantic line is a
  // candidate, numbered by its position in the file.
  for (const f of untracked) {
    if (skippedPath(f)) continue;
    const p = resolve(repo, f);
    const st = await stat(p).catch(() => null);
    if (!st?.isFile() || st.size > MAX_FILE_BYTES) continue;
    const lines = (await readFile(p)).toString("utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (isSemantic(lines[i])) out.push({ file: f, line: i + 1, content: lines[i] });
    }
  }
  return out;
}

// parseDiff extracts added (+) lines from a unified diff with no
// context (--unified=0). newLine tracks the new-file line number: "+"
// lines record a candidate and advance it, "-" lines do not advance.
function parseDiff(diff: string): Mutant[] {
  const out: Mutant[] = [];
  let file = "";
  let newLine = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      // "+++ b/file" (or no-prefix "+++ file"); strip b/ and quotes.
      let p = raw.slice(4);
      if (p.startsWith("b/")) p = p.slice(2);
      file = p.replace(/^"|"$/g, "");
      newLine = 0;
    } else if (raw.startsWith("@@ ")) {
      newLine = parseHunkNewStart(raw);
    } else if (raw.startsWith("+") && file !== "") {
      const content = raw.slice(1);
      if (newLine > 0 && isSemantic(content) && !skippedPath(file)) {
        out.push({ file, line: newLine, content });
      }
      newLine++;
    } else if (raw.startsWith("-")) {
      // Removed line; new-file counter does not advance.
    } else if (raw.startsWith(" ") && !raw.startsWith("diff ")) {
      if (newLine > 0) newLine++;
    }
  }
  return out;
}

// parseHunkNewStart extracts the `+c` start from `@@ -a,b +c,d @@ctx`.
// Returns 0 on parse failure (caller treats 0 as "not in a hunk yet").
function parseHunkNewStart(line: string): number {
  const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

// isSemantic reports whether a line is worth mutating. Trivial lines
// (blank, comments, pure braces/brackets) are excluded because
// deleting them rarely changes behavior, producing false survivors.
function isSemantic(line: string): boolean {
  const t = line.trim();
  if (t === "") return false;
  if (t.length >= 2 && ["//", "/*", "*/", "* ", "--"].includes(t.slice(0, 2))) {
    return false;
  }
  if (t.startsWith("*") && t.length > 1 && (t[1] === " " || t[1] === "/")) {
    return false;
  }
  if (t.startsWith("#")) return false;
  for (const r of t) {
    if (!"{}()[];,".includes(r)) return true;
  }
  return false;
}

// sample picks up to k candidates, evenly spaced across the input so
// the gate does not only mutate the first hunk.
function sample(candidates: Mutant[], k: number): Mutant[] {
  if (candidates.length <= k) return candidates;
  const out: Mutant[] = [];
  const step = candidates.length / k;
  for (let i = 0; i < k; i++) {
    let idx = Math.floor(i * step);
    if (idx >= candidates.length) idx = candidates.length - 1;
    out.push(candidates[idx]);
  }
  return out;
}

function lineStarts(buf: Buffer): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) starts.push(i + 1);
  }
  return starts;
}

// applyMutant deletes line c.line from the working-tree file and
// returns the ORIGINAL bytes for restore. Byte-level, so non-UTF8
// content survives the round trip. Returns null when the candidate is
// stale (file changed under us, content no longer matches) or the
// mutant could not be written — the caller skips it.
async function applyMutant(repo: string, c: Mutant): Promise<Buffer | null> {
  const path = resolve(repo, c.file);
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch {
    return null;
  }
  const starts = lineStarts(buf);
  if (c.line < 1 || c.line > starts.length) return null;
  const s = starts[c.line - 1];
  const e = c.line < starts.length ? starts[c.line] : buf.length;
  const got = buf
    .subarray(s, e)
    .toString("utf8")
    .replace(/\r?\n$/, "");
  if (got !== c.content && got.trim() !== c.content.trim()) return null;
  try {
    await writeFile(path, Buffer.concat([buf.subarray(0, s), buf.subarray(e)]));
  } catch {
    return null;
  }
  return buf;
}
