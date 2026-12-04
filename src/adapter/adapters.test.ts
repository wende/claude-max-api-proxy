import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openaiToCli, openaiToCliDelta, extractEffort, extractImages } from "./openai-to-cli.js";
import { cliResultToOpenai } from "./cli-to-openai.js";
import { parseToolCall } from "../server/routes.js";
import type { OpenAIChatRequest } from "../types/openai.js";
import type { ClaudeCliResult } from "../types/claude-cli.js";

describe("openai-to-cli adapter", () => {
  it("extracts reasoning effort from reasoning_effort and effort fields", () => {
    assert.equal(extractEffort({ model: "opus", messages: [], reasoning_effort: "high" }), "high");
    assert.equal(extractEffort({ model: "opus", messages: [], effort: "XHIGH" }), "xhigh");
    assert.equal(extractEffort({ model: "opus", messages: [], effort: "unknown" }), undefined);
  });

  it("extracts base64 and remote image_url blocks while preserving text", () => {
    const req: OpenAIChatRequest = {
      model: "claude-opus-5",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe these" },
            { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
            { type: "image_url", image_url: { url: "https://example.com/pic.jpg" } },
          ],
        },
      ],
    };
    const images = extractImages(req.messages);
    assert.equal(images.length, 2);
    assert.equal(images[0].mimeType, "image/png");
    assert.equal(images[0].data, "iVBORw0KGgo=");
    assert.equal(images[1].sourceUrl, "https://example.com/pic.jpg");

    const cli = openaiToCli(req);
    assert.equal(cli.prompt, "Describe these");
    assert.equal(cli.images?.length, 2);
  });

  it("renders client tools, role=tool results, and preserves effort on delta turns", () => {
    const req: OpenAIChatRequest = {
      model: "claude-sonnet-4",
      reasoning_effort: "medium",
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get weather for a city",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ],
      messages: [
        { role: "user", content: "Weather in Warsaw?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Warsaw"}' } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "18C sunny" },
      ],
    };

    const full = openaiToCli(req);
    assert.equal(full.hasClientTools, true);
    assert.equal(full.effort, "medium");
    assert.ok(full.prompt.includes("<available_tools>"));
    assert.ok(full.prompt.includes("get_weather"));
    assert.ok(full.prompt.includes("<tool_result>\n18C sunny\n</tool_result>"));

    const delta = openaiToCliDelta(req, 2);
    assert.equal(delta.hasClientTools, true);
    assert.equal(delta.effort, "medium");
    assert.ok(delta.prompt.includes("<tool_result>\n18C sunny\n</tool_result>"));
  });
});

describe("cli-to-openai adapter", () => {
  it("preserves major model version and surfaces cache metrics", () => {
    const result: ClaudeCliResult = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 100,
      duration_api_ms: 90,
      num_turns: 1,
      result: "Hello!",
      session_id: "sess-1",
      total_cost_usd: 0.01,
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 200,
      },
      modelUsage: {
        "claude-opus-5-20260801": {
          inputTokens: 100,
          outputTokens: 20,
          costUSD: 0.01,
        },
      },
    };
    const resp = cliResultToOpenai(result, "req123");
    assert.equal(resp.model, "claude-opus-5");
    assert.equal(resp.usage.cache_read_input_tokens, 500);
    assert.equal(resp.usage.cache_creation_input_tokens, 200);
  });
});

describe("parseToolCall", () => {
  it("parses valid <tool_call> JSON envelopes and rejects plain text", () => {
    const tc = parseToolCall('<tool_call>{"name": "search", "arguments": {"q": "test"}}</tool_call>');
    assert.deepEqual(tc, { name: "search", arguments: '{"q":"test"}' });
    assert.equal(parseToolCall("Just a normal answer"), null);
    assert.equal(parseToolCall("<tool_call>not json</tool_call>"), null);
  });
});
