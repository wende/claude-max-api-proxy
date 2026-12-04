/**
 * Usage reporting: OpenAI prompt_tokens must be the FULL prompt (incl. cached
 * tokens), and for runs with several model calls (internal tool round trips)
 * the LAST call's usage - the current context size - not the run total.
 *
 * The HTTP tests use a fake Claude CLI (CLAUDE_BIN): no CLI or tokens needed.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { toOpenAIUsage, resultUsage, LastCallUsage, cliResultToOpenai } from "./cli-to-openai.js";
import { startServer, stopServer } from "../server/index.js";
import type { ClaudeCliResult } from "../types/claude-cli.js";

describe("toOpenAIUsage", () => {
  it("counts cached tokens into prompt_tokens", () => {
    // Real values of a long chat turn: almost the whole prompt is cached
    const u = toOpenAIUsage({
      input_tokens: 2,
      cache_read_input_tokens: 167682,
      cache_creation_input_tokens: 820036,
      output_tokens: 596,
    })!;
    assert.equal(u.prompt_tokens, 2 + 167682 + 820036);
    assert.equal(u.completion_tokens, 596);
    assert.equal(u.total_tokens, 2 + 167682 + 820036 + 596);
    assert.equal(u.cache_read_input_tokens, 167682);
    assert.equal(u.cache_creation_input_tokens, 820036);
  });

  it("handles missing fields and no usage at all", () => {
    assert.equal(toOpenAIUsage(undefined), undefined);
    assert.equal(toOpenAIUsage(null), undefined);
    assert.deepEqual(toOpenAIUsage({ input_tokens: 5, output_tokens: 2 }), {
      prompt_tokens: 5,
      completion_tokens: 2,
      total_tokens: 7,
    });
  });
});

describe("resultUsage", () => {
  it("falls back to modelUsage (incl. cache) when result.usage is empty", () => {
    const u = resultUsage({
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {
        "claude-opus-5": { inputTokens: 3, outputTokens: 20, cacheReadInputTokens: 900, cacheCreationInputTokens: 100, costUSD: 0 },
        "claude-haiku-4-5": { inputTokens: 1, outputTokens: 5, costUSD: 0 },
      },
    });
    assert.equal(u.prompt_tokens, 3 + 900 + 100 + 1);
    assert.equal(u.completion_tokens, 25);
  });

  it("returns zeros when nothing is reported", () => {
    assert.deepEqual(resultUsage({ usage: undefined as any, modelUsage: undefined as any }), {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    });
  });
});

describe("LastCallUsage", () => {
  const start = (usage: Record<string, number>) => ({
    type: "stream_event",
    event: { type: "message_start", message: { usage } },
  });
  const delta = (output_tokens: number) => ({
    type: "stream_event",
    event: { type: "message_delta", usage: { output_tokens } },
  });
  const summed = {
    usage: { input_tokens: 7, cache_read_input_tokens: 205_000, cache_creation_input_tokens: 13_000, output_tokens: 340 },
    modelUsage: {},
  };

  it("reports the last model call of a run, not the summed result", () => {
    const t = new LastCallUsage();
    // call 1 (uses a tool)
    t.observe(start({ input_tokens: 3, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 5_000 }));
    t.observe(delta(40));
    // call 2 (final answer, context grew by the tool result)
    t.observe(start({ input_tokens: 4, cache_read_input_tokens: 105_000, cache_creation_input_tokens: 8_000 }));
    t.observe(delta(300));
    const u = t.usage(summed);
    assert.equal(u.prompt_tokens, 4 + 105_000 + 8_000);
    assert.equal(u.completion_tokens, 300);
  });

  it("falls back to the result usage when no stream events were seen", () => {
    const t = new LastCallUsage();
    t.observe({ type: "system", subtype: "init" });
    const u = t.usage({ usage: { input_tokens: 1, cache_read_input_tokens: 99, output_tokens: 3 }, modelUsage: {} });
    assert.equal(u.prompt_tokens, 100);
    assert.equal(u.completion_tokens, 3);
  });
});

describe("cliResultToOpenai usage", () => {
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    usage: { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500, output_tokens: 9 },
    modelUsage: { "claude-opus-5": { inputTokens: 2, outputTokens: 9, costUSD: 0 } },
  } as unknown as ClaudeCliResult;

  it("includes cached tokens by default", () => {
    const u = cliResultToOpenai(result, "r").usage;
    assert.equal(u.prompt_tokens, 1502);
    assert.equal(u.total_tokens, 1511);
  });

  it("prefers an explicitly passed (last-call) usage", () => {
    const u = { prompt_tokens: 42, completion_tokens: 1, total_tokens: 43 };
    assert.deepEqual(cliResultToOpenai(result, "r", undefined, u).usage, u);
  });
});

// --- End to end through the HTTP routes with a fake CLI ----------------------

// Two model calls in one run (tool round trip), then a result whose usage is
// the sum of both calls - like the real CLI.
const FAKE_CLI = String.raw`#!/usr/bin/env node
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const ev = (event) => out({ type: "stream_event", event, session_id: "s", uuid: "u" });
  const model = "claude-haiku-4-5-20251001";
  out({ type: "system", subtype: "init", model });
  ev({ type: "message_start", message: { model, usage: { input_tokens: 3, cache_read_input_tokens: 100000, cache_creation_input_tokens: 5000, output_tokens: 1 } } });
  ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Read" } });
  ev({ type: "content_block_stop", index: 0 });
  ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } });
  ev({ type: "message_start", message: { model, usage: { input_tokens: 4, cache_read_input_tokens: 105000, cache_creation_input_tokens: 8000, output_tokens: 1 } } });
  ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } });
  ev({ type: "content_block_stop", index: 0 });
  ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 300 } });
  out({ type: "result", subtype: "success", is_error: false, result: "done", num_turns: 2, session_id: "s",
        usage: { input_tokens: 7, cache_read_input_tokens: 205000, cache_creation_input_tokens: 13000, output_tokens: 340 },
        modelUsage: { [model]: { inputTokens: 7, outputTokens: 340, costUSD: 0 } } });
});
`;

describe("usage over HTTP", { timeout: 30_000 }, () => {
  let tmpDir: string;
  let server: Server;
  let base: string;
  const savedBin = process.env.CLAUDE_BIN;
  const LAST_PROMPT = 4 + 105_000 + 8_000;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmap-usage-test-"));
    const bin = path.join(tmpDir, "claude");
    fs.writeFileSync(bin, FAKE_CLI, { mode: 0o755 });
    process.env.CLAUDE_BIN = bin;
    server = await startServer({ port: 0 });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server?.closeAllConnections();
    await stopServer();
    if (savedBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = savedBin;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const post = (stream: boolean) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ model: "claude-haiku-4-5", stream, messages: [{ role: "user", content: "Hi" }] }),
    });

  it("non-streaming: last call incl. cache", async () => {
    const r = await post(false);
    assert.equal(r.status, 200);
    const b = (await r.json()) as any;
    assert.equal(b.usage.prompt_tokens, LAST_PROMPT);
    assert.equal(b.usage.completion_tokens, 300);
    assert.equal(b.usage.total_tokens, LAST_PROMPT + 300);
  });

  it("streaming: the final chunk carries the same usage", async () => {
    const r = await post(true);
    const chunks = (await r.text())
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)));
    const usage = chunks.find((c) => c.usage)?.usage;
    assert.ok(usage, "usage chunk present");
    assert.equal(usage.prompt_tokens, LAST_PROMPT);
    assert.equal(usage.completion_tokens, 300);
  });
});
