import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runVerify } from "./mutate.js";

const GIT_ID = ["-c", "user.email=t@t", "-c", "user.name=t"];

function git(repo: string, ...args: string[]) {
  execFileSync("git", [...GIT_ID, ...args], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function mkRepo(): string {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), "gavel-mut-"));
  git(repo, "init", "-q");
  return repo;
}

function commitBase(repo: string) {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
}

test("all mutants killed across two hunks; tree restored", async () => {
  const repo = mkRepo();
  const f = join(repo, "f");
  writeFileSync(f, "one\ntwo\nthree\nfour\nfive\nsix\n");
  commitBase(repo);
  const after = "one\ntwo\nalpha\nthree\nfour\nfive\nbeta\nsix\n";
  writeFileSync(f, after);
  const r = await runVerify("grep -q alpha f && grep -q beta f", {
    cwd: repo,
  });
  assert.equal(r.passed, true);
  assert.equal(r.killed, 2);
  assert.equal(r.survivors.length, 0);
  assert.equal(r.flaky, 0);
  assert.equal(r.runs, 3); // clean + 2 mutants, each killed on first run
  assert.equal(r.clean.passed, true);
  assert.equal(readFileSync(f, "utf8"), after); // tree left == staged output
});

test("uncovered line survives → FAIL with evidence", async () => {
  const repo = mkRepo();
  const f = join(repo, "f");
  writeFileSync(f, "base\n");
  commitBase(repo);
  writeFileSync(f, "base\nalpha\nbeta\ngamma\n");
  const r = await runVerify("grep -q alpha f && grep -q beta f", {
    cwd: repo,
  });
  assert.equal(r.passed, false);
  assert.equal(r.survivors.length, 1);
  assert.ok(r.survivors[0].includes("gamma"));
  assert.equal(r.flaky, 0);
  assert.equal(r.killed, 2); // alpha and beta were killed
});

test("two-run survivor protocol: green-then-red is flaky, green-green is survivor", async () => {
  const repo = mkRepo();
  // Counter OUTSIDE the repo: it must never enter the staged diff.
  const ctrDir = mkdtempSync(join(realpathSync(tmpdir()), "gavel-ctr-"));
  const ctr = join(ctrDir, "n");
  // Deterministic alternation: pass unless run number is a multiple of 3.
  // Run sequence: clean=1(pass), mutant1=2(pass)→confirm=3(fail)=flaky,
  // mutant2=4(pass)→confirm=5(pass)=survivor.
  writeFileSync(
    join(repo, "acc.sh"),
    [
      "#!/bin/sh",
      `n=$(cat ${JSON.stringify(ctr)} 2>/dev/null || echo 0)`,
      "n=$((n+1))",
      `echo $n > ${JSON.stringify(ctr)}`,
      '[ "$((n % 3))" -ne 0 ]',
      "",
    ].join("\n"),
  );
  writeFileSync(join(repo, "f"), "base\n");
  commitBase(repo);
  writeFileSync(join(repo, "f"), "base\nlineOne\nlineTwo\n");
  const r = await runVerify(`sh ${JSON.stringify(join(repo, "acc.sh"))}`, {
    cwd: repo,
  });
  assert.equal(r.passed, false);
  assert.equal(r.survivors.length, 1);
  assert.ok(r.survivors[0].includes("lineTwo"));
  assert.equal(r.flaky, 1);
  assert.equal(r.killed, 1); // the flaky mutant counts as killed
  assert.equal(r.runs, 5); // clean + 2 + 2 confirmations
});

test("red acceptance on clean tree → gate not run", async () => {
  const repo = mkRepo();
  writeFileSync(join(repo, "f"), "base\n");
  commitBase(repo);
  writeFileSync(join(repo, "f"), "base\nnew\n");
  const r = await runVerify("grep -q missing f", { cwd: repo });
  assert.equal(r.passed, false);
  assert.equal(r.clean.passed, false);
  assert.equal(r.killed, 0);
  assert.match(r.output, /red on clean tree/);
});

test("no HEAD baseline → skipped, passes open", async () => {
  const repo = mkRepo();
  writeFileSync(join(repo, "f"), "one\n");
  const r = await runVerify("test -d .", { cwd: repo });
  assert.equal(r.passed, true);
  assert.match(r.skipped ?? "", /no HEAD baseline/);
});

test("no diff → no candidates, passes open", async () => {
  const repo = mkRepo();
  writeFileSync(join(repo, "f"), "one\n");
  commitBase(repo);
  const r = await runVerify("test -d .", { cwd: repo });
  assert.equal(r.passed, true);
  assert.match(r.skipped ?? "", /no candidates/);
});

test("skip globs: markdown is never mutated", async () => {
  const repo = mkRepo();
  writeFileSync(join(repo, "notes.md"), "old\n");
  writeFileSync(join(repo, "f"), "old\n");
  commitBase(repo);
  writeFileSync(join(repo, "notes.md"), "old\nnewnote\n");
  writeFileSync(join(repo, "f"), "old\nnewcode\n");
  const r = await runVerify("grep -q newcode f", { cwd: repo });
  assert.equal(r.passed, true);
  assert.equal(r.killed, 1); // only f:newcode; notes.md was skipped
});

test("k bounds the gate via even sampling", async () => {
  const repo = mkRepo();
  writeFileSync(join(repo, "f"), "");
  commitBase(repo);
  writeFileSync(join(repo, "f"), "l1\nl2\nl3\nl4\nl5\nl6\n");
  const acc = ["l1", "l2", "l3", "l4", "l5", "l6"]
    .map((l) => `grep -q ${l} f`)
    .join(" && ");
  const r = await runVerify(acc, { cwd: repo, k: 3 });
  assert.equal(r.passed, true);
  assert.equal(r.killed, 3); // only the 3 sampled mutants ran
  assert.equal(r.runs, 4); // clean + 3
});

test("untracked new files are gated too", async () => {
  const repo = mkRepo();
  writeFileSync(join(repo, "f"), "base\n");
  commitBase(repo);
  writeFileSync(join(repo, "g"), "alpha\nbeta\n");
  const r = await runVerify("grep -q alpha g && grep -q beta g", {
    cwd: repo,
  });
  assert.equal(r.passed, true);
  assert.equal(r.killed, 2);
  assert.equal(readFileSync(join(repo, "g"), "utf8"), "alpha\nbeta\n");
});

test("survivor in an untracked file fails the gate", async () => {
  const repo = mkRepo();
  writeFileSync(join(repo, "f"), "base\n");
  commitBase(repo);
  writeFileSync(join(repo, "g"), "alpha\nbeta\ngamma\n");
  const r = await runVerify("grep -q alpha g && grep -q beta g", {
    cwd: repo,
  });
  assert.equal(r.passed, false);
  assert.equal(r.survivors.length, 1);
  assert.ok(r.survivors[0].includes("gamma"));
});

test("git index is untouched — nothing gets staged", async () => {
  const repo = mkRepo();
  writeFileSync(join(repo, "f"), "base\n");
  commitBase(repo);
  writeFileSync(join(repo, "f"), "base\nalpha\n");
  const r = await runVerify("grep -q alpha f", { cwd: repo });
  assert.equal(r.passed, true);
  const staged = execFileSync("git", ["diff", "--cached", "--name-only"], {
    cwd: repo,
  }).toString();
  assert.equal(staged, "");
});
