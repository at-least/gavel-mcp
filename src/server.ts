// The MCP surface: the two oracle tools. Kept separate from the
// stdio bootstrap (index.ts) so tests can construct the server and
// exercise the full request path in-process.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runVerify } from "./mutate.js";
import { DEFAULT_TIMEOUT_SEC, runAcceptance } from "./runner.js";

// The version the host sees at initialize must never drift from the
// package, so package.json is the single source of truth. Plain
// readFileSync + JSON.parse: the JSON import-attribute syntax moves
// across the supported Node range.
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

export function buildServer(): McpServer {
  const server = new McpServer({ name: "gavel", version });

  server.tool(
    "gavel_acceptance",
    [
      "Run an acceptance command cold and report the mechanical verdict.",
      "The command must be one self-contained shell command; it runs from the project root via the platform shell.",
      "Exit code 0 is the only passing verdict — never paraphrase or pre-empt it.",
      "Signal deaths report 128+signal; a spawn failure reports -1; 127 means the command was not found.",
      "Output is raw merged stdout+stderr (head+tail when truncated).",
    ].join(" "),
    {
      cmd: z
        .string()
        .min(1)
        .describe(
          "Self-contained acceptance command, e.g. `go test ./...` or `make check`. Must assert intent, not recapitulate the implementation.",
        ),
      cwd: z
        .string()
        .optional()
        .describe(
          "Absolute working directory. Default: the server's cwd (hosts spawn it at the workspace root).",
        ),
      timeout_sec: z
        .number()
        .int()
        .min(1)
        .max(3600)
        .optional()
        .describe(
          `Kill the run after this many seconds (default ${DEFAULT_TIMEOUT_SEC}).`,
        ),
    },
    async ({ cmd, cwd, timeout_sec }) => {
      const res = await runAcceptance(cmd, { cwd, timeoutSec: timeout_sec });
      const bits = [
        `verdict=${res.passed ? "pass" : "FAIL"}`,
        `exit=${res.exitCode}`,
        `dur=${(res.durationMs / 1000).toFixed(1)}s`,
      ];
      if (res.signal) bits.push(`signal=${res.signal}`);
      if (res.timedOut) bits.push("timeout=killed");
      if (res.refused) bits.push("refused");
      return {
        content: [
          {
            type: "text" as const,
            text: `${bits.join(" ")}\n----- output -----\n${res.output}`,
          },
        ],
        structuredContent: {
          passed: res.passed,
          exit_code: res.exitCode,
          duration_ms: res.durationMs,
          refused: res.refused ?? null,
          output: res.output,
        },
      };
    },
  );

  server.tool(
    "gavel_verify",
    [
      "The mutation gate — escalated verification beyond gavel_acceptance, for high-stakes changes.",
      "Re-runs the acceptance on the clean tree first (must be green), then reads the uncommitted work (git diff HEAD plus untracked files; git state is never modified), deletes one added line at a time (up to k, default 8), and requires every mutant to turn the acceptance red.",
      "A survivor (green twice with a line deleted) means the acceptance does not cover the change: FAIL.",
      "First-green-then-red counts as a flaky acceptance — killed, tallied separately, not a coverage hole.",
      "Mutated files are restored byte-exact; a skipped pass is an abstention, not an acquittal — report the skip reason.",
    ].join(" "),
    {
      cmd: z
        .string()
        .min(1)
        .describe(
          "Acceptance command — self-contained, cold-runnable from the repo root.",
        ),
      cwd: z
        .string()
        .optional()
        .describe("Absolute working directory (default: the server's cwd)."),
      timeout_sec: z
        .number()
        .int()
        .min(1)
        .max(3600)
        .optional()
        .describe(`Per-run timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}).`),
      k: z
        .number()
        .int()
        .min(1)
        .max(256)
        .optional()
        .describe(
          "Max mutants (default 8); when the diff has more candidate lines, they are evenly sampled.",
        ),
    },
    async ({ cmd, cwd, timeout_sec, k }) => {
      const r = await runVerify(cmd, {
        cwd,
        timeoutSec: timeout_sec,
        k,
      });
      const bits = [
        `verdict=${r.passed ? "pass" : "FAIL"}`,
        `killed=${r.killed}`,
        `survivors=${r.survivors.length}`,
        `flaky=${r.flaky}`,
        `runs=${r.runs}`,
      ];
      if (r.skipped) bits.push(`skipped="${r.skipped}"`);
      if (r.refused) bits.push("refused");
      return {
        content: [{ type: "text" as const, text: `${bits.join(" ")}\n${r.output}` }],
        structuredContent: {
          passed: r.passed,
          skipped: r.skipped ?? null,
          refused: r.refused ?? null,
          clean_passed: r.clean.passed,
          clean_exit_code: r.clean.exitCode,
          killed: r.killed,
          survivors: r.survivors,
          flaky: r.flaky,
          runs: r.runs,
          output: r.output,
        },
      };
    },
  );

  return server;
}
