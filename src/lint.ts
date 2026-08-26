// A pre-execution filter for exactly one failure mode: an acceptance
// command that cannot fail. This is the structural first layer
// against hollow acceptance — the oracle refuses to even run a
// tautology, so no green receipt can be minted from one.
//
// gavel/core/accept_lint.go also screens destructive patterns and
// shell syntax; both are deliberately dropped here. A syntax error
// fails identically when executed — running the command IS the check
// — and policing dangerous commands is the host permission layer's
// job, not the verdict layer's (Go's rm -rf patterns also
// false-positive on legitimate absolute-path cleanup like
// "rm -rf /tmp/build"). The lint catches lazy, not adversarial; the
// mutation gate remains the correctness mechanism.

export interface LintResult {
  pass: boolean;
  reason: string;
}

const TRUNC = 40;
const trunc = (s: string): string =>
  s.length > TRUNC ? s.slice(0, TRUNC) + "…" : s;

// Exact commands that always exit 0.
const TAUTOLOGIES = [
  "true",
  ":",
  "exit 0",
  "exit 0;",
  "exit",
  "pass",
  "ok",
  "yes",
];

// Real-check tokens: their presence means the command contains an
// actual assertion that can fail. "test -f x && true" is NOT trivial
// (test can fail); "sleep 1 && true" is.
const REAL_CHECKS = [
  "test ", "[ ", "[[ ", "grep ", "diff ", "find ", "make ",
  "go ", "npm ", "pnpm ", "node ", "python ", "pytest", "jest",
  "vitest", "tsc ", "cargo ", "rustc ", "eslint", "ruff ",
  "shellcheck",
];

export function lintAcceptance(cmd: string): LintResult {
  const trimmed = cmd.trim();
  if (trimmed === "") {
    return { pass: false, reason: "empty acceptance command" };
  }
  const lower = trimmed.toLowerCase();

  if (TAUTOLOGIES.includes(trimmed)) {
    return { pass: false, reason: `trivially true: ${trunc(trimmed)}` };
  }
  if (isJustEcho(trimmed, lower)) {
    return {
      pass: false,
      reason: `trivially true (bare echo/printf): ${trunc(trimmed)}`,
    };
  }
  if (
    lower.includes("true") || lower.includes(" : ") || lower.startsWith(": ")
  ) {
    if (!REAL_CHECKS.some((rc) => lower.includes(rc))) {
      return {
        pass: false,
        reason: `trivially true (no real check): ${trunc(trimmed)}`,
      };
    }
  }
  return { pass: true, reason: "" };
}

// isJustEcho: the command reduces to a bare echo/printf (with optional
// arguments and redirects) that will always exit 0. Any chaining
// operator means another command could fail, so it is not "just echo"
// ("echo building && go test ./..." is a legitimate acceptance).
function isJustEcho(cmd: string, lower: string): boolean {
  if (/[;&|]/.test(cmd)) return false;
  const first = lower.split(/\s+/)[0];
  return first === "echo" || first === "printf";
}
