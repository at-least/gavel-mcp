#!/usr/bin/env node
// gavel-mcp: the gavel acceptance oracle over MCP stdio. Two tools:
// gavel_acceptance (cold-run a command; exit code 0 is the only
// passing verdict) and gavel_verify (the mutation gate). The oracle
// never trusts a caller's paraphrase of a result it can run itself.
// stdout is the JSON-RPC transport — never log to it.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildServer } from "./server.js";

const transport = new StdioServerTransport();
await buildServer().connect(transport);
