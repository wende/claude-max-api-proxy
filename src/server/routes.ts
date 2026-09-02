/**
 * API Route Handlers
 *
 * Implements OpenAI-compatible endpoints for Clawdbot integration
 */

import type { Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { ClaudeSubprocess, acquireSlot, releaseSlot, activeCount, queueDepth, maxConcurrent, slotWaitTimeoutMs, maxQueueDepth, rejectedCount } from "../subprocess/manager.js";
import { openaiToCli, openaiToCliDelta } from "../adapter/openai-to-cli.js";
import {
  cliResultToOpenai,
  createDoneChunk,
} from "../adapter/cli-to-openai.js";
import { getSession, setSession, clearSession, rotateIfExhausted, markSuccess } from "../subprocess/session-store.js";
import type { OpenAIChatRequest, OpenAIToolCall } from "../types/openai.js";
import type { ClaudeCliAssistant, ClaudeCliResult, ClaudeCliStreamEvent } from "../types/claude-cli.js";

/**
 * User-facing guidance when the Claude CLI's OAuth session has expired.
 * Returned as a normal assistant message instead of a raw 500 so the user
 * sees actionable steps directly in their chat client.
 */
const AUTH_EXPIRED_MESSAGE = [
  "Die Claude-Anmeldung auf dem Server ist abgelaufen – Anfragen sind derzeit nicht moeglich.",
  "",
  "Neuanmeldung direkt ueber die Admin-API (kein Server-Zugriff noetig):",
  "1. `POST /admin/relogin/start` (mit Admin-Key) – die Antwort enthaelt eine Login-URL.",
  "2. URL im Browser oeffnen und die Anmeldung bestaetigen.",
  "3. Den angezeigten Code per `POST /admin/relogin/complete` zurueckschicken.",
  "4. Danach funktioniert dieser Chat sofort wieder – die neuen Tokens liegen persistent im Volume.",
  "",
  "Details: siehe DOCKER.md, Abschnitt 'Re-Login ohne Container-Zugriff'.",
].join("\n");

/** Build an OpenAI-style assistant message body (non-streaming) */
function authExpiredResponse(requestId: string, model: string) {
  return {
    id: `chatcmpl-${requestId}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: AUTH_EXPIRED_MESSAGE },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

interface SessionContext {
  sessionKey: string | undefined;
  resume: boolean;
  messageCount: number;
}

/**
 * Resolve CLI input for a request, resuming a persisted Claude CLI session
 * when we have one for this `request.user` key instead of replaying the
 * full message history on every turn.
 */
function resolveCliInput(body: OpenAIChatRequest): {
  cliInput: ReturnType<typeof openaiToCli>;
  sessionKey: string | undefined;
  resume: boolean;
} {
  // Session resume requires a stable per-client identifier. Without `user`
  // we have no way to distinguish callers, so skip resume entirely rather
  // than fall back to a shared key that would cross-contaminate unrelated
  // conversations.
  const sessionKey = body.user;
  const existing = sessionKey ? getSession(sessionKey) : undefined;

  if (existing) {
    const cliInput = openaiToCliDelta(body, existing.messageCount);
    cliInput.sessionId = existing.claudeSessionId;
    return { cliInput, sessionKey, resume: true };
  }

  const cliInput = openaiToCli(body);
  if (sessionKey) {
    cliInput.sessionId = uuidv4(); // pin a known ID so we can --resume it later
  }
  return { cliInput, sessionKey, resume: false };
}

/**
 * Handle POST /v1/chat/completions
 *
 * Main endpoint for chat requests, supports both streaming and non-streaming
 */
export async function handleChatCompletions(
  req: Request,
  res: Response
): Promise<void> {
  const requestId = uuidv4().replace(/-/g, "").slice(0, 24);
  const body = req.body as OpenAIChatRequest;
  const stream = body.stream === true;

  // Acquire a concurrency slot, waiting up to SLOT_WAIT_TIMEOUT_MS for one to
  // free up before rejecting with 429. Must happen before headers are flushed
  // so a 429 can be returned as a proper JSON response (not a garbled SSE stream).
  if (!await acquireSlot()) {
    res.status(429).set("Retry-After", "5").json({
      error: {
        message: "Too many concurrent requests — slot wait timed out",
        type: "rate_limit_error",
        code: "concurrency_limit",
      },
    });
    return;
  }

  try {
    // Validate request
    if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
      res.status(400).json({
        error: {
          message: "messages is required and must be a non-empty array",
          type: "invalid_request_error",
          code: "invalid_messages",
        },
      });
      return;
    }

    // Convert to CLI input format, resuming a persisted session when we have one
    const { cliInput, sessionKey, resume } = resolveCliInput(body);
    const subprocess = new ClaudeSubprocess();
    const sessionCtx: SessionContext = { sessionKey, resume, messageCount: body.messages.length };

    if (stream) {
      await handleStreamingResponse(req, res, subprocess, cliInput, requestId, sessionCtx);
    } else {
      await handleNonStreamingResponse(res, subprocess, cliInput, requestId, sessionCtx);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[handleChatCompletions] Error:", message);

    if (!res.headersSent) {
      res.status(500).json({
        error: {
          message,
          type: "server_error",
          code: null,
        },
      });
    }
  } finally {
    releaseSlot();
  }
}

/**
 * Convert Claude tool_use ID to OpenAI-compatible call ID.
 * Claude uses "toolu_abc123", OpenAI uses "call_abc123".
 */
function toOpenAICallId(claudeId: string): string {
  return `call_${claudeId.replace("toolu_", "")}`;
}

/**
 * Handle streaming response (SSE)
 *
 * IMPORTANT: The Express req.on("close") event fires when the request body
 * is fully received, NOT when the client disconnects. For SSE connections,
 * we use res.on("close") to detect actual client disconnection.
 */
async function handleStreamingResponse(
  req: Request,
  res: Response,
  subprocess: ClaudeSubprocess,
  cliInput: ReturnType<typeof openaiToCli>,
  requestId: string,
  sessionCtx: SessionContext
): Promise<void> {
  // Set SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Request-Id", requestId);

  // CRITICAL: Flush headers immediately to establish SSE connection
  // Without this, headers are buffered and client times out waiting
  res.flushHeaders();

  // Send initial comment to confirm connection is alive
  res.write(":ok\n\n");

  return new Promise<void>((resolve, reject) => {
    let isFirst = true;
    let lastModel = "claude-sonnet-4";
    let isComplete = false;
    let hasEmittedText = false;
    let toolCallIndex = 0;
    let inToolBlock = false;

    // Handle actual client disconnect (response stream closed)
    res.on("close", () => {
      if (!isComplete) {
        // Client disconnected before response completed - kill subprocess
        subprocess.kill();
      }
      resolve();
    });

    // When a new text content block starts after we've already emitted text,
    // insert a separator so text from different blocks doesn't run together
    subprocess.on("text_block_start", () => {
      if (hasEmittedText && !res.writableEnded) {
        const sepChunk = {
          id: `chatcmpl-${requestId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: lastModel,
          choices: [{
            index: 0,
            delta: {
              content: "\n\n",
            },
            finish_reason: null,
          }],
        };
        res.write(`data: ${JSON.stringify(sepChunk)}\n\n`);
      }
    });

    // Handle streaming content deltas
    subprocess.on("content_delta", (event: ClaudeCliStreamEvent) => {
      const delta = event.event.delta;
      let text = (delta?.type === "text_delta" && delta.text) || "";
      // CLI surfaces auth failures as plain text on stdout in some failure
      // modes - replace with actionable guidance
      if (text && subprocess.hasAuthError()) {
        // error/close handlers emit the guidance exactly once
        return;
      }
      if (text && !res.writableEnded) {
        const chunk = {
          id: `chatcmpl-${requestId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: lastModel,
          choices: [{
            index: 0,
            delta: {
              role: isFirst ? "assistant" : undefined,
              content: text,
            },
            finish_reason: null,
          }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        isFirst = false;
        hasEmittedText = true;
      }
    });

    // DISABLED: Tool call forwarding causes an agentic loop — OpenClaw interprets
    // Claude Code's internal tool_use (Read, Bash, etc.) as calls it needs to
    // handle, triggering repeated requests. Claude Code handles tools internally
    // via --print mode; only the final text result should be forwarded.
    // TODO: Re-enable with a non-tool_calls display mechanism (e.g. inline text).
    //
    // subprocess.on("tool_use_start", (event: ClaudeCliStreamEvent) => {
    //   if (res.writableEnded) return;
    //   const block = event.event.content_block;
    //   if (block?.type !== "tool_use") return;
    //
    //   inToolBlock = true;
    //   const chunk = {
    //     id: `chatcmpl-${requestId}`,
    //     object: "chat.completion.chunk",
    //     created: Math.floor(Date.now() / 1000),
    //     model: lastModel,
    //     choices: [{
    //       index: 0,
    //       delta: {
    //         role: isFirst ? "assistant" : undefined,
    //         tool_calls: [{
    //           index: toolCallIndex,
    //           id: toOpenAICallId(block.id),
    //           type: "function" as const,
    //           function: {
    //             name: block.name,
    //             arguments: "",
    //           },
    //         }],
    //       },
    //       finish_reason: null,
    //     }],
    //   };
    //   res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    //   isFirst = false;
    // });
    //
    // subprocess.on("input_json_delta", (event: ClaudeCliStreamEvent) => {
    //   if (res.writableEnded) return;
    //   const delta = event.event.delta;
    //   if (delta?.type !== "input_json_delta") return;
    //
    //   const chunk = {
    //     id: `chatcmpl-${requestId}`,
    //     object: "chat.completion.chunk",
    //     created: Math.floor(Date.now() / 1000),
    //     model: lastModel,
    //     choices: [{
    //       index: 0,
    //       delta: {
    //         tool_calls: [{
    //           index: toolCallIndex,
    //           function: {
    //             arguments: delta.partial_json,
    //           },
    //         }],
    //       },
    //       finish_reason: null,
    //     }],
    //   };
    //   res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    // });
    //
    // subprocess.on("content_block_stop", () => {
    //   if (inToolBlock) {
    //     toolCallIndex++;
    //     inToolBlock = false;
    //   }
    // });

    // Handle final assistant message (for model name)
    subprocess.on("assistant", (message: ClaudeCliAssistant) => {
      lastModel = message.message.model;
    });

    subprocess.on("result", (result: ClaudeCliResult) => {
      isComplete = true;
      if (sessionCtx.sessionKey && cliInput.sessionId) {
        setSession(sessionCtx.sessionKey, cliInput.sessionId, sessionCtx.messageCount);
      }
      if (!res.writableEnded) {
        if (!hasEmittedText) {
          const rotated = sessionCtx.sessionKey ? rotateIfExhausted(sessionCtx.sessionKey) : false;
          if (rotated) {
            console.warn(`[Streaming] Context exhaustion on ${sessionCtx.sessionKey} — session rotated`);
            const resetChunk = {
              id: `chatcmpl-${requestId}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: lastModel,
              choices: [{
                index: 0,
                delta: { role: "assistant", content: "⟳ Context window reset. Starting fresh." },
                finish_reason: null,
              }],
            };
            res.write(`data: ${JSON.stringify(resetChunk)}\n\n`);
          } else {
            // Tool-only responses produce no text deltas; emit placeholder so bridge
            // never receives empty content (causes retry loop in Hermes threads)
            console.warn(`[Streaming] Tool-only response for ${requestId} — injecting placeholder`);
            const placeholderChunk = {
              id: `chatcmpl-${requestId}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: lastModel,
              choices: [{
                index: 0,
                delta: { role: "assistant", content: "[Processing tool calls]" },
                finish_reason: null,
              }],
            };
            res.write(`data: ${JSON.stringify(placeholderChunk)}\n\n`);
          }
        } else {
          if (sessionCtx.sessionKey) markSuccess(sessionCtx.sessionKey);
        }
        // Send final done chunk with finish_reason and usage data
        const doneChunk = createDoneChunk(requestId, lastModel);
        if (result.usage || result.modelUsage) {
          const muValues = Object.values(result.modelUsage || {});
          const promptTokens = result.usage?.input_tokens
            || muValues.reduce((s, m) => s + (m.inputTokens || 0), 0);
          const completionTokens = result.usage?.output_tokens
            || muValues.reduce((s, m) => s + (m.outputTokens || 0), 0);
          doneChunk.usage = {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          };
        }
        res.write(`data: ${JSON.stringify(doneChunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      resolve();
    });

    subprocess.on("error", (error: Error) => {
      console.error("[Streaming] Error:", error.message);
      // Resume may have failed (e.g. stale/missing session) — drop it so the
      // next turn self-heals with a fresh full-history session
      if (sessionCtx.resume && sessionCtx.sessionKey) {
        clearSession(sessionCtx.sessionKey);
      }
      if (subprocess.hasAuthError()) {
        console.error("[Auth] Claude CLI authentication expired - user notified in chat");
        if (!res.writableEnded) {
          const chunk = {
            id: `chatcmpl-${requestId}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: lastModel,
            choices: [{ index: 0, delta: { role: "assistant", content: AUTH_EXPIRED_MESSAGE }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
        resolve();
        return;
      }
      if (!res.writableEnded) {
        // Guard: ensure at least one content chunk is emitted so Hermes never
        // receives empty content (which triggers a retry loop in agent threads).
        // Error path was previously uncovered by the tool-only placeholder fix.
        if (!hasEmittedText) {
          console.warn(`[Streaming] Error on empty turn ${requestId} — injecting error placeholder`);
          const placeholderChunk = {
            id: `chatcmpl-${requestId}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: lastModel,
            choices: [{
              index: 0,
              delta: { role: "assistant", content: `[Error: ${error.message}]` },
              finish_reason: null,
            }],
          };
          res.write(`data: ${JSON.stringify(placeholderChunk)}\n\n`);
        }
        const errorDoneChunk = createDoneChunk(requestId, lastModel);
        res.write(`data: ${JSON.stringify(errorDoneChunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      resolve();
    });

    subprocess.on("close", (code: number | null) => {
      // Subprocess exited - ensure response is closed
      if (code !== 0 && !isComplete && sessionCtx.resume && sessionCtx.sessionKey) {
        clearSession(sessionCtx.sessionKey);
      }
      if (!res.writableEnded) {
        if (subprocess.hasAuthError()) {
          console.error("[Auth] Claude CLI authentication expired - user notified in chat");
          const chunk = {
            id: `chatcmpl-${requestId}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: lastModel,
            choices: [{ index: 0, delta: { role: "assistant", content: AUTH_EXPIRED_MESSAGE }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          resolve();
          return;
        }
        if (code !== 0 && !isComplete) {
          // Abnormal exit without result — guard against empty content before
          // emitting the error payload (close path was uncovered by Option A fix).
          if (!hasEmittedText) {
            console.warn(`[Streaming] Abnormal close (code=${code}) on empty turn ${requestId} — injecting error placeholder`);
            const placeholderChunk = {
              id: `chatcmpl-${requestId}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: lastModel,
              choices: [{
                index: 0,
                delta: { role: "assistant", content: `[Error: process exited with code ${code}]` },
                finish_reason: null,
              }],
            };
            res.write(`data: ${JSON.stringify(placeholderChunk)}\n\n`);
          }
        } else if (!isComplete && !hasEmittedText) {
          // Process exited cleanly but result event never fired — the primary
          // context-saturation signal. Apply the circuit breaker so repeated
          // silent exits rotate the session after N empties.
          const rotated = sessionCtx.sessionKey ? rotateIfExhausted(sessionCtx.sessionKey) : false;
          if (rotated) {
            console.warn(`[Streaming] Context exhaustion (silent exit) on ${sessionCtx.sessionKey} — session rotated`);
            const resetChunk = {
              id: `chatcmpl-${requestId}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: lastModel,
              choices: [{
                index: 0,
                delta: { role: "assistant", content: "⟳ Context window reset. Starting fresh." },
                finish_reason: null,
              }],
            };
            res.write(`data: ${JSON.stringify(resetChunk)}\n\n`);
          } else {
            console.warn(`[Streaming] Silent exit on empty turn ${requestId} — injecting placeholder`);
            const placeholderChunk = {
              id: `chatcmpl-${requestId}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: lastModel,
              choices: [{
                index: 0,
                delta: { role: "assistant", content: "[Processing complete]" },
                finish_reason: null,
              }],
            };
            res.write(`data: ${JSON.stringify(placeholderChunk)}\n\n`);
          }
        }
        const closeDoneChunk = createDoneChunk(requestId, lastModel);
        res.write(`data: ${JSON.stringify(closeDoneChunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      resolve();
    });

    // Start the subprocess
    subprocess.start(cliInput.prompt, {
      model: cliInput.model,
      sessionId: cliInput.sessionId,
      resume: sessionCtx.resume,
    }).catch((err: Error) => {
      // Spawn failure (e.g. ENOENT) — res.flushHeaders() was already called so
      // res.headersSent is true and the outer catch can't send a JSON error.
      // Handle it here to avoid leaking the SSE connection.
      console.error("[Streaming] Subprocess start error:", err.message);
      if (!res.writableEnded) {
        if (!hasEmittedText) {
          const placeholderChunk = {
            id: `chatcmpl-${requestId}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: lastModel,
            choices: [{
              index: 0,
              delta: { role: "assistant", content: `[Error: ${err.message}]` },
              finish_reason: null,
            }],
          };
          res.write(`data: ${JSON.stringify(placeholderChunk)}\n\n`);
        }
        const spawnErrDoneChunk = createDoneChunk(requestId, lastModel);
        res.write(`data: ${JSON.stringify(spawnErrDoneChunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      resolve();
    });
  });
}

/**
 * Handle non-streaming response
 */
async function handleNonStreamingResponse(
  res: Response,
  subprocess: ClaudeSubprocess,
  cliInput: ReturnType<typeof openaiToCli>,
  requestId: string,
  sessionCtx: SessionContext
): Promise<void> {
  return new Promise((resolve) => {
    let finalResult: ClaudeCliResult | null = null;
    // DISABLED: see tool call forwarding comment in handleStreamingResponse
    // const accumulatedToolCalls: OpenAIToolCall[] = [];
    //
    // subprocess.on("assistant", (message: ClaudeCliAssistant) => {
    //   for (const block of message.message.content) {
    //     if (block.type === "tool_use") {
    //       accumulatedToolCalls.push({
    //         id: toOpenAICallId(block.id),
    //         type: "function",
    //         function: {
    //           name: block.name,
    //           arguments: JSON.stringify(block.input),
    //         },
    //       });
    //     }
    //   }
    // });

    subprocess.on("result", (result: ClaudeCliResult) => {
      finalResult = result;
    });

    subprocess.on("error", (error: Error) => {
      console.error("[NonStreaming] Error:", error.message);
      if (sessionCtx.resume && sessionCtx.sessionKey) {
        clearSession(sessionCtx.sessionKey);
      }
      if (subprocess.hasAuthError()) {
        console.error("[Auth] Claude CLI authentication expired - user notified in chat");
        res.json(authExpiredResponse(requestId, "claude-sonnet-4"));
        resolve();
        return;
      }
      res.status(500).json({
        error: {
          message: error.message,
          type: "server_error",
          code: null,
        },
      });
      resolve();
    });

    subprocess.on("close", (code: number | null) => {
      if (finalResult) {
        if (sessionCtx.sessionKey && cliInput.sessionId) {
          setSession(sessionCtx.sessionKey, cliInput.sessionId, sessionCtx.messageCount);
        }
        res.json(cliResultToOpenai(finalResult, requestId));
      } else {
        if (sessionCtx.resume && sessionCtx.sessionKey) {
          clearSession(sessionCtx.sessionKey);
        }
        if (!res.headersSent) {
          if (subprocess.hasAuthError()) {
            console.error("[Auth] Claude CLI authentication expired - user notified in chat");
            res.json(authExpiredResponse(requestId, "claude-sonnet-4"));
          } else {
            res.status(500).json({
              error: {
                message: `Claude CLI exited with code ${code} without response`,
                type: "server_error",
                code: null,
              },
            });
          }
        }
      }
      resolve();
    });

    // Start the subprocess
    subprocess
      .start(cliInput.prompt, {
        model: cliInput.model,
        sessionId: cliInput.sessionId,
        resume: sessionCtx.resume,
      })
      .catch((error) => {
        res.status(500).json({
          error: {
            message: error.message,
            type: "server_error",
            code: null,
          },
        });
        resolve();
      });
  });
}

/**
 * Handle GET /v1/models
 *
 * Returns available models
 */
export function handleModels(_req: Request, res: Response): void {
  const now = Math.floor(Date.now() / 1000);
  const modelIds = [
    "claude-opus-4",
    "claude-opus-4-6",
    "claude-sonnet-4",
    "claude-sonnet-4-5",
    "claude-sonnet-4-6",
    "claude-sonnet-5",
    "claude-opus-5",
    "claude-haiku-4",
    "claude-haiku-4-5",
  ];
  res.json({
    object: "list",
    data: modelIds.map((id) => ({
      id,
      object: "model",
      owned_by: "anthropic",
      created: now,
    })),
  });
}

/**
 * Handle GET /health
 *
 * Health check endpoint
 */
export function handleHealth(_req: Request, res: Response): void {
  res.json({
    status: "ok",
    provider: "claude-code-cli",
    timestamp: new Date().toISOString(),
  });
}

/**
 * Handle GET /stats
 *
 * Process memory and uptime stats for external monitoring.
 * All memory values in MB.
 */
export function handleStats(_req: Request, res: Response): void {
  const mem = process.memoryUsage();
  const toMB = (bytes: number) => Math.round(bytes / 1024 / 1024 * 10) / 10;
  res.json({
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.floor(process.uptime()),
    memory_mb: {
      rss: toMB(mem.rss),
      heap_used: toMB(mem.heapUsed),
      heap_total: toMB(mem.heapTotal),
      external: toMB(mem.external),
    },
    active_subprocesses: activeCount(),
    max_concurrent: maxConcurrent(),
    queue_depth: queueDepth(),
    waiting_requests: queueDepth(),
    max_queue_depth: maxQueueDepth(),
    slot_wait_timeout_ms: slotWaitTimeoutMs(),
    rejected_429_total: rejectedCount(),
  });
}
