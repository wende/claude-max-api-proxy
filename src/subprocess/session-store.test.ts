import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

// Reset module state between tests by re-importing after clearing the map.
// We test the exported functions directly against the module's in-memory state.
import { getSession, setSession, clearSession, rotateIfExhausted, markSuccess } from "./session-store.js";

describe("session-store circuit breaker", () => {
  beforeEach(() => {
    // Wipe any state from prior tests by clearing known keys
    clearSession("bot-1");
    clearSession("bot-2");
  });

  it("rotateIfExhausted returns false for first empty response", () => {
    const rotated = rotateIfExhausted("bot-1");
    assert.equal(rotated, false, "first empty should not rotate");
  });

  it("rotateIfExhausted returns true on Nth consecutive empty (default threshold=2)", () => {
    // First empty — no rotation yet
    assert.equal(rotateIfExhausted("bot-1"), false);
    // Second empty — threshold reached, rotate
    assert.equal(rotateIfExhausted("bot-1"), true);
    // Session entry should have been deleted
    assert.equal(getSession("bot-1"), undefined, "session should be cleared after rotation");
  });

  it("markSuccess resets streak so rotation requires N more consecutive empties", () => {
    setSession("bot-2", "sess-abc", 3);

    // One empty — streak at 1
    assert.equal(rotateIfExhausted("bot-2"), false);
    // Successful response — streak reset to 0
    markSuccess("bot-2");
    // One more empty — streak back to 1, no rotation
    assert.equal(rotateIfExhausted("bot-2"), false);
    // Second empty in a row — now rotates
    assert.equal(rotateIfExhausted("bot-2"), true);
  });

  it("rotateIfExhausted tracks streak for sessions with no prior setSession call", () => {
    // Key "bot-1" has never had setSession called — circuit breaker still works
    assert.equal(rotateIfExhausted("bot-1"), false);
    assert.equal(rotateIfExhausted("bot-1"), true);
  });

  it("markSuccess is a no-op for unknown keys", () => {
    assert.doesNotThrow(() => markSuccess("unknown-key"));
  });
});
