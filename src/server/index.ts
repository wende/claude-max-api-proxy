/**
 * Express HTTP Server
 *
 * Provides OpenAI-compatible API endpoints that wrap Claude Code CLI
 */

import express, { Express, Request, Response, NextFunction } from "express";
import { createServer, Server } from "http";
import { handleChatCompletions, handleModels, handleHealth, handleStats } from "./routes.js";
import { apiKeyAuth, adminAuth } from "./auth.js";
import { createAdminRouter } from "./admin.js";

export interface ServerConfig {
  port: number;
  host?: string;
}

let serverInstance: Server | null = null;

/**
 * Maximum accepted request body. Chat clients resend the whole conversation
 * on every turn - including tool results and images as base64 - so long chats
 * easily exceed a few MB. Override via BODY_LIMIT (bytes or e.g. "100mb").
 */
export const DEFAULT_BODY_LIMIT = "64mb";

export function getBodyLimit(): string {
  const raw = (process.env.BODY_LIMIT || "").trim();
  if (!raw) return DEFAULT_BODY_LIMIT;
  return /^\d+$/.test(raw) ? `${raw}b` : raw;
}

/**
 * Create and configure the Express app
 */
function createApp(): Express {
  const app = express();

  // Middleware: use raw body parser + manual JSON parse for better error diagnostics
  app.use(express.raw({ type: "application/json", limit: getBodyLimit() }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.body && Buffer.isBuffer(req.body) && req.body.length > 0) {
      const raw = req.body.toString("utf8");
      // Request bodies contain user chat content: only logged with the explicit
      // opt-in DEBUG_BODY (DEBUG alone logs method + path)
      if (process.env.DEBUG_BODY) {
        console.log("[Body raw]:", raw.substring(0, 200));
      }
      try {
        req.body = JSON.parse(raw);
      } catch (err) {
        // V8's JSON error message quotes the body around the error position -
        // i.e. chat content. Never log or return it (unless DEBUG_BODY).
        const msg = err instanceof Error ? err.message : String(err);
        const position = /position (\d+)/.exec(msg)?.[1];
        console.error("[Body parse error]: invalid JSON", {
          length: raw.length,
          ...(position ? { position: Number(position) } : {}),
          method: req.method,
          url: req.originalUrl,
        });
        if (process.env.DEBUG_BODY) {
          console.error("[Body parse error]:", msg);
          console.error("[Body raw]:", raw.substring(0, 300));
        }
        const parseErr = new Error("Request body is not valid JSON") as Error & { type?: string };
        parseErr.type = "entity.parse.failed";
        return next(parseErr);
      }
    }
    next();
  });

  // Request logging (debug mode)
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (process.env.DEBUG) {
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
    }
    next();
  });

  // CORS headers for local development
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    next();
  });

  // Handle OPTIONS preflight
  app.options("*", (_req: Request, res: Response) => {
    res.sendStatus(200);
  });

  // API key authentication (protects all routes except /health, see auth.ts)
  app.use(apiKeyAuth);

  // Admin routes (relogin flow) - separate key requirement
  app.use("/admin", adminAuth, createAdminRouter());

  // Routes
  app.get("/health", handleHealth);
  app.get("/stats", handleStats);
  app.get("/v1/models", handleModels);
  app.post("/v1/chat/completions", handleChatCompletions);

  // 404 handler
  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        message: "Not found",
        type: "invalid_request_error",
        code: "not_found",
      },
    });
  });

  // Error handler
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    const bodyErr = err as Error & { type?: string; length?: number; limit?: number };
    if (bodyErr.type === "entity.parse.failed") {
      res.status(400).json({
        error: { message: "Request body is not valid JSON", type: "invalid_request_error", code: "invalid_json" },
      });
      return;
    }
    if (bodyErr.type === "entity.too.large") {
      const mb = (n?: number) => (typeof n === "number" ? `${(n / 1048576).toFixed(1)} MB` : "unknown");
      console.error(
        `[Server Error]: request entity too large (${mb(bodyErr.length)} > limit ${mb(bodyErr.limit)}) ${req.method} ${req.originalUrl}`
      );
      res.status(413).json({
        error: {
          message:
            `Request too large for the proxy (${mb(bodyErr.length)}, limit ${mb(bodyErr.limit)}). ` +
            "Start a new chat or raise BODY_LIMIT on the proxy.",
          type: "invalid_request_error",
          code: "request_too_large",
        },
      });
      return;
    }
    console.error("[Server Error]:", err.message);
    res.status(500).json({
      error: {
        message: err.message,
        type: "server_error",
        code: null,
      },
    });
  });

  return app;
}

/**
 * Start the HTTP server
 */
export async function startServer(config: ServerConfig): Promise<Server> {
  const { port, host = "127.0.0.1" } = config;

  if (serverInstance) {
    console.log("[Server] Already running, returning existing instance");
    return serverInstance;
  }

  const app = createApp();

  return new Promise((resolve, reject) => {
    serverInstance = createServer(app);

    serverInstance.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        reject(new Error(`Port ${port} is already in use`));
      } else {
        reject(err);
      }
    });

    serverInstance.listen(port, host, () => {
      console.log(`[Server] Claude Code CLI provider running at http://${host}:${port}`);
      console.log(`[Server] OpenAI-compatible endpoint: http://${host}:${port}/v1/chat/completions`);
      resolve(serverInstance!);
    });
  });
}

/**
 * Stop the HTTP server
 */
export async function stopServer(): Promise<void> {
  if (!serverInstance) {
    return;
  }

  return new Promise((resolve, reject) => {
    // Forcefully close all idle/keep-alive connections so server.close()
    // resolves promptly instead of waiting indefinitely for clients to close.
    serverInstance!.closeAllConnections();
    serverInstance!.close((err) => {
      if (err) {
        reject(err);
      } else {
        console.log("[Server] Stopped");
        serverInstance = null;
        resolve();
      }
    });
  });
}

/**
 * Get the current server instance
 */
export function getServer(): Server | null {
  return serverInstance;
}
