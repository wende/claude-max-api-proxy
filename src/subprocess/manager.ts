/**
 * Claude Code CLI Subprocess Manager
 *
 * Handles spawning, managing, and parsing output from Claude CLI subprocesses.
 * Uses spawn() instead of exec() to prevent shell injection vulnerabilities.
 */

import { spawn, spawnSync, ChildProcess } from "child_process";
import { EventEmitter } from "events";
import fs from "fs/promises";
import { readFileSync, readdirSync, rmSync } from "fs";
import path from "path";
import type {
  ClaudeCliMessage,
  ClaudeCliAssistant,
  ClaudeCliResult,
  ClaudeCliStreamEvent,
} from "../types/claude-cli.js";
import {
  isAssistantMessage,
  isResultMessage,
  isContentDelta,
  isTextBlockStart,
  isToolUseBlockStart,
  isInputJsonDelta,
  isContentBlockStop,
  isThinkingDelta,
} from "../types/claude-cli.js";
import type { ClaudeModel, CliImage, ClaudeEffort } from "../adapter/openai-to-cli.js";
import os from "os";
import { isOpenClawMappingEnabled } from "../adapter/system-prompt.js";

export interface SubprocessOptions {
  model: ClaudeModel;
  sessionId?: string;
  /** Resume an existing persisted session (sessionId) instead of creating a new one */
  resume?: boolean;
  cwd?: string;
  timeout?: number;
  /** Reasoning effort passed through to the CLI via --effort */
  effort?: ClaudeEffort;
  /** Disable all built-in CLI tools (when the client provides its own tool list) */
  disableBuiltinTools?: boolean;
  /** Images to stage as temp files so Claude can Read them */
  images?: CliImage[];
  /** Client system prompt (SYSTEM_PROMPT_MODE=append|replace), passed via a temp file */
  systemPrompt?: string;
  /** append: added to Claude Code's default system prompt; replace: replaces it */
  systemPromptMode?: "append" | "replace";
}

/** Max size per image (decoded), 20 MB - generous but bounded */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

export interface SubprocessEvents {
  message: (msg: ClaudeCliMessage) => void;
  assistant: (msg: ClaudeCliAssistant) => void;
  result: (result: ClaudeCliResult) => void;
  error: (error: Error) => void;
  close: (code: number | null) => void;
  raw: (line: string) => void;
}

const DEFAULT_TIMEOUT = 900000; // 15 minutes

// ---------------------------------------------------------------------------
// Concurrency limiter — sync semaphore for subprocess slots
// ---------------------------------------------------------------------------

function parsePositiveInt(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

const _maxConcurrent = parsePositiveInt(process.env.MAX_CONCURRENT_SUBPROCESSES, 8, 1);
const _slotWaitTimeoutMs = parsePositiveInt(
  process.env.SLOT_WAIT_TIMEOUT_MS ?? process.env.SLOT_QUEUE_TIMEOUT_MS,
  30000,
  0
);
const _maxQueueDepth = parsePositiveInt(process.env.SLOT_QUEUE_MAX_DEPTH, 20, 0);
let _activeCount = 0;
let _rejectedCount = 0;
const _waitQueue: Array<() => void> = [];

/**
 * Acquire a subprocess slot, waiting up to timeoutMs for one to free up.
 * Returns true if a slot was acquired, false if the wait timed out.
 */
export function acquireSlot(timeoutMs = _slotWaitTimeoutMs): Promise<boolean> {
  if (_activeCount < _maxConcurrent) {
    _activeCount++;
    return Promise.resolve(true);
  }
  if (timeoutMs <= 0 || _waitQueue.length >= _maxQueueDepth) {
    _rejectedCount++;
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onSlot = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        _activeCount++;
        resolve(true);
      }
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        const idx = _waitQueue.indexOf(onSlot);
        if (idx >= 0) _waitQueue.splice(idx, 1);
        _rejectedCount++;
        resolve(false);
      }
    }, timeoutMs);
    _waitQueue.push(onSlot);
  });
}

/** Release a previously acquired slot and wake the next queued waiter. */
export function releaseSlot(): void {
  if (_activeCount > 0) _activeCount--;
  const next = _waitQueue.shift();
  if (next) next();
}

/** Current number of active subprocess slots in use. */
export function activeCount(): number {
  return _activeCount;
}

/** Number of requests currently waiting for a slot. */
export function queueDepth(): number {
  return _waitQueue.length;
}

/** Configured maximum concurrent subprocesses. */
export function maxConcurrent(): number {
  return _maxConcurrent;
}

/** Configured slot wait timeout in milliseconds. */
export function slotWaitTimeoutMs(): number {
  return _slotWaitTimeoutMs;
}

/** Configured maximum pending queue depth (SLOT_QUEUE_MAX_DEPTH). */
export function maxQueueDepth(): number {
  return _maxQueueDepth;
}

/** Cumulative count of requests rejected with 429 (slot wait timeout or queue full). */
export function rejectedCount(): number {
  return _rejectedCount;
}

/**
 * Detect authentication/authorization failures from CLI stderr or exit codes.
 * The CLI surfaces expired OAuth tokens as 401/authentication_error text on
 * stderr (there is no structured error type in stream-json), so we match the
 * known signatures.
 */
export function isAuthError(stderr: string, exitCode: number | null): boolean {
  if (exitCode === 401) return true;
  const text = stderr.toLowerCase();
  return (
    text.includes("authentication_error") ||
    text.includes("authentication failed") ||
    (text.includes("401") && text.includes("unauthorized")) ||
    text.includes("oauth token has expired") ||
    text.includes("token expired") ||
    text.includes("invalid oauth token") ||
    (text.includes("not logged in") && text.includes("claude")) ||
    text.includes("please run /login") ||
    text.includes("please run claude auth login")
  );
}

/**
 * Stage request images as temp files so the CLI can read them via the Read tool.
 * Returns absolute file paths. Caller is responsible for cleanup.
 * Remote URLs are downloaded (5s timeout, bounded size).
 */
export async function stageImages(images: CliImage[]): Promise<string[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cmap-img-"));
  const paths: string[] = [];

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    try {
      let buffer: Buffer;
      let mime = img.mimeType;

      if (img.sourceUrl) {
        const res = await fetch(img.sourceUrl, {
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok || !res.body) continue;
        const contentLength = Number(res.headers.get("content-length") || 0);
        if (contentLength > MAX_IMAGE_BYTES) continue;
        mime = mime || res.headers.get("content-type") || "";
        // Enforce the size limit while streaming: abort as soon as the body
        // exceeds MAX_IMAGE_BYTES instead of buffering unbounded data first
        const chunks: Buffer[] = [];
        let received = 0;
        let tooLarge = false;
        for await (const chunk of res.body) {
          received += (chunk as Buffer).length;
          if (received > MAX_IMAGE_BYTES) {
            tooLarge = true;
            break;
          }
          chunks.push(Buffer.from(chunk));
        }
        if (tooLarge) continue;
        buffer = Buffer.concat(chunks);
      } else {
        buffer = Buffer.from(img.data, "base64");
      }

      if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) continue;
      const normalizedMime = mime.split(";")[0].trim().toLowerCase();
      const ext = MIME_TO_EXT[normalizedMime] || ".png";
      const file = path.join(dir, `image-${i + 1}${ext}`);
      await fs.writeFile(file, buffer);
      paths.push(file);
    } catch {
      // Skip broken images silently - prompt text still goes through
    }
  }

  if (paths.length === 0) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  return paths;
}

/** Best-effort cleanup of staged image files (whole temp dir) */
export async function cleanupImages(paths: string[]): Promise<void> {
  const dirs = new Set(paths.map((p) => path.dirname(p)));
  for (const dir of dirs) {
    if (dir.includes("cmap-img-")) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * System prompt appended to Claude CLI to map OpenClaw tool names to Claude Code equivalents.
 * OpenClaw's system prompt references tools like `exec`, `read`, `web_search` etc. that
 * don't exist in Claude Code. This mapping tells the model what to use instead.
 */
const OPENCLAW_TOOL_MAPPING_PROMPT = [
  "## Tool Name Mapping",
  "You are running inside Claude Code CLI, not OpenClaw. The system prompt may reference OpenClaw tool names — map them to your actual tools:",
  "",
  "### Direct tool replacements",
  "- `exec` or `process` → use `Bash` (run shell commands)",
  "- `read` → use `Read` (read file contents)",
  "- `write` → use `Write` (write files)",
  "- `edit` → use `Edit` (edit files)",
  "- `grep` → use `Grep` (search file contents)",
  "- `find` or `ls` → use `Glob` or `Bash(ls ...)`",
  "- `web_search` → use `WebSearch`",
  "- `web_fetch` → use `WebFetch`",
  "- `image` → use `Read` (Claude Code can read images)",
  "",
  "### OpenClaw CLI tools (use via Bash)",
  "These OpenClaw tools are available through the `openclaw` CLI. Use `Bash` to run them:",
  '- `memory_search` → `Bash(openclaw memory search "<query>")` — semantic search across memory files',
  "- `memory_get` → `Read` on the memory file directly, OR `Bash(openclaw memory search \"<query>\")` for discovery",
  '- `message` → `Bash(openclaw message send --to <target> "<text>")` — send messages to channels (Telegram, Discord, etc.)',
  "  - Also: `openclaw message read`, `openclaw message broadcast`, `openclaw message react`, `openclaw message poll`",
  "- `cron` → `Bash(openclaw cron list)`, `Bash(openclaw cron add ...)`, `Bash(openclaw cron status)` — manage scheduled jobs",
  "  - Also: `openclaw cron rm`, `openclaw cron enable`, `openclaw cron disable`, `openclaw cron runs`, `openclaw cron run`, `openclaw cron edit`",
  '- `sessions_list` → `Bash(openclaw agent --local --message "list sessions")` or check session files directly',
  '- `sessions_history` → `Bash(openclaw agent --local --message "show history for session <key>")` or check session files',
  "- `nodes` → `Bash(openclaw nodes status)`, `Bash(openclaw nodes describe <node>)`, `Bash(openclaw nodes invoke --node <id> --command <cmd>)`",
  '  - Also: `openclaw nodes run --node <id> "<shell command>"` for running commands on paired nodes',
  "",
  "### Not available via CLI",
  "- `browser` — requires OpenClaw's dedicated browser server (no CLI equivalent)",
  "- `canvas` — requires paired node with canvas capability; use `openclaw nodes invoke` if a node is available",
  "",
  "### Skills",
  "When a skill says to run a bash/python command, use the `Bash` tool directly.",
  "Skills are located in the `skills/` directory relative to your working directory.",
  "To use a skill: `Read` its SKILL.md file first, then follow the instructions using `Bash`.",
  "Run `openclaw skills list --eligible --json` to see all available skills.",
].join("\n");

/**
 * Resolve the real Claude CLI binary to spawn.
 *
 * On Windows, the global `claude` command is an npm shim (`claude.cmd`) that
 * just execs a bundled `claude.exe`. Running the shim requires `shell: true`,
 * which routes our argv through cmd.exe — and cmd.exe treats characters our
 * appended system prompt legitimately contains (`<`, `>`, `(`, `)`, `&`) as
 * redirection/grouping/chaining operators, corrupting the argument list that
 * follows (notably `--session-id`/`--resume`, which silently stop working).
 * Resolving straight to the `.exe` lets us spawn with `shell: false` and
 * skip cmd.exe entirely. Falls back to the shim (with shell:true) if the
 * `.exe` can't be located.
 */
let resolvedClaudeBin: { bin: string; shell: boolean } | null = null;

export function resolveClaudeBin(): { bin: string; shell: boolean } {
  if (process.env.CLAUDE_BIN) {
    // Environment overrides are intentionally not cached. This lets callers
    // temporarily select a binary without contaminating later resolutions.
    return { bin: process.env.CLAUDE_BIN, shell: false };
  }

  if (resolvedClaudeBin) return resolvedClaudeBin;

  if (process.platform === "win32") {
    try {
      const where = spawnSync("where.exe", ["claude"], { encoding: "utf8" });
      const shimPath = (where.stdout || "")
        .split(/\r?\n/)
        .map((p) => p.trim())
        .find((p) => p.toLowerCase().endsWith(".cmd"));

      if (shimPath) {
        const shimDir = path.dirname(shimPath);
        const shimContent = readFileSync(shimPath, "utf8");
        const match = shimContent.match(/"%dp0%\\(.+?\.exe)"/i);
        if (match) {
          const exePath = path.join(shimDir, match[1]);
          resolvedClaudeBin = { bin: exePath, shell: false };
          return resolvedClaudeBin;
        }
      }
    } catch {
      // Fall through to shim fallback below
    }

    resolvedClaudeBin = { bin: "claude", shell: true };
    return resolvedClaudeBin;
  }

  resolvedClaudeBin = { bin: "claude", shell: false };
  return resolvedClaudeBin;
}

/**
 * Kill a process and its full descendant tree.
 *
 * `ChildProcess.kill()` only signals the direct child. On Windows this is
 * insufficient because the Claude CLI spawns its own subprocesses (e.g. for
 * Bash tool calls) that aren't part of a job object — killing just the
 * parent leaves them running in the background even after a client
 * disconnect or timeout. `taskkill /T` walks the whole tree instead.
 */
function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM"
): boolean {
  const pid = child.pid;
  if (!pid) return false;

  if (process.platform === "win32") {
    const taskkill = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, "System32", "taskkill.exe")
      : "taskkill.exe";
    const result = spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (!result.error && result.status === 0) {
      return true;
    }

    // If taskkill could not be started or rejected the request, still make a
    // best-effort attempt to stop the managed root process. This must not be
    // reported as a successful tree termination: descendants may still be
    // running, and callers must remain able to retry.
    try {
      child.kill(signal);
    } catch {}
    return false;
  }

  try {
    return child.kill(signal);
  } catch {
    // Process may have already exited
    return false;
  }
}

// --- System prompt temp files ----------------------------------------------

const SYSTEM_PROMPT_DIR_PREFIX = "cmap-sp-";
/** Temp dirs of CLI processes that have not exited yet */
const liveSystemPromptDirs = new Set<string>();

function removeSystemPromptDir(dir: string): void {
  liveSystemPromptDirs.delete(dir);
  fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Synchronously remove all system prompt temp files still in use. Runs on
 * process exit (e.g. SIGTERM on redeploy) so client prompts never outlive
 * the proxy.
 */
export function cleanupLiveSystemPromptFiles(): void {
  for (const dir of liveSystemPromptDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  liveSystemPromptDirs.clear();
}

/**
 * Remove system prompt temp dirs left behind by an earlier crash (SIGKILL,
 * OOM). Dir names carry the owning proxy's PID (cmap-sp-<pid>-XXXXXX); only
 * dirs whose proxy process is gone are removed, so a second instance sharing
 * the temp dir never deletes files of a live run.
 */
export function sweepStaleSystemPromptFiles(): number {
  let removed = 0;
  try {
    const tmp = os.tmpdir();
    for (const name of readdirSync(tmp)) {
      const m = name.match(/^cmap-sp-(\d+)-/);
      if (!m) continue;
      const pid = Number(m[1]);
      const dir = path.join(tmp, name);
      if (pid === process.pid) {
        // Our PID, but not one of our live runs: left over by an earlier
        // process with the same PID (containers run the proxy as PID 1)
        if (liveSystemPromptDirs.has(dir)) continue;
      } else if (isProcessAlive(pid)) {
        continue;
      }
      try {
        rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch {}
    }
  } catch {}
  return removed;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: exists but belongs to another user - leave its files alone
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

process.on("exit", cleanupLiveSystemPromptFiles);

export class ClaudeSubprocess extends EventEmitter {
  private process: ChildProcess | null = null;
  private buffer: string = "";
  private stderrBuffer: string = "";
  private exitCode: number | null = null;
  private timeoutId: NodeJS.Timeout | null = null;
  private isKilled: boolean = false;
  private systemPromptDir: string | null = null;
  private systemPromptFile: string | null = null;

  /**
   * Write the client system prompt to a private (0600) temp file. Passed via
   * --(append-)system-prompt-file because large prompts would hit the
   * per-argument limit (E2BIG) and must not show up in process listings.
   */
  private async writeSystemPromptFile(text: string): Promise<string> {
    this.systemPromptDir = await fs.mkdtemp(
      path.join(os.tmpdir(), `${SYSTEM_PROMPT_DIR_PREFIX}${process.pid}-`)
    );
    liveSystemPromptDirs.add(this.systemPromptDir);
    const file = path.join(this.systemPromptDir, "system-prompt.md");
    await fs.writeFile(file, text, { encoding: "utf8", mode: 0o600 });
    this.systemPromptFile = file;
    return file;
  }

  private cleanupSystemPromptFile(): void {
    const dir = this.systemPromptDir;
    this.systemPromptDir = null;
    this.systemPromptFile = null;
    if (dir) removeSystemPromptDir(dir);
  }

  /**
   * Start the Claude CLI subprocess with the given prompt
   */
  async start(prompt: string, options: SubprocessOptions): Promise<void> {
    // Client system prompt (SYSTEM_PROMPT_MODE=append|replace) travels in a
    // private temp file: no argv size limit (E2BIG), not visible in process
    // listings, removed when the CLI exits.
    if (options.systemPrompt && options.systemPromptMode) {
      try {
        await this.writeSystemPromptFile(options.systemPrompt);
      } catch (err) {
        this.cleanupSystemPromptFile();
        throw err;
      }
    }
    const args = this.buildArgs(options);
    const timeout = options.timeout || DEFAULT_TIMEOUT;
    if (process.env.DEBUG_SUBPROCESS) {
      console.error(`[Subprocess] args: ${JSON.stringify(args)}`);
      console.error(`[Subprocess] prompt: ${prompt.slice(0, 200)}`);
    }

    return new Promise((resolve, reject) => {
      try {
        // Use spawn() for security - no shell interpretation
        const { bin, shell } = resolveClaudeBin();
        this.process = spawn(bin, args, {
          cwd: options.cwd || process.cwd(),
          env: Object.fromEntries(
            Object.entries(process.env).filter(([k]) => k !== "CLAUDECODE")
          ),
          stdio: ["pipe", "pipe", "pipe"],
          shell,
        });

        this.armTimeout(timeout);

        // Handle spawn errors (e.g., claude not found)
        this.process.on("error", (err) => {
          this.clearTimeout();
          this.cleanupSystemPromptFile();
          if (err.message.includes("ENOENT")) {
            reject(
              new Error(
                "Claude CLI not found. Install with: npm install -g @anthropic-ai/claude-code"
              )
            );
          } else {
            reject(err);
          }
        });

        // Pass prompt via stdin to avoid E2BIG on large inputs.
        // Suppress EPIPE: fast-exit subprocesses (e.g. mock binaries in tests)
        // may close their stdin end before we finish writing.
        this.process.stdin?.on("error", () => {});
        this.process.stdin?.write(prompt);
        this.process.stdin?.end();

        if (process.env.DEBUG_SUBPROCESS) {
          console.error(`[Subprocess] Process spawned with PID: ${this.process.pid}`);
        }

        // Parse JSON stream from stdout
        this.process.stdout?.on("data", (chunk: Buffer) => {
          const data = chunk.toString();
          if (process.env.DEBUG_SUBPROCESS) {
            console.error(`[Subprocess] Received ${data.length} bytes of stdout`);
          }
          this.buffer += data;
          this.processBuffer();
        });

        // Capture stderr for debugging and auth-error detection
        this.process.stderr?.on("data", (chunk: Buffer) => {
          const errorText = chunk.toString().trim();
          if (errorText) {
            // Keep a bounded tail (4 KB) - enough for error signatures
            this.stderrBuffer = (this.stderrBuffer + errorText + "\n").slice(-4096);
            // Don't emit as error unless it's actually an error
            // Claude CLI may write debug info to stderr
            if (process.env.DEBUG_SUBPROCESS) {
              console.error("[Subprocess stderr]:", errorText.slice(0, 200));
            }
          }
        });

        // Handle process close
        this.process.on("close", (code) => {
          this.exitCode = code;
          if (process.env.DEBUG_SUBPROCESS) {
            console.error(`[Subprocess] Process closed with code: ${code}`);
          }
          this.clearTimeout();
          this.cleanupSystemPromptFile();
          // Append newline before processing so an unterminated final line
          // (no trailing \n from the CLI) isn't silently dropped by processBuffer's
          // "keep incomplete line" logic — this is the most common cause of missing
          // result events and the resulting empty-content responses.
          if (this.buffer.trim()) {
            this.buffer += "\n";
            this.processBuffer();
          }
          this.emit("close", code);
        });

        // Resolve immediately since we're streaming
        resolve();
      } catch (err) {
        this.clearTimeout();
        this.cleanupSystemPromptFile();
        reject(err);
      }
    });
  }

  /**
   * Build CLI arguments array
   */
  private buildArgs(options: SubprocessOptions): string[] {
    const args = [
      "--print", // Non-interactive mode
      "--output-format",
      "stream-json", // JSON streaming output
      "--verbose", // Required for stream-json
      "--include-partial-messages", // Enable streaming chunks
      "--model",
      options.model, // Model alias (opus/sonnet/haiku)
      // Prompt is passed via stdin (avoids E2BIG on large inputs)
    ];

    if (options.effort) {
      args.push("--effort", options.effort);
    }

    // Client-provided tools (OpenAI function calling): the CLI must NOT execute
    // anything itself - no Bash, no Read, nothing. Execution happens client-side.
    if (options.disableBuiltinTools) {
      args.push("--tools", "");
    } else {
      args.push(
        "--permission-mode",
        "acceptEdits", // Auto-approve edit/write operations
        "--allowed-tools",
        "Read Bash Edit Write Grep Glob WebFetch WebSearch Task TodoWrite NotebookEdit" // Pre-approve safe tools so agents don't block on prompts
      );
    }

    // Client system prompt (SYSTEM_PROMPT_MODE=append|replace): replace swaps
    // out Claude Code's default system prompt, append adds to it.
    if (this.systemPromptFile && options.systemPromptMode === "replace") {
      args.push("--system-prompt-file", this.systemPromptFile);
    } else if (this.systemPromptFile) {
      args.push("--append-system-prompt-file", this.systemPromptFile);
    }

    // The OpenClaw mapping points tool names at Bash/Read/... - meaningless
    // when the client brings its own tools, and unneeded for non-OpenClaw
    // clients (OPENCLAW_TOOL_MAPPING=off).
    if (!options.disableBuiltinTools && isOpenClawMappingEnabled()) {
      args.push("--append-system-prompt", OPENCLAW_TOOL_MAPPING_PROMPT);
    }

    if (options.sessionId && options.resume) {
      // Continue a previously persisted session — avoids replaying full history
      args.push("--resume", options.sessionId);
    } else if (options.sessionId) {
      // First turn for this session key — create it under a known ID so we
      // can --resume it on subsequent turns
      args.push("--session-id", options.sessionId);
    } else {
      // No stable session key (e.g. request.user missing) — don't leave
      // orphaned session files behind
      args.push("--no-session-persistence");
    }

    return args;
  }

  /**
   * Process the buffer and emit parsed messages
   */
  private processBuffer(): void {
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || ""; // Keep incomplete line

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const message: ClaudeCliMessage = JSON.parse(trimmed);
        this.emit("message", message);

        if (isTextBlockStart(message)) {
          // Emit when a new text content block starts (for inserting separators)
          this.emit("text_block_start", message as ClaudeCliStreamEvent);
        }

        if (isToolUseBlockStart(message)) {
          this.emit("tool_use_start", message as ClaudeCliStreamEvent);
        }

        if (isInputJsonDelta(message)) {
          this.emit("input_json_delta", message as ClaudeCliStreamEvent);
        }

        if (isContentBlockStop(message)) {
          this.emit("content_block_stop", message as ClaudeCliStreamEvent);
        }

        if (isContentDelta(message)) {
          // Emit content delta for streaming (text_delta only)
          this.emit("content_delta", message as ClaudeCliStreamEvent);
        } else if (isThinkingDelta(message)) {
          // Extended thinking stream (visible when effort > default)
          this.emit("thinking_delta", message as unknown as ClaudeCliStreamEvent);
        } else if (isAssistantMessage(message)) {
          this.emit("assistant", message);
        } else if (isResultMessage(message)) {
          this.emit("result", message);
        }
      } catch {
        // Non-JSON output, emit as raw
        this.emit("raw", trimmed);
      }
    }
  }

  /**
   * Clear the timeout timer
   */
  private clearTimeout(): void {
    if (this.timeoutId) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
  }

  /**
   * Kill the subprocess
   */
  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    if (!this.isKilled && this.process) {
      this.clearTimeout();
      this.isKilled = killProcessTree(this.process, signal);
    }
  }

  /**
   * True if the subprocess failed due to an authentication problem
   * (expired OAuth token, logged out). Check after "close"/"error".
   */
  hasAuthError(): boolean {
    return isAuthError(this.stderrBuffer, this.exitCode);
  }

  /**
   * Arm the request timeout. Kept narrow so tests can deterministically re-arm
   * the production timeout behavior after their fixture process tree is ready.
   */
  private armTimeout(timeout: number): void {
    this.clearTimeout();
    this.timeoutId = setTimeout(() => {
      if (!this.isKilled) {
        if (this.process) {
          this.isKilled = killProcessTree(this.process, "SIGTERM");
        }
        this.emit("error", new Error(`Request timed out after ${timeout}ms`));
      }
    }, timeout);
  }

  /**
   * Check if the process is still running
   */
  isRunning(): boolean {
    return this.process !== null && !this.isKilled && this.process.exitCode === null;
  }
}

/**
 * Verify that Claude CLI is installed and accessible
 */
export async function verifyClaude(): Promise<{ ok: boolean; error?: string; version?: string }> {
  return new Promise((resolve) => {
    const { bin, shell } = resolveClaudeBin();
    const proc = spawn(bin, ["--version"], { stdio: "pipe", shell });
    let output = "";

    proc.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });

    proc.on("error", () => {
      resolve({
        ok: false,
        error:
          "Claude CLI not found. Install with: npm install -g @anthropic-ai/claude-code",
      });
    });

    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ ok: true, version: output.trim() });
      } else {
        resolve({
          ok: false,
          error: "Claude CLI returned non-zero exit code",
        });
      }
    });
  });
}

/**
 * Check if Claude CLI is authenticated
 *
 * Claude Code stores credentials in the OS keychain, not a file.
 * We verify authentication by checking if we can call the CLI successfully.
 * If the CLI is installed, it typically has valid credentials from `claude auth login`.
 */
export async function verifyAuth(): Promise<{ ok: boolean; error?: string }> {
  // If Claude CLI is installed and the user has run `claude auth login`,
  // credentials are stored in the OS keychain and will be used automatically.
  // We can't easily check the keychain, so we'll just return true if the CLI exists.
  // Authentication errors will surface when making actual API calls.
  return { ok: true };
}
