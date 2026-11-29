import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AuthConfigurationError,
  createAuthService,
  createPasswordHash,
  verifyPassword,
} from "../src/lib/app-auth-service.ts";
import { createMemoryAuthService } from "./app-auth-test-support.mjs";

test("scrypt password hashes verify without storing plaintext", () => {
  const password = "synthetic-only-password-42";
  const hash = createPasswordHash(password, Buffer.alloc(16, 4));
  assert.match(hash, /^scrypt\$16384\$8\$1\$/);
  assert.equal(hash.includes(password), false);
  assert.equal(verifyPassword(password, hash), true);
  assert.equal(verifyPassword("wrong synthetic password", hash), false);
});

test("missing or malformed login configuration fails closed", async () => {
  const store = {
    resolveOwnerId: async () => "synthetic-owner",
    createSession: async () => {},
    findSession: async () => null,
    revokeSession: async () => {},
  };
  const unconfigured = createAuthService({ store, env: {} });
  await assert.rejects(
    () => unconfigured.login("synthetic-owner", "synthetic-only-password-42"),
    AuthConfigurationError,
  );
  const malformed = createAuthService({
    store,
    env: { APP_LOGIN_USERNAME: "synthetic-owner", APP_LOGIN_PASSWORD_HASH: "not-a-hash" },
  });
  await assert.rejects(
    () => malformed.login("synthetic-owner", "synthetic-only-password-42"),
    AuthConfigurationError,
  );
  assert.ok(AuthConfigurationError);
});

test("non-empty direct password takes precedence and never parses or derives the hash", async () => {
  const username = "synthetic-direct-owner";
  const password = "  synthetic-密碼🔐-exact  ";
  const env = {
    APP_LOGIN_USERNAME: username,
    APP_LOGIN_PASSWORD: password,
    APP_LOGIN_PASSWORD_HASH: "malformed-synthetic-hash",
  };
  let createdSession;
  let scryptCalls = 0;
  const now = () => 1_800_000_000_000;
  const store = {
    async resolveOwnerId() { return "synthetic-owner-id"; },
    async createSession(input) { createdSession = input; },
    async findSession(tokenHash, version) {
      if (
        !createdSession ||
        createdSession.tokenHash !== tokenHash ||
        createdSession.authVersion !== version
      ) return null;
      return { ownerId: createdSession.ownerId, expiresAt: createdSession.expiresAt };
    },
    async revokeSession() {},
  };
  const service = createAuthService({
    store,
    env,
    now,
    derivePasswordDigestForTest() {
      scryptCalls += 1;
      throw new Error("Synthetic test failure: direct mode must not call scrypt.");
    },
  });

  assert.equal(await service.login(username, `${password}x`), null);
  assert.equal(await service.login("different-synthetic-user", password), null);
  assert.equal(createdSession, undefined);

  const login = await service.login(username, password);
  assert.ok(login);
  assert.equal(login.token.length, 43);
  assert.equal(scryptCalls, 0);
  assert.equal(createdSession.authVersion, "direct-password-v1");
  assert.equal(JSON.stringify(createdSession).includes(password), false);
  assert.equal((await service.getSession(login.token))?.ownerId, "synthetic-owner-id");

  env.APP_LOGIN_PASSWORD = "different synthetic direct password";
  assert.equal(await service.getSession(login.token), null);
  assert.equal(scryptCalls, 0);
});

test("empty direct password uses the existing hash fallback", async () => {
  const { service, username, password } = createMemoryAuthService({
    env: { APP_LOGIN_PASSWORD: "" },
  });
  assert.ok(await service.login(username, password));
});

test("wrong synthetic credentials remain a null authentication result", async () => {
  const { service } = createMemoryAuthService();
  assert.equal(await service.login("synthetic-owner", "wrong synthetic password"), null);
});

test("login creates an opaque session bound to the existing owner and logout revokes it", async () => {
  const { service, username, password, ownerId, sessions } = createMemoryAuthService();
  assert.equal(await service.login(username, "incorrect synthetic password"), null);
  assert.equal(await service.login("another-synthetic-name", password), null);

  const result = await service.login(username, password);
  assert.ok(result);
  assert.equal(result.token.length, 43);
  assert.equal(Object.hasOwn(result, "ownerId"), false);
  const stored = [...sessions.values()][0];
  assert.ok(stored);
  assert.notEqual(stored.tokenHash, result.token);
  assert.equal(stored.ownerId, ownerId);
  assert.equal((await service.getSession(result.token))?.ownerId, ownerId);

  await service.logout(result.token);
  assert.equal(await service.getSession(result.token), null);
});

test("sessions expire and password changes invalidate existing sessions", async () => {
  let now = 1_800_000_000_000;
  const { service, username, password, sessions, env } = createMemoryAuthService({ now: () => now });
  const result = await service.login(username, password);
  assert.ok(result);
  assert.ok(await service.getSession(result.token));

  const otherHash = createPasswordHash("new synthetic password 47", Buffer.alloc(16, 8));
  env.APP_LOGIN_PASSWORD_HASH = otherHash;
  assert.equal(await service.getSession(result.token), null);

  env.APP_LOGIN_PASSWORD_HASH = createPasswordHash(password, Buffer.alloc(16, 7));
  now = result.expiresAt.getTime() + 1;
  assert.equal(await service.getSession(result.token), null);
  assert.equal(sessions.size, 1);
});
