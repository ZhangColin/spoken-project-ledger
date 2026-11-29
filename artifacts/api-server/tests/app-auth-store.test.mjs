import assert from "node:assert/strict";
import { test } from "node:test";
import { createDatabaseAuthStore } from "../src/lib/app-auth-store.ts";

test("session store uses the exact required insert columns", async () => {
  const queries = [];
  let released = false;
  const store = createDatabaseAuthStore(
    async () => "synthetic-owner",
    {
      async connect() {
        return {
          async query(sql, values) {
            queries.push({ sql: String(sql), values });
            return { rows: [] };
          },
          release() { released = true; },
        };
      },
    },
  );

  await store.createSession({
    tokenHash: "synthetic-token-hash",
    ownerId: "synthetic-owner-id",
    authVersion: "synthetic-auth-version",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
  });
  assert.equal(queries.length, 1);
  assert.match(
    queries[0].sql,
    /INSERT INTO app_auth_sessions\s*\(token_hash, owner_id, auth_version, expires_at\)/,
  );
  assert.deepEqual(queries[0].values, [
    "synthetic-token-hash",
    "synthetic-owner-id",
    "synthetic-auth-version",
    new Date("2030-01-01T00:00:00.000Z"),
  ]);
  assert.equal(released, true);
});

test("session connection and insert errors propagate while releasing clients", async () => {
  const connectionError = new Error("synthetic private connection details");
  connectionError.stack = "synthetic private stack";
  connectionError.code = "UNTRUSTED_SYNTHETIC_CODE";
  const connectFailureStore = createDatabaseAuthStore(
    async () => "synthetic-owner",
    { async connect() { throw connectionError; } },
  );
  await assert.rejects(
    () => connectFailureStore.createSession({
      tokenHash: "synthetic-hash",
      ownerId: "synthetic-owner",
      authVersion: "synthetic-version",
      expiresAt: new Date(),
    }),
    (error) => error === connectionError,
  );

  const insertError = new Error("synthetic private insert details");
  insertError.stack = "synthetic private insert stack";
  insertError.code = "UNTRUSTED_SYNTHETIC_CODE";
  let released = false;
  const insertFailureStore = createDatabaseAuthStore(
    async () => "synthetic-owner",
    {
      async connect() {
        return {
          async query() { throw insertError; },
          release() { released = true; },
        };
      },
    },
  );
  await assert.rejects(
    () => insertFailureStore.createSession({
      tokenHash: "synthetic-hash",
      ownerId: "synthetic-owner",
      authVersion: "synthetic-version",
      expiresAt: new Date(),
    }),
    (error) => error === insertError,
  );
  assert.equal(released, true);
});
