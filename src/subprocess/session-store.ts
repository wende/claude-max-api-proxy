/**
 * In-memory mapping from OpenAI request.user (Hermes conversation key) to a
 * persisted Claude CLI session. Lets the proxy --resume an existing CLI
 * session instead of cold-starting a fresh one and replaying the entire
 * message history on every request.
 */

interface SessionEntry {
  claudeSessionId: string;
  messageCount: number;
  lastUsed: number;
  emptyStreak: number; // consecutive empty responses from this session
}

const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours of inactivity
const PRUNE_INTERVAL_MS = 30 * 60 * 1000; // sweep every 30 minutes

const sessions = new Map<string, SessionEntry>();
// Standalone streak counters for keys that have never had a session created
// (e.g. first-turn empties before any setSession call).
const streaks = new Map<string, number>();

function pruneExpired(): void {
  const now = Date.now();
  for (const [key, entry] of sessions) {
    if (now - entry.lastUsed > SESSION_TTL_MS) {
      sessions.delete(key);
    }
  }
}

// Sessions that are set once and never queried again (e.g. a client that
// stops sending `user`) would otherwise sit in memory forever, since TTL
// was previously only enforced on read. Sweep periodically so idle server
// processes don't accumulate unbounded entries.
setInterval(pruneExpired, PRUNE_INTERVAL_MS).unref();

export function getSession(key: string): SessionEntry | undefined {
  const entry = sessions.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.lastUsed > SESSION_TTL_MS) {
    sessions.delete(key);
    return undefined;
  }
  return entry;
}

export function setSession(
  key: string,
  claudeSessionId: string,
  messageCount: number
): void {
  const existing = sessions.get(key);
  sessions.set(key, {
    claudeSessionId,
    messageCount,
    lastUsed: Date.now(),
    emptyStreak: existing?.emptyStreak ?? 0,
  });
}

export function clearSession(key: string): void {
  sessions.delete(key);
  streaks.delete(key);
}

const rawEmptyThreshold = Number(process.env.EMPTY_CONTENT_THRESHOLD ?? 2);
const EMPTY_THRESHOLD = Number.isFinite(rawEmptyThreshold) && rawEmptyThreshold >= 1
  ? Math.floor(rawEmptyThreshold)
  : 2;

/**
 * Increment the empty-response streak for a session key. Deletes the entry
 * and returns true when the streak reaches the threshold (context exhausted).
 * Returns false when no entry exists (no prior session to exhaust).
 */
export function rotateIfExhausted(key: string): boolean {
  const entry = sessions.get(key);
  if (entry) {
    entry.emptyStreak = (entry.emptyStreak ?? 0) + 1;
    if (entry.emptyStreak >= EMPTY_THRESHOLD) {
      sessions.delete(key);
      streaks.delete(key);
      return true;
    }
    return false;
  }
  // No session entry yet — track via standalone streak map so the circuit
  // breaker fires even before the first successful setSession call.
  const streak = (streaks.get(key) ?? 0) + 1;
  streaks.set(key, streak);
  if (streak >= EMPTY_THRESHOLD) {
    streaks.delete(key);
    return true;
  }
  return false;
}

/**
 * Reset the empty-response streak after a successful text-bearing response.
 */
export function markSuccess(key: string): void {
  const entry = sessions.get(key);
  if (entry) entry.emptyStreak = 0;
  streaks.delete(key);
}
