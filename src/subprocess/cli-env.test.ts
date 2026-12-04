/**
 * CLI isolation: by default the CLI loads no external MCP servers (no
 * claude.ai connectors such as Microsoft 365) and has auto-memory off.
 * Fake CLI (CLAUDE_BIN) records argv + relevant env - no subscription tokens.
 */

import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { ClaudeSubprocess, buildCliEnv, isExternalMcpAllowed, isClaudeMemoryEnabled } from "./manager.js";

const FAKE_CLI = String.raw`#!/usr/bin/env node
const fs = require("fs");
let stdin = "";
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({
    args: process.argv.slice(2),
    claudeAiMcp: process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? null,
    noMemory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null,
  }));
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false,
    result: "ok", num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 }, session_id: "s" }) + "\n");
});
`;

const savedEnv = { ...process.env };
let tmpDir: string;
let recordFile: string;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmap-cli-env-"));
  const bin = path.join(tmpDir, "claude");
  fs.writeFileSync(bin, FAKE_CLI, { mode: 0o755 });
  recordFile = path.join(tmpDir, "record.json");
  process.env.CLAUDE_BIN = bin;
  process.env.FAKE_RECORD = recordFile;
  delete process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
  delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
});

afterEach(() => {
  delete process.env.ALLOW_EXTERNAL_MCP;
  delete process.env.CLAUDE_MEMORY;
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.env = savedEnv;
});

async function run(opts: { disableBuiltinTools?: boolean } = {}) {
  const sp = new ClaudeSubprocess();
  const closed = new Promise<void>((resolve) => sp.on("close", () => resolve()));
  await sp.start("Hello", { model: "haiku", ...opts });
  await closed;
  return JSON.parse(fs.readFileSync(recordFile, "utf8")) as {
    args: string[];
    claudeAiMcp: string | null;
    noMemory: string | null;
  };
}

describe("CLI isolation", { timeout: 20_000 }, () => {
  it("is strict by default", () => {
    assert.equal(isExternalMcpAllowed(), false);
    assert.equal(isClaudeMemoryEnabled(), false);
    const env = buildCliEnv();
    assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  });

  it("plain chat: --strict-mcp-config, connectors and auto-memory off", async () => {
    const r = await run();
    assert.ok(r.args.includes("--strict-mcp-config"));
    assert.equal(r.claudeAiMcp, "false");
    assert.equal(r.noMemory, "1");
  });

  it("client-tool requests are strict too", async () => {
    const r = await run({ disableBuiltinTools: true });
    assert.ok(r.args.includes("--strict-mcp-config"));
    assert.equal(r.claudeAiMcp, "false");
  });

  it("ALLOW_EXTERNAL_MCP=on / CLAUDE_MEMORY=on restore the CLI defaults", async () => {
    process.env.ALLOW_EXTERNAL_MCP = "on";
    process.env.CLAUDE_MEMORY = "true";
    const r = await run();
    assert.ok(!r.args.includes("--strict-mcp-config"));
    assert.equal(r.claudeAiMcp, null);
    assert.equal(r.noMemory, null);
  });

  it("does not leak the flags into the proxy's own environment", () => {
    buildCliEnv();
    assert.equal(process.env.ENABLE_CLAUDEAI_MCP_SERVERS, undefined);
    assert.equal(process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, undefined);
  });
});
