# gavel-mcp

The gavel acceptance oracle as an MCP server: two tools that turn an
agent's "done" into a receipt. `gavel_acceptance` cold-runs a command
and reports the exit code; `gavel_verify` mutation-gates the diff
behind it. Exit code 0 is the only passing verdict.

## Setup

### 1. Build

Requires Node ≥ 20 and git.

```
cd gavel-mcp
npm install
npm run build        # → dist/index.js
```

`dist/` is gitignored — every fresh clone needs this step before the
server can start.

### 2. Wire it into ZCode

Workspace scope (recommended — versioned with the repo, auto-connected
on session start). Create `<repo>/.zcode/config.json`:

```json
{
  "mcp": {
    "servers": {
      "gavel": {
        "command": "node",
        "args": ["/ABS/PATH/TO/gavel-mcp/dist/index.js"]
      }
    }
  }
}
```

- The path must be **absolute**.
- User scope instead (applies to every workspace): put the same
  `mcp.servers` object in `~/.zcode/cli/config.json`.
- Once published to npm, replace the command with
  `"command": "npx", "args": ["-y", "gavel-mcp"]`.
- Any other MCP host works too; only the config shape differs.

### 3. Restart the session

MCP servers connect at session start. An already-running session will
not pick the server up.

### 4. Verify

- ZCode: **Settings → MCP** shows `gavel` connected with two tools.
- Or simply ask the agent to call `gavel_acceptance` with
  `cmd: "test -d ."` — expect `verdict=pass exit=0`.

### 5. The rule (AGENTS.md)

The tools are the structure; the rule tells the agent when to use
them. Drop this into `<repo>/AGENTS.md`:

```markdown
## Acceptance (gavel oracle)

- Before claiming any non-trivial change is done (behavior change, bug
  fix, new feature):
  1. Write one self-contained acceptance command that runs cold from
     the repo root.
  2. Call `gavel_acceptance` with it.
  3. Done means exit code 0. Report the verdict and the command itself.
- For high-stakes changes, escalate to `gavel_verify`.
- Acceptance states intent (what should happen), never recapitulates
  the implementation (what happens to happen).
- Never substitute a description of test results for an actual run.
- A refused command was never run; a skipped gate abstained — report
  both verbatim, and never claim coverage from a skipped gate.
```

## The contract

The oracle never trusts a paraphrased result — it runs the command
itself, so a red acceptance cannot be narrated green. Three structural
layers, cheapest first:

1. **Lint** (`src/lint.ts`): a command that cannot fail (`true`,
   `exit 0`, bare echo/printf, `x && true` with no real check in it)
   is refused before execution — `passed: false`, `refused: <reason>`,
   no receipt minted. The Go linter's syntax and destructive-pattern
   checks are deliberately dropped: syntax fails identically when
   executed, and policing dangerous commands is the host permission
   layer's job, not the verdict layer's.
2. **Cold run** (`src/runner.ts`): the command runs via the platform
   shell from the project root; exit code 0 is the only pass. Signal
   deaths report 128+signal, spawn failure -1, command-not-found 127.
3. **Mutation gate** (`src/mutate.ts`): deletes added lines one at a
   time and requires the acceptance to notice every deletion.

Receipt semantics: `refused` = never executed; `skipped` = the gate
abstained (no HEAD baseline, no candidates, git read failure) — an
abstention, not an acquittal. Report both verbatim.

## Tools

### `gavel_acceptance(cmd, cwd?, timeout_sec?)`

→ `{ passed, exit_code, duration_ms, refused, output }`

- `output`: merged stdout+stderr, raw; head+tail with a marker when
  longer than ~20 KB.
- A timeout kills the whole process tree and fails the run.

### `gavel_verify(cmd, cwd?, timeout_sec?, k?)`

The mutation gate, redesigned for the oracle boundary (deliberately
not a port of `gavel/mutate`). Flow:

1. Re-runs the acceptance on the clean tree — must be green, else FAIL
   without mutating.
2. Reads the uncommitted work: tracked changes from `git diff HEAD`,
   untracked files from `git ls-files --others`. **Git state is never
   modified** — no staging, no checkout.
3. Deletes one semantic added line at a time (docs, lockfiles, vendor
   and generated code are skipped; evenly sampled up to `k`, default
   8) and re-runs the acceptance for each mutant.
4. Red on first run → killed. Green → confirm with one more run on the
   same mutated tree: green twice → **survivor** (the acceptance does
   not cover this line) → FAIL; green-then-red → **flaky** acceptance,
   counted as killed and tallied separately.

→ `{ passed, skipped, refused, clean_passed, clean_exit_code,
  killed, survivors[], flaky, runs, output }`

Every mutant is restored by writing the original bytes back
(byte-exact, index untouched). A hard crash mid-gate can leave one
file mutated — rerun the gate or `git restore`.

## Troubleshooting

- **Server not connected** (Settings → MCP shows an error): the dist
  path is wrong or `npm run build` was skipped. The path must be
  absolute and point at `dist/index.js`.
- **`exit_code: 127`**: the acceptance command itself was not found.
- **`skipped="no HEAD baseline; skipped"`**: fresh repo with no commit
  — there is nothing to diff against.
- **`skipped="no candidates"`**: nothing semantic to mutate (comment-,
  doc-, or deletion-only change). Legitimate abstention.

## Dev

```
npm install
npm test       # node:test via tsx (37 tests)
npm run build  # tsc → dist/
```

Layout: `src/index.ts` is the thin stdio bootstrap; the MCP surface
(`buildServer`) lives in `src/server.ts` so tests can drive it
in-process over `InMemoryTransport` plus one cold stdio smoke via
tsx. The manual smoke below is the same exchange the stdio test runs.

Manual smoke (MCP stdio is newline-delimited JSON):

```
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"gavel_acceptance","arguments":{"cmd":"test -d ."}}}' \
  | node dist/index.js
```
