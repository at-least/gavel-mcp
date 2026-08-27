// The MCP surface: one oracle tool. gavel_acceptance cold-runs the
// command; exit code 0 is the only passing verdict. Kept separate
// from the stdio bootstrap (index.ts) so tests can construct the
// server and exercise the full request path in-process.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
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

  return server;
}
