# gavel-mcp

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

## Repo notes

- The oracle is self-hosting: changes to `src/` are verified with the
  oracle built from the current working tree. Rebuild (`npm run
  build`) before relying on updated tool behavior in-session.
- `npm test` must stay green; `gavel_verify` with
  `cmd: "npm test"` is the natural acceptance for src changes (plus a
  targeted check for the behavior you touched).
