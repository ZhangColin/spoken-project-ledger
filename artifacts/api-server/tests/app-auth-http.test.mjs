import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAuthService } from "./app-auth-test-support.mjs";

process.env.LOG_LEVEL = "silent";
process.env.DATABASE_URL ||= "postgresql://synthetic:synthetic@127.0.0.1:1/synthetic_test";

const expressModule = await import("express");
const express = expressModule.default;
const { createApp, getRequestLogLevel } = await import("../src/app.ts");
const { createAuthHttpHandlers } = await import("../src/lib/app-auth-http.ts");
const { createAuthService } = await import("../src/lib/app-auth-service.ts");

async function startServer(authService) {
  const apiRouter = express.Router();
  let protectedMutationCount = 0;
  apiRouter.get("/healthz", (_req, res) => res.json({ status: "ok" }));
  apiRouter.post("/operations", (req, res) => {
    protectedMutationCount += 1;
    res.json({ owner_id: req.authOwnerId });
  });
  const server = createApp({ authService, apiRouter }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  return {
    base: `http://127.0.0.1:${address.port}`,
    server,
    protectedMutationCount: () => protectedMutationCount,
    close: () => new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())),
  };
}

test("every non-login app endpoint rejects missing sessions with 401", async () => {
  const { service } = createMemoryAuthService();
  const running = await startServer(service);
  try {
    const endpoints = [
      ["GET", "/api/healthz"],
      ["GET", "/api/auth/session"],
      ["POST", "/api/auth/logout"],
      ["GET", "/api/state"],
      ["POST", "/api/initialize"],
      ["POST", "/api/preview"],
      ["GET", "/api/operations"],
      ["POST", "/api/operations"],
      ["GET", "/api/export"],
      ["GET", "/api/account-backup"],
      ["POST", "/api/intake/preview"],
      ["POST", "/api/storage/uploads/request-url"],
      ["GET", "/api/storage/public-objects/synthetic.txt"],
      ["GET", "/api/storage/objects/synthetic.txt"],
      ["POST", "/api/account-import/preview"],
      ["POST", "/api/account-import/commit"],
      ["GET", "/api/account-files/resolve"],
      ["GET", "/api/ledger-shares"],
      ["GET", "/api/shared-ledgers"],
      ["POST", "/api/voice/organize"],
      ["GET", "/api/voice/settings"],
      ["PUT", "/api/voice/openai-key"],
      ["GET", "/api/mcp/oauth/authorize"],
      ["POST", "/api/mcp/oauth/token"],
      ["POST", "/api/mcp"],
      ["GET", "/.well-known/oauth-authorization-server"],
    ];

    for (const [method, path] of endpoints) {
      const response = await fetch(`${running.base}${path}`, { method });
      assert.equal(response.status, 401, `${method} ${path}`);
    }
    assert.equal(running.protectedMutationCount(), 0);
  } finally {
    await running.close();
  }
});

test("same-origin login, protected requests, and logout invalidation work", async () => {
  const { service, username, password, ownerId } = createMemoryAuthService();
  const running = await startServer(service);
  try {
    const offOrigin = await fetch(`${running.base}/api/auth/login`, {
      method: "POST",
      headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(offOrigin.status, 403);

    const badLogin = await fetch(`${running.base}/api/auth/login`, {
      method: "POST",
      headers: { Origin: running.base, "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "wrong synthetic password" }),
    });
    assert.equal(badLogin.status, 401);

    const login = await fetch(`${running.base}/api/auth/login`, {
      method: "POST",
      headers: { Origin: running.base, "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(login.status, 200);
    const loginBody = await login.json();
    assert.deepEqual(loginBody, { authenticated: true, display_name: "本人" });
    assert.equal(JSON.stringify(loginBody).includes(password), false);
    const cookie = login.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Strict/);
    const cookiePair = cookie.split(";")[0];

    const health = await fetch(`${running.base}/api/healthz`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const crossOriginMutation = await fetch(`${running.base}/api/operations`, {
      method: "POST",
      headers: { Cookie: cookiePair, Origin: "https://attacker.example" },
    });
    assert.equal(crossOriginMutation.status, 403);
    assert.equal(running.protectedMutationCount(), 0);

    const operation = await fetch(`${running.base}/api/operations`, {
      method: "POST",
      headers: { Cookie: cookiePair, Origin: running.base },
    });
    assert.equal(operation.status, 200);
    assert.deepEqual(await operation.json(), { owner_id: ownerId });

    const logout = await fetch(`${running.base}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: cookiePair, Origin: running.base },
    });
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
    const afterLogout = await fetch(`${running.base}/api/healthz`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    await running.close();
  }
});

test("direct password login works through the session cookie even with a malformed legacy hash", async () => {
  const password = "  synthetic direct 密碼🔐  ";
  const { service, username } = createMemoryAuthService({
    password,
    env: {
      APP_LOGIN_PASSWORD: password,
      APP_LOGIN_PASSWORD_HASH: "malformed-synthetic-hash",
    },
  });
  const records = [];
  const running = await startServer(service, (record) => records.push(record));
  try {
    const wrongPassword = await fetch(`${running.base}/api/auth/login`, {
      method: "POST",
      headers: { Origin: running.base, "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: `${password}x` }),
    });
    assert.equal(wrongPassword.status, 401);
    assert.equal((await wrongPassword.json()).error, "INVALID_LOGIN");

    const wrongUsername = await fetch(`${running.base}/api/auth/login`, {
      method: "POST",
      headers: { Origin: running.base, "Content-Type": "application/json" },
      body: JSON.stringify({ username: "not-the-synthetic-owner", password }),
    });
    assert.equal(wrongUsername.status, 401);
    assert.equal((await wrongUsername.json()).error, "INVALID_LOGIN");

    const login = await fetch(`${running.base}/api/auth/login`, {
      method: "POST",
      headers: { Origin: running.base, "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(login.status, 200);
    const body = await login.json();
    assert.deepEqual(body, { authenticated: true, display_name: "本人" });
    assert.equal(JSON.stringify(body).includes(password), false);

    const cookie = login.headers.get("set-cookie").split(";")[0];
    const session = await fetch(`${running.base}/api/auth/session`, {
      headers: { Cookie: cookie },
    });
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), { authenticated: true, display_name: "本人" });
    assert.deepEqual(records, []);
  } finally {
    await running.close();
  }
});

test("missing login configuration leaves the login route closed but the form path available", async () => {
  const service = createAuthService({
    store: {
      resolveOwnerId: async () => "synthetic-owner",
      createSession: async () => {},
      findSession: async () => null,
      revokeSession: async () => {},
    },
    env: {},
  });
  const running = await startServer(service);
  try {
    const login = await fetch(`${running.base}/api/auth/login`, {
      method: "POST",
      headers: { Origin: running.base, "Content-Type": "application/json" },
      body: JSON.stringify({ username: "synthetic", password: "synthetic-only-password-42" }),
    });
    assert.equal(login.status, 503);
    const body = await login.json();
    assert.equal(body.error, "AUTH_NOT_READY");
    assert.equal(JSON.stringify(body).includes("synthetic-only-password-42"), false);

    const unauthenticated = await fetch(`${running.base}/api/healthz`);
    assert.equal(unauthenticated.status, 401);
  } finally {
    await running.close();
  }
});

test("invalid credentials retain the generic 401 response", async () => {
  const { service, username } = createMemoryAuthService();
  const running = await startServer(service);
  try {
    const response = await fetch(`${running.base}/api/auth/login`, {
      method: "POST",
      headers: { Origin: running.base, "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "wrong synthetic password" }),
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), {
      error: "INVALID_LOGIN",
      message: "用户名或密码不正确。",
    });
  } finally {
    await running.close();
  }
});

test("login 503 requests use the ordinary error request-log level", () => {
  assert.equal(getRequestLogLevel("/api/auth/login", 503, true), "error");
  assert.equal(getRequestLogLevel("/api/auth/login?source=test", 503, true), "error");
  assert.equal(getRequestLogLevel("/api/auth/login", 401, false), "warn");
  assert.equal(getRequestLogLevel("/api/state", 503, true), "error");
});

