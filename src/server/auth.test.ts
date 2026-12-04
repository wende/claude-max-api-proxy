import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { initApiKey, initAdminKey, apiKeyAuth, adminAuth, isAuthEnabled } from "./auth.js";

function mockRes() {
  const state: { statusCode: number; body: unknown } = { statusCode: 200, body: null };
  const res = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      state.body = payload;
      return res;
    },
  } as unknown as Response;
  return { res, state };
}

function mockReq(path: string, authHeader?: string): Request {
  return {
    path,
    headers: authHeader ? { authorization: authHeader } : {},
  } as unknown as Request;
}

describe("auth middleware", () => {
  afterEach(() => {
    delete process.env.PROXY_API_KEY;
    delete process.env.PROXY_ADMIN_KEY;
    process.env.PROXY_API_KEY = "off";
    initApiKey();
    initAdminKey();
    delete process.env.PROXY_API_KEY;
  });

  it("generates a random key when PROXY_API_KEY is unset", () => {
    delete process.env.PROXY_API_KEY;
    const status = initApiKey();
    assert.equal(status.enabled, true);
    assert.equal(status.generated, true);
    assert.ok(status.key?.startsWith("sk-proxy-"));
    assert.equal(isAuthEnabled(), true);
  });

  it("disables API key auth when PROXY_API_KEY=off", () => {
    process.env.PROXY_API_KEY = "off";
    const status = initApiKey();
    assert.equal(status.enabled, false);
    assert.equal(status.key, null);
    assert.equal(isAuthEnabled(), false);
  });

  it("treats PROXY_ADMIN_KEY=off as disabled, never as literal credential 'off'", () => {
    process.env.PROXY_API_KEY = "off";
    process.env.PROXY_ADMIN_KEY = "off";
    initApiKey();
    const adminStatus = initAdminKey();
    assert.equal(adminStatus.configured, false);
    assert.equal(adminStatus.fallback, true);

    const { res, state } = mockRes();
    let nextCalled = false;
    adminAuth(mockReq("/admin/usage", "Bearer off"), res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(state.statusCode, 403);
  });

  it("enforces PROXY_API_KEY on /v1/* while leaving /health public", () => {
    process.env.PROXY_API_KEY = "secret-key-123";
    initApiKey();

    let healthNext = false;
    apiKeyAuth(mockReq("/health"), mockRes().res, () => {
      healthNext = true;
    });
    assert.equal(healthNext, true);

    const unauth = mockRes();
    let unauthNext = false;
    apiKeyAuth(mockReq("/v1/models"), unauth.res, () => {
      unauthNext = true;
    });
    assert.equal(unauthNext, false);
    assert.equal(unauth.state.statusCode, 401);

    let authNext = false;
    apiKeyAuth(mockReq("/v1/models", "Bearer secret-key-123"), mockRes().res, () => {
      authNext = true;
    });
    assert.equal(authNext, true);
  });

  it("requires dedicated PROXY_ADMIN_KEY when configured", () => {
    process.env.PROXY_API_KEY = "api-key";
    process.env.PROXY_ADMIN_KEY = "admin-key";
    initApiKey();
    initAdminKey();

    const wrongKey = mockRes();
    let wrongNext = false;
    adminAuth(mockReq("/admin/usage", "Bearer api-key"), wrongKey.res, () => {
      wrongNext = true;
    });
    assert.equal(wrongNext, false);
    assert.equal(wrongKey.state.statusCode, 401);

    let okNext = false;
    adminAuth(mockReq("/admin/usage", "Bearer admin-key"), mockRes().res, () => {
      okNext = true;
    });
    assert.equal(okNext, true);
  });
});
