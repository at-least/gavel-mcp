import { spawn, type ChildProcess } from "node:child_process";
import { constants as osConstants } from "node:os";
import { resolve } from "node:path";
import { lintAcceptance } from "./lint.js";

export interface AcceptanceOptions {
  cwd?: string;
  timeoutSec?: number;
}

export interface AcctResult {
  passed: boolean;
  // 0..255 normally; 128+signal on Unix signal death (139 = SIGSEGV —
  // a segfault is a different diagnosis than an assertion failure);
  // -1 on spawn failure. "fail" is not one failure mode, and the
  // caller's next move depends on the distinction.
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
  // Non-empty when the command was NEVER executed: the lint refused it
  // (trivially true / destructive / invalid syntax). exitCode is -1;
  // this field disambiguates from a spawn failure.
  refused?: string;
}

// Signal deaths encode as 128+n (what sh itself would report); the
// number comes from os.constants.signals, no hand-rolled table.
const signalNum = (name: string): number =>
  (osConstants.signals as Record<string, number>)[name] ?? 0;

const HEAD_KEEP = 2048;
const TAIL_KEEP = 18 * 1024;
const REPORT_CAP = HEAD_KEEP + TAIL_KEEP;
// Memory guard: a runaway acceptance (infinite output) must not OOM the
// oracle; bytes past this are counted, not stored.
const STORE_CAP = 8 * 1024 * 1024;

export const DEFAULT_TIMEOUT_SEC = 600;

export async function runAcceptance(
  cmd: string,
  opts: AcceptanceOptions = {},
): Promise<AcctResult> {
  // Single choke point: every execution path (the tool, the gate's
  // clean pre-check, every mutant re-run) goes through the lint.
  const lint = lintAcceptance(cmd);
  if (!lint.pass) {
    return {
      passed: false,
      exitCode: -1,
      signal: null,
      timedOut: false,
      durationMs: 0,
      output: `[gavel] acceptance refused: ${lint.reason}\n`,
      refused: lint.reason,
    };
  }
  const cwd = resolve(opts.cwd ?? process.cwd());
  const timeoutMs = (opts.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
  const posix = process.platform !== "win32";

  return new Promise((resolveP) => {
    const child = spawn(cmd, {
      shell: true, // platform shell: sh -c on Unix, cmd.exe on Windows
      cwd,
      detached: posix, // own process group, so a timeout kills the whole tree
      // stdin closed: an acceptance that reads stdin must hang and get
      // killed, never siphon input meant for the MCP transport.
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GAVEL_ACCEPTANCE: "1" },
    });

    const start = Date.now();
    const chunks: Buffer[] = [];
    let stored = 0;
    let overflow = 0;
    let settled = false;
    let timedOut = false;

    const capture = (b: Buffer) => {
      if (stored < STORE_CAP) {
        chunks.push(b);
        stored += b.length;
      } else {
        overflow += b.length;
      }
    };
    child.stdout!.on("data", capture);
    child.stderr!.on("data", capture);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    const finish = (
      r: { exitCode: number; signal: string | null; timedOut: boolean },
      prefix = "",
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks);
      resolveP({
        passed: r.exitCode === 0,
        ...r,
        durationMs: Date.now() - start,
        output: prefix + renderOutput(raw, overflow),
      });
    };

    child.on("error", (err) => {
      // Spawn failure (missing shell, bad cwd) is -1, not a shell exit
      // status — it says nothing about the acceptance itself.
      finish(
        { exitCode: -1, signal: null, timedOut: false },
        `[gavel] spawn failure: ${err.message}\n`,
      );
    });

    child.on("close", (code, signal) => {
      let exitCode: number;
      if (signal) exitCode = 128 + signalNum(signal);
      else exitCode = code ?? -1;
      finish({ exitCode, signal, timedOut });
    });
  });
}

function killTree(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL"); // the detached group
    } catch {
      child.kill("SIGKILL");
    }
  } else {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  }
}

function renderOutput(raw: Buffer, overflow: number): string {
  let out: string;
  if (raw.length > REPORT_CAP) {
    out =
      raw.subarray(0, HEAD_KEEP).toString("utf8") +
      `\n…[gavel] output truncated: kept first ${HEAD_KEEP} and last ${TAIL_KEEP} of ${raw.length} bytes…\n` +
      raw.subarray(raw.length - TAIL_KEEP).toString("utf8");
  } else {
    out = raw.toString("utf8");
  }
  if (overflow > 0) {
    out += `\n…[gavel] output exceeded ${STORE_CAP} bytes; ${overflow} bytes dropped…`;
  }
  return out;
}
