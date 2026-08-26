import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "./server.js";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// mcp() wires a real Client to a real Server over the in-memory
// transport pair — the full request path (schema validation, handler,
// receipt assembly) without spawning anything.
async function mcp(): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await buildServer().connect(serverT);
  const client = new Client({ name: "gavel-test", version: "0" });
  await client.connect(clientT);
  return client;
}

// Minimal shape of what the handlers return; avoids leaning on the
// SDK's generic callTool typing.
interface ToolResult {
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

const textOf = (r: ToolResult): string =>
  r.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");

const scOf = (r: ToolResult): Record<string, unknown> =>
  r.structuredContent as Record<string, unknown>;

test("exposes exactly the two oracle tools", async () => {
  const client = await mcp();
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["gavel_acceptance", "gavel_verify"],
  );
});

test("server version matches package.json (no drift)", async () => {
  const client = await mcp();
  const pkg = JSON.parse(
    readFileSync(join(PKG_ROOT, "package.json"), "utf8"),
  ) as { version: string };
  assert.equal(client.getServerVersion()?.version, pkg.version);
});

test("green acceptance → pass receipt, exit 0", async () => {
  const client = await mcp();
  const r = await call(client, "gavel_acceptance", { cmd: "test -d ." });
  assert.equal(scOf(r).passed, true);
  assert.equal(scOf(r).exit_code, 0);
  assert.match(textOf(r), /verdict=pass exit=0/);
});

test("red acceptance → FAIL receipt with the exit code", async () => {
  const client = await mcp();
  const r = await call(client, "gavel_acceptance", { cmd: "exit 42" });
  assert.equal(scOf(r).passed, false);
  assert.equal(scOf(r).exit_code, 42);
  assert.match(textOf(r), /verdict=FAIL exit=42/);
});

test("lint refusal → never-executed receipt", async () => {
  const client = await mcp();
  const r = await call(client, "gavel_acceptance", { cmd: "true" });
  assert.equal(scOf(r).passed, false);
  assert.match(String(scOf(r).refused), /trivially true/);
  assert.match(textOf(r), /refused/);
});

test("cwd option is honored", async () => {
  const client = await mcp();
  const inPkg = await call(client, "gavel_acceptance", {
    cmd: "test -d src",
    cwd: PKG_ROOT,
  });
  assert.equal(scOf(inPkg).passed, true);
  const elsewhere = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "gavel-mcp-")));
  const inTmp = await call(client, "gavel_acceptance", {
    cmd: "test -d src",
    cwd: elsewhere,
  });
  assert.equal(scOf(inTmp).passed, false);
});

test("missing cmd is a schema error — no receipt minted", async () => {
  const client = await mcp();
  const r = await call(client, "gavel_acceptance", {});
  assert.equal(r.isError, true);
  assert.match(textOf(r), /-32602.*cmd/);
  assert.equal(r.structuredContent, undefined); // no verdict exists for a non-call
});

test("gavel_verify surfaces a refused acceptance verbatim", async () => {
  const client = await mcp();
  // The refusal returns before any git read, so the default cwd
  // (this package) is safe here.
  const r = await call(client, "gavel_verify", { cmd: "true" });
  assert.equal(scOf(r).passed, false);
  assert.match(String(scOf(r).refused), /trivially true/);
  assert.match(textOf(r), /refused/);
});

test("stdio smoke: cold JSON-RPC handshake over the wire", async () => {
  // Runs src/index.ts via tsx (not dist) so the smoke always gates the
  // current source; tsx's bin entry is resolved through its exported
  // package.json so this survives tsx internal reshuffles.
  const req = createRequire(import.meta.url);
  const tsxCli = join(dirname(req.resolve("tsx/package.json")), "dist", "cli.mjs");
  const child = spawn(process.execPath, [tsxCli, "src/index.ts"], {
    cwd: PKG_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const requests = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "smoke-test", version: "0" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "gavel_acceptance", arguments: { cmd: "test -d ." } },
    },
  ];
  child.stdin.write(requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
  child.stdin.end();

  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.on("data", (b: Buffer) => stdout.push(b.toString("utf8")));
  child.stderr.on("data", (b: Buffer) => stderr.push(b.toString("utf8")));
  const done = new Promise<void>((res, rej) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rej(new Error(`stdio smoke timed out; stderr: ${stderr.join("")}`));
    }, 30_000);
    child.on("close", () => {
      clearTimeout(timer);
      res();
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      rej(e);
    });
  });
  await done;

  const responses = stdout
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { id?: number; result?: Record<string, unknown> });
  const init = responses.find((r) => r.id === 1);
  assert.ok(init, `no initialize response; stderr: ${stderr.join("")}`);
  assert.equal(
    (init.result?.serverInfo as { name?: string })?.name,
    "gavel",
  );
  const call = responses.find((r) => r.id === 2);
  assert.ok(call, `no tools/call response; stderr: ${stderr.join("")}`);
  const sc = call.result?.structuredContent as { passed?: boolean };
  assert.equal(sc?.passed, true);
});
