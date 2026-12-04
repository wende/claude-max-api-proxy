/**
 * Session Manager
 *
 * Maps Clawdbot conversation IDs to Claude CLI session IDs
 * for maintaining conversation context across requests.
 */

import { v4 as uuidv4 } from "uuid";
import fs from "fs/promises";
import path from "path";

export interface SessionMapping {
  clawdbotId: string;
  claudeSessionId: string;
  createdAt: number;
  lastUsedAt: number;
  model: string;
  emptyStreak: number; // consecutive empty responses from this session
}

const SESSION_FILE = path.join(
  process.env.HOME || "/tmp",
  ".claude-code-cli-sessions.json"
);

// Session TTL: 24 hours
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

class SessionManager {
  private sessions: Map<string, SessionMapping> = new Map();
  private loaded: boolean = false;
  // Standalone streak counters for IDs not tracked in this.sessions
  // (e.g. conversations routed through subprocess/session-store instead).
  private streaks: Map<string, number> = new Map();

  /**
   * Load sessions from disk
   */
  async load(): Promise<void> {
    if (this.loaded) return;

    try {
      const data = await fs.readFile(SESSION_FILE, "utf-8");
      const parsed = JSON.parse(data) as Record<string, SessionMapping>;
      this.sessions = new Map(Object.entries(parsed));
      this.loaded = true;
      console.log(`[SessionManager] Loaded ${this.sessions.size} sessions`);
    } catch {
      // File doesn't exist or is invalid, start fresh
      this.sessions = new Map();
      this.loaded = true;
    }
  }

  /**
   * Save sessions to disk
   */
  async save(): Promise<void> {
    const data = Object.fromEntries(this.sessions);
    await fs.writeFile(SESSION_FILE, JSON.stringify(data, null, 2));
  }

  /**
   * Get or create a Claude session ID for a Clawdbot conversation
   */
  getOrCreate(clawdbotId: string, model: string = "sonnet"): string {
    const existing = this.sessions.get(clawdbotId);

    if (existing) {
      // Update last used time
      existing.lastUsedAt = Date.now();
      existing.model = model;
      return existing.claudeSessionId;
    }

    // Create new session
    const claudeSessionId = uuidv4();
    const mapping: SessionMapping = {
      clawdbotId,
      claudeSessionId,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      model,
      emptyStreak: 0,
    };

    this.sessions.set(clawdbotId, mapping);
    console.log(
      `[SessionManager] Created session: ${clawdbotId} -> ${claudeSessionId}`
    );

    // Fire and forget save
    this.save().catch((err) =>
      console.error("[SessionManager] Save error:", err)
    );

    return claudeSessionId;
  }

  /**
   * Get existing session if it exists
   */
  get(clawdbotId: string): SessionMapping | undefined {
    return this.sessions.get(clawdbotId);
  }

  /**
   * Delete a session
   */
  delete(clawdbotId: string): boolean {
    const deleted = this.sessions.delete(clawdbotId);
    if (deleted) {
      this.save().catch((err) =>
        console.error("[SessionManager] Save error:", err)
      );
    }
    return deleted;
  }

  /**
   * Increment empty-response streak for a session. Deletes the session and
   * returns true when the streak reaches the threshold (context exhausted).
   */
  rotateIfExhausted(clawdbotId: string, threshold = Number(process.env.EMPTY_CONTENT_THRESHOLD ?? 2)): boolean {
    const s = this.sessions.get(clawdbotId);
    if (s) {
      s.emptyStreak = (s.emptyStreak ?? 0) + 1;
      if (s.emptyStreak >= threshold) {
        this.sessions.delete(clawdbotId);
        this.save().catch((err) => console.error("[SessionManager] Save error:", err));
        console.warn(`[SessionManager] context exhaustion on ${clawdbotId} — session rotated`);
        return true;
      }
      return false;
    }
    // Conversation not tracked in this manager (e.g. routes via session-store).
    // Use the standalone streak map so the circuit breaker still fires.
    const streak = (this.streaks.get(clawdbotId) ?? 0) + 1;
    this.streaks.set(clawdbotId, streak);
    if (streak >= threshold) {
      this.streaks.delete(clawdbotId);
      console.warn(`[SessionManager] context exhaustion on ${clawdbotId} — session rotated`);
      return true;
    }
    return false;
  }

  /**
   * Reset empty-response streak after a successful response.
   */
  markSuccess(clawdbotId: string): void {
    const s = this.sessions.get(clawdbotId);
    if (s) s.emptyStreak = 0;
    this.streaks.delete(clawdbotId);
  }

  /**
   * Clean up expired sessions
   */
  cleanup(): number {
    const cutoff = Date.now() - SESSION_TTL_MS;
    let removed = 0;

    for (const [key, session] of this.sessions) {
      if (session.lastUsedAt < cutoff) {
        this.sessions.delete(key);
        removed++;
      }
    }

    if (removed > 0) {
      console.log(`[SessionManager] Cleaned up ${removed} expired sessions`);
      this.save().catch((err) =>
        console.error("[SessionManager] Save error:", err)
      );
    }

    return removed;
  }

  /**
   * Get all active sessions
   */
  getAll(): SessionMapping[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Get session count
   */
  get size(): number {
    return this.sessions.size;
  }
}

// Singleton instance
export const sessionManager = new SessionManager();

// Initialize on module load
sessionManager.load().catch((err) =>
  console.error("[SessionManager] Load error:", err)
);

// Periodic cleanup every hour
setInterval(() => {
  sessionManager.cleanup();
}, 60 * 60 * 1000).unref();
