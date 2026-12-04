/**
 * CLI failures become real OpenAI errors (HTTP status / SSE error event)
 * instead of assistant text or "[Error: ...]" placeholders.
 *
 * Fake Claude CLI (CLAUDE_BIN) that reacts to markers in the prompt:
 *   TOOLONG    -> result is_error "Prompt is too long ..." (api_error_status 400)
 *   LIMIT      -> result is_error "You've hit your weekly limit ..."
 *   BADMODEL   -> synthetic assistant + result is_error (api_error_status 404)
 *   AUTHSTDERR -> exits 1 with an auth error on stderr, no result
 *   AUTHRESULT -> result is_error "Failed to authenticate: OAuth session expired ..."
 *   CLOUDFLARE -> result is_error with the Cloudflare text seen during an outage
 *   CFSTDERR   -> HTML block page on stderr, exit 1
 *   PARTIAL    -> streams some text, then ends with an error result
 *   CRASH      -> streams some text, then exits 1 without a result
 *   SILENT     -> exits 0 without any output
 *   TOOLONLY   -> successful result without text (tool-only turn)
 *   otherwise a normal answer
 * No CLI or tokens needed.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { startServer, stopServer } from "./index.js";
import { cliErrorInfo } from "./errors.js";
import { isAuthError, isUpstreamBlock } from "../subprocess/manager.js";

const CLOUDFLARE_TEXT = "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";

const FAKE_CLI = String.raw`#!/usr/bin/env node
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  if (!prompt.trim()) { process.stderr.write("Error: Input must be provided\n"); process.exit(1); }
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const ev = (event) => out({ type: "stream_event", event, session_id: "s", uuid: "u" });
  const fail = (text, status) => {
    out({ type: "result", subtype: "success", is_error: true, result: text, api_error_status: status,
          usage: { input_tokens: 0, output_tokens: 0 }, session_id: "s" });
    process.exit(1);
  };
  if (prompt.includes("SILENT")) process.exit(0);
  out({ type: "system", subtype: "init", model: "claude-haiku-4-5-20251001" });
  if (prompt.includes("AUTHSTDERR")) { process.stderr.write("OAuth token has expired. Please run /login\n"); process.exit(1); }
  if (prompt.includes("CFSTDERR")) {
    process.stderr.write("API Error: 403 <!DOCTYPE html><title>Attention Required! | Cloudflare</title>\n");
    process.exit(1);
  }
  if (prompt.includes("AUTHRESULT")) return fail("Failed to authenticate: OAuth session expired and could not be refreshed", null);
  if (prompt.includes("CLOUDFLARE")) return fail(${JSON.stringify(CLOUDFLARE_TEXT)}, 403);
  if (prompt.includes("TOOLONG")) return fail("Prompt is too long · the request is ~1538455 tokens (limit 1000000)", 400);
  if (prompt.includes("LIMIT")) return fail("You've hit your weekly limit · resets Nov 15, 11am (UTC)", null);
  if (prompt.includes("BADMODEL")) {
    out({ type: "assistant", error: "model_not_found", message: { model: "<synthetic>", content: [{ type: "text", text: "There's an issue with the selected model" }] } });
    return fail("There's an issue with the selected model (claude-opus-0-0). It may not exist or you may not have access to it.", 404);
  }
  if (prompt.includes("TOOLONLY")) {
    out({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 2,
          usage: { input_tokens: 3, output_tokens: 2 }, session_id: "s" });
    return;
  }
  ev({ type: "message_start", message: { model: "claude-haiku-4-5-20251001", usage: { input_tokens: 3, output_tokens: 0 } } });
  ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial answer" } });
  ev({ type: "content_block_stop", index: 0 });
  if (prompt.includes("PARTIAL")) {
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: stream aborted",
          usage: { input_tokens: 3, output_tokens: 1 }, session_id: "s" });
    process.exit(1);
  }
  if (prompt.includes("CRASH")) process.exit(1);
  ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
  out({ type: "result", subtype: "success", is_error: false, result: "Partial answer", num_turns: 1,
        usage: { input_tokens: 3, output_tokens: 2 }, session_id: "s" });
});
`;

let tmpDir: string;
let server: Server;
let base: string;
const savedBin = process.env.CLAUDE_BIN;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmap-errors-test-"));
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

function post(content: string, stream: boolean) {
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ model: "claude-haiku-4-5", stream, messages: [{ role: "user", content }] }),
  });
}

async function sse(content: string) {
  const r = await post(content, true);
  const text = await r.text();
  const lines = text.split("\n").filter((l) => l.startsWith("data: "));
  const done = lines.at(-1) === "data: [DONE]";
  const events = lines.filter((l) => l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)));
  const content_ = events.map((e) => e.choices?.[0]?.delta?.content || "").join("");
  const errors = events.filter((e) => e.error).map((e) => e.error);
  return { status: r.status, done, events, text: content_, errors };
}

describe("CLI errors as HTTP errors (non-streaming)", { timeout: 30_000 }, () => {
  it("prompt too long -> 400 context_length_exceeded with the CLI message", async () => {
    const r = await post("TOOLONG", false);
    assert.equal(r.status, 400);
    const b = (await r.json()) as any;
    assert.equal(b.error.code, "context_length_exceeded");
    assert.match(b.error.message, /Prompt is too long/);
    assert.equal(b.choices, undefined, "no assistant message");
  });

  it("usage limit -> 429, unknown model -> 404", async () => {
    const r1 = await post("LIMIT", false);
    assert.equal(r1.status, 429);
    assert.equal(((await r1.json()) as any).error.type, "rate_limit_error");
    const r2 = await post("BADMODEL", false);
    assert.equal(r2.status, 404);
    assert.equal(((await r2.json()) as any).error.code, "model_not_found");
  });

  it("expired login (stderr or result) -> 401 with the relogin guidance", async () => {
    for (const marker of ["AUTHSTDERR", "AUTHRESULT"]) {
      const r = await post(marker, false);
      assert.equal(r.status, 401, marker);
      const b = (await r.json()) as any;
      assert.equal(b.error.code, "auth_expired");
      assert.match(b.error.message, /relogin/);
    }
  });

  it("Cloudflare block page -> 503 upstream_blocked, not an expired login", async () => {
    for (const marker of ["CLOUDFLARE", "CFSTDERR"]) {
      const r = await post(marker, false);
      assert.equal(r.status, 503, marker);
      const b = (await r.json()) as any;
      assert.equal(b.error.code, "upstream_blocked", marker);
      assert.doesNotMatch(b.error.message, /relogin/);
    }
  });

  it("normal answers and tool-only placeholders are unchanged", async () => {
    const r = await post("Hi", false);
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as any).choices[0].message.content, "Partial answer");
    const t = await post("TOOLONLY", false);
    assert.equal(t.status, 200);
    assert.equal(((await t.json()) as any).choices[0].message.content, "[Processing tool calls]");
  });
});

describe("CLI errors as SSE error events (streaming)", { timeout: 30_000 }, () => {
  it("error before any output: one error event + [DONE], no content", async () => {
    const s = await sse("TOOLONG");
    assert.equal(s.status, 200);
    assert.equal(s.done, true);
    assert.equal(s.errors.length, 1);
    assert.equal(s.errors[0].code, "context_length_exceeded");
    assert.equal(s.text, "", "no error text as assistant content");
  });

  it("expired login and outage page become error events", async () => {
    assert.equal((await sse("AUTHSTDERR")).errors.at(-1).code, "auth_expired");
    assert.equal((await sse("AUTHRESULT")).errors.at(-1).code, "auth_expired");
    assert.equal((await sse("CLOUDFLARE")).errors.at(-1).code, "upstream_blocked");
    assert.equal((await sse("CFSTDERR")).errors.at(-1).code, "upstream_blocked");
  });

  it("error result after partial output keeps the text (no swap mid-answer)", async () => {
    const s = await sse("PARTIAL");
    assert.equal(s.done, true);
    assert.equal(s.text, "Partial answer");
    assert.equal(s.errors.length, 0);
  });

  it("crash after partial output: text plus an error event (answer is cut off)", async () => {
    const s = await sse("CRASH");
    assert.equal(s.done, true);
    assert.equal(s.text, "Partial answer");
    assert.equal(s.errors.length, 1);
  });

  it("silent exit without output -> empty_response error, no placeholder text", async () => {
    const s = await sse("SILENT");
    assert.equal(s.done, true);
    assert.equal(s.text, "");
    assert.equal(s.errors[0]?.code, "empty_response");
  });

  it("tool-only turn keeps the placeholder (agent clients rely on non-empty content)", async () => {
    const s = await sse("TOOLONLY");
    assert.equal(s.errors.length, 0);
    assert.equal(s.text, "[Processing tool calls]");
  });

  it("normal answers are unchanged", async () => {
    const s = await sse("Hi");
    assert.equal(s.errors.length, 0);
    assert.equal(s.text, "Partial answer");
  });
});

describe("error classification", () => {
  it("maps CLI results to HTTP statuses", () => {
    assert.equal(cliErrorInfo({ is_error: false, result: "ok" }), null);
    assert.equal(cliErrorInfo({ is_error: true, result: "Prompt is too long · ..." })!.status, 400);
    assert.equal(cliErrorInfo({ is_error: true, result: "Usage limit reached" })!.status, 429);
    assert.equal(cliErrorInfo({ is_error: true, result: "x", api_error_status: 429 })!.status, 429);
    assert.equal(cliErrorInfo({ is_error: true, result: "Overloaded" })!.status, 503);
    assert.equal(cliErrorInfo({ is_error: true, result: "x", api_error_status: 404 })!.status, 404);
    assert.equal(cliErrorInfo({ is_error: true, result: "x", api_error_status: 413 })!.status, 413);
    assert.equal(cliErrorInfo({ is_error: true, result: "x", api_error_status: 500 })!.status, 502);
    assert.equal(cliErrorInfo({ is_error: true, result: "" })!.status, 500);
    assert.equal(cliErrorInfo({ is_error: true, result: CLOUDFLARE_TEXT, api_error_status: 403 })!.status, 503);
  });

  it("an outage page is not an auth error, a real expiry is", () => {
    assert.equal(isUpstreamBlock(CLOUDFLARE_TEXT), true);
    assert.equal(isAuthError(CLOUDFLARE_TEXT, null), false);
    assert.equal(isAuthError("API Error: 403 <!DOCTYPE html><html>...", null), false);
    assert.equal(isAuthError("Failed to authenticate: OAuth session expired and could not be refreshed", null), true);
    assert.equal(isAuthError("OAuth token has expired. Please run /login", null), true);
  });
});
