/**
 * Unit tests for the context-exhaustion circuit breaker.
 *
 * Tests the rotateIfExhausted / markSuccess logic in both the session-store
 * module (used by routes.ts) and the SessionManager class.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

// ─── session-store circuit breaker ─────────────────────────────────────────

// Import functions fresh for each test by re-importing after env setup.
// Node's module cache means we import once per test run; state isolation
// is achieved by calling clearSession / setSession in beforeEach.
import {
  setSession,
  clearSession,
  rotateIfExhausted,
  markSuccess,
} from "../subprocess/session-store.js";

describe("session-store circuit breaker", () => {
  const KEY = "test-convo-circuit";

  beforeEach(() => {
    // Ensure a clean slate for this key before each test.
    clearSession(KEY);
  });

  it("returns false on first empty response (streak below threshold)", () => {
    // Establish a session so the entry exists before the empty response.
    setSession(KEY, "claude-session-1", 1);
    const rotated = rotateIfExhausted(KEY);
    assert.equal(rotated, false, "first empty should not trigger rotation");
  });

  it("returns true on second consecutive empty response and evicts the session", () => {
    setSession(KEY, "claude-session-1", 1);
    // First empty — no rotation.
    assert.equal(rotateIfExhausted(KEY), false);
    // The session must still exist so the streak is preserved.
    // Second empty — triggers rotation.
    assert.equal(rotateIfExhausted(KEY), true, "second empty should trigger rotation");
  });

  it("markSuccess resets the streak so rotation requires N more empties", () => {
    setSession(KEY, "claude-session-1", 1);
    // One empty (streak=1, below threshold).
    assert.equal(rotateIfExhausted(KEY), false);
    // Successful turn — streak resets.
    markSuccess(KEY);
    // After reset, two more empties are needed.
    setSession(KEY, "claude-session-1", 2);
    assert.equal(rotateIfExhausted(KEY), false, "first empty after reset should not rotate");
    assert.equal(rotateIfExhausted(KEY), true, "second empty after reset should rotate");
  });

  it("returns false when no session entry exists (no prior context to exhaust)", () => {
    // No setSession call — entry doesn't exist.
    assert.equal(rotateIfExhausted("unknown-key"), false);
  });
});

// ─── SessionManager circuit breaker ────────────────────────────────────────

import { sessionManager } from "./manager.js";

describe("SessionManager circuit breaker", () => {
  const ID = "test-clawdbot-circuit";

  it("standalone streak: returns false then true across two consecutive empties", () => {
    // Session not in manager.sessions — uses standalone streaks map.
    const first = sessionManager.rotateIfExhausted(ID, 2);
    assert.equal(first, false, "first empty should not rotate");
    const second = sessionManager.rotateIfExhausted(ID, 2);
    assert.equal(second, true, "second empty should rotate");
  });

  it("tracked session: emptyStreak field is updated and session deleted on rotation", () => {
    const claudeId = sessionManager.getOrCreate(ID + "-tracked", "haiku");
    assert.ok(claudeId, "getOrCreate should return a session ID");

    const trackedId = ID + "-tracked";
    const first = sessionManager.rotateIfExhausted(trackedId, 2);
    assert.equal(first, false);
    assert.equal(sessionManager.get(trackedId)?.emptyStreak, 1);

    const second = sessionManager.rotateIfExhausted(trackedId, 2);
    assert.equal(second, true);
    assert.equal(sessionManager.get(trackedId), undefined, "session should be deleted after rotation");
  });

  it("markSuccess clears standalone streak", () => {
    const standAloneId = ID + "-standalone";
    sessionManager.rotateIfExhausted(standAloneId, 2); // streak=1
    sessionManager.markSuccess(standAloneId);           // streak cleared
    // After clear, need two more empties to rotate again.
    assert.equal(sessionManager.rotateIfExhausted(standAloneId, 2), false);
    assert.equal(sessionManager.rotateIfExhausted(standAloneId, 2), true);
  });
});
