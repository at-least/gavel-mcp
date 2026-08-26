import { test } from "node:test";
import assert from "node:assert/strict";
import { lintAcceptance } from "./lint.js";
import { runAcceptance } from "./runner.js";
import { runVerify } from "./mutate.js";

test("tautologies are refused", async () => {
  for (const cmd of ["true", ":", "exit 0", "exit 0;", "exit", "pass", "ok", "yes"]) {
    const r = lintAcceptance(cmd);
    assert.equal(r.pass, false, cmd);
    assert.match(r.reason, /trivially true/, cmd);
  }
});

test("bare echo/printf is refused, redirects included", async () => {
  for (const cmd of ["echo done", "echo done > out.txt", "printf done", "echo"]) {
    assert.equal(lintAcceptance(cmd).pass, false, cmd);
  }
});

test("echo chained to a real command is NOT refused", async () => {
  assert.equal(lintAcceptance("echo building && go test ./...").pass, true);
});

test("true with a real check passes; without one it is refused", async () => {
  assert.equal(lintAcceptance("test -f x && true").pass, true);
  assert.equal(lintAcceptance("sleep 1 && true").pass, false);
});

test("empty command is refused", async () => {
  assert.equal(lintAcceptance("   ").pass, false);
});

test("legit acceptance commands pass", async () => {
  for (const cmd of ["go test ./...", "grep -q alpha f", "test -d .", "make check"]) {
    assert.equal(lintAcceptance(cmd).pass, true, cmd);
  }
});

test("runAcceptance refuses without executing", async () => {
  const r = await runAcceptance("true");
  assert.equal(r.passed, false);
  assert.equal(r.refused, "trivially true: true");
  assert.match(r.output, /refused/);
  assert.equal(r.durationMs, 0);
});

test("runVerify surfaces the refusal instead of 'red on clean tree'", async () => {
  // The refusal returns before any git side effect, so the default
  // cwd (this package, inside the gavel repo) is safe here.
  const r = await runVerify("true");
  assert.equal(r.passed, false);
  assert.match(r.output, /refused/);
});
