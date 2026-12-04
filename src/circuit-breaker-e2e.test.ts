/**
 * E2E integration test for the context-exhaustion circuit breaker.
 *
 * Uses a mock Claude CLI binary (CLAUDE_BIN) that always returns an empty
 * result so we can exercise the full HTTP → routes → session-store path
 * without burning real tokens or requiring CLI auth.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, unlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, stopServer } from "./server/index.js";
import type { Server } from "http";
import type { AddressInfo } from "net";

const MOCK_BIN = join(tmpdir(), `mock-claude-empty-${process.pid}.sh`);

// Minimal valid Claude CLI stream-json result with no text content.
// The subprocess parser emits a "result" event for this; no content_delta
// events fire, so hasEmittedText stays false — triggering the empty-response
// path in routes.ts.
const EMPTY_RESULT_JSON = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 10,
  duration_api_ms: 10,
  num_turns: 1,
  result: "",
  session_id: "mock-session-abc",
  total_cost_usd: 0,
  usage: { input_tokens: 10, output_tokens: 0 },
  modelUsage: {},
});

let baseUrl: string;
let server: Server;

before(async () => {
  writeFileSync(
    MOCK_BIN,
    `#!/bin/sh\nprintf '%s\\n' '${EMPTY_RESULT_JSON}'\n`
  );
  chmodSync(MOCK_BIN, 0o755);
  process.env.CLAUDE_BIN = MOCK_BIN;

  server = await startServer({ port: 0 });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  // Destroy keep-alive sockets before close() so undici doesn't get EPIPE
  // when the test runner tears down the process after the suite ends.
  server?.closeAllConnections();
  await stopServer();
  delete process.env.CLAUDE_BIN;
  try { unlinkSync(MOCK_BIN); } catch {}
});

/** Collect all SSE delta.content values from a streaming response into one string. */
async function streamText(user: string): Promise<string> {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Connection": "close" },
    body: JSON.stringify({
      model: "claude-haiku-4",
      stream: true,
      user,
      messages: [{ role: "user", content: "Hello" }],
    }),
  });
  assert.equal(res.status, 200);

  const tokens: string[] = [];
  for (const line of (await res.text()).split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    try {
      const chunk = JSON.parse(line.slice(6));
      const content = chunk.choices?.[0]?.delta?.content;
      if (content) tokens.push(content);
    } catch {}
  }
  return tokens.join("");
}

describe("circuit breaker — mock empty subprocess", () => {
  it("first empty response emits a placeholder, not the reset token", async () => {
    const text = await streamText("cb-e2e-bot-1");
    assert.ok(text.length > 0, "should emit a placeholder on first empty response");
    assert.ok(!text.includes("⟳"), "should NOT emit the reset token before threshold");
  });

  it("second consecutive empty response emits the context-reset token", async () => {
    const user = "cb-e2e-bot-2";
    // First empty — streak reaches 1 (below threshold)
    await streamText(user);
    // Second empty — streak reaches 2, session rotated
    const text = await streamText(user);
    assert.ok(
      text.includes("⟳ Context window reset"),
      `expected reset token in response; got: ${JSON.stringify(text)}`
    );
  });
});
