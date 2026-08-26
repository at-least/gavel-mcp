import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runAcceptance } from "./runner.js";

const isWin = process.platform === "win32";

test("a green acceptance passes", async () => {
  const r = await runAcceptance("test -d .");
  assert.equal(r.passed, true);
  assert.equal(r.exitCode, 0);
  assert.equal(r.signal, null);
  assert.equal(r.timedOut, false);
});

test("nonzero exit fails with that code", async () => {
  const r = await runAcceptance("exit 42");
  assert.equal(r.passed, false);
  assert.equal(r.exitCode, 42);
});

test("command-not-found is 127, not a spawn failure", async () => {
  const r = await runAcceptance("gavel-definitely-missing-command-xyz");
  assert.equal(r.passed, false);
  assert.equal(r.exitCode, 127);
});

(isWin ? test.skip : test)("signal death reports 128+signal", async () => {
  const r = await runAcceptance("kill -SEGV $$");
  assert.equal(r.passed, false);
  assert.equal(r.exitCode, 139);
  assert.equal(r.signal, "SIGSEGV");
});

test("stdout and stderr are merged", async () => {
  const r = await runAcceptance(
    "printf 'one\\n'; printf 'two\\n' 1>&2; printf 'three\\n'",
  );
  assert.ok(r.output.includes("one"));
  assert.ok(r.output.includes("two"));
  assert.ok(r.output.includes("three"));
});

test("cwd override runs from the given directory", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gavel-")));
  const r = await runAcceptance("pwd", { cwd: dir });
  assert.ok(r.output.includes(dir));
});

test("spawn failure (bad cwd) reports -1", async () => {
  const r = await runAcceptance("pwd", { cwd: "/gavel-definitely-not-a-dir" });
  assert.equal(r.passed, false);
  assert.equal(r.exitCode, -1);
  assert.ok(r.output.includes("spawn failure"));
});

test("timeout kills the run and fails it", async () => {
  const r = await runAcceptance(isWin ? "ping -n 10 127.0.0.1" : "sleep 10", {
    timeoutSec: 1,
  });
  assert.equal(r.passed, false);
  assert.equal(r.timedOut, true);
  assert.ok(r.durationMs >= 900 && r.durationMs < 5000);
});

test("huge output is truncated head+tail", async () => {
  const r = await runAcceptance("seq 1 100000");
  assert.ok(r.output.includes("truncated"));
  assert.ok(r.output.includes("100000")); // the tail survives
  assert.ok(r.output.length < 32 * 1024);
});
