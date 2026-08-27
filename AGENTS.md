# gavel-mcp

## Acceptance

- Done = `gavel_acceptance` returned exit 0. One self-contained
  command, cold from the repo root; report the verdict and the
  command itself — never a paraphrase of test results.
- The command asserts intent (what should happen), not the
  implementation.
- `refused` means it never ran. Report it verbatim.

## Repo

- `npm test` stays green; the natural acceptance for src changes is
  `gavel_acceptance` with `cmd: "npm test"`, plus a targeted check of
  the behavior you touched.
- Rebuild (`npm run build`) before relying on updated tool behavior
  in-session — the oracle is self-hosting.
