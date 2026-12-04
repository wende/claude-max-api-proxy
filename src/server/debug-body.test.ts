/**
 * DEBUG must not log request bodies (chat content); DEBUG_BODY is the opt-in.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "net";
import { startServer, stopServer } from "./index.js";
import { initApiKey } from "./auth.js";

describe("request body logging", () => {
  let baseUrl = "";
  const saved = { ...process.env };
  const logged: string[] = [];
  const origLog = console.log;
  const origErr = console.error;

  before(async () => {
    process.env.PROXY_API_KEY = "test-key-debug";
    initApiKey();
    const server = await startServer({ port: 0, host: "127.0.0.1" });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    console.log = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
    console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  });

  after(async () => {
    console.log = origLog;
    console.error = origErr;
    await stopServer();
    process.env = saved;
    initApiKey();
  });

  // Wrong key: the body is parsed (and possibly logged), then auth rejects it
  const send = (body: string) =>
    fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
      body,
    });

  it("DEBUG logs method and path, not the chat content", async () => {
    process.env.DEBUG = "1";
    delete process.env.DEBUG_BODY;
    logged.length = 0;
    await send(JSON.stringify({ messages: [{ role: "user", content: "SECRET-CHAT-CONTENT" }] }));
    await send('{"messages": [SECRET-BROKEN-JSON');
    assert.ok(logged.some((l) => l.includes("POST /v1/chat/completions")));
    assert.ok(!logged.some((l) => l.includes("SECRET")), logged.join("\n"));
  });

  it("DEBUG_BODY opts in to body logging", async () => {
    process.env.DEBUG_BODY = "1";
    logged.length = 0;
    await send(JSON.stringify({ messages: [{ role: "user", content: "VISIBLE-CONTENT" }] }));
    assert.ok(logged.some((l) => l.includes("VISIBLE-CONTENT")));
  });
});

describe("invalid JSON body", () => {
  let baseUrl = "";
  const saved = { ...process.env };
  before(async () => {
    process.env.PROXY_API_KEY = "test-key-json";
    delete process.env.DEBUG_BODY;
    initApiKey();
    const server = await startServer({ port: 0, host: "127.0.0.1" });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await stopServer();
    process.env = saved;
    initApiKey();
  });

  it("answers 400 without echoing any part of the body", async () => {
    const r = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-key-json" },
      body: '{"messages": [PRIVATE-CHAT-TEXT',
    });
    assert.equal(r.status, 400);
    const text = await r.text();
    assert.doesNotMatch(text, /PRIVATE/);
    assert.equal(JSON.parse(text).error.code, "invalid_json");
  });
});
