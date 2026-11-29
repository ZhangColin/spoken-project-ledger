import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OwnerMappingError,
  resolveSingleOwnerId,
  selectExistingOwnerId,
} from "../src/lib/app-auth-owner.ts";

test("owner mapping reuses the sole active account without changing its identity", () => {
  assert.equal(
    selectExistingOwnerId([{ id: "synthetic-existing-owner", status: "active" }]),
    "synthetic-existing-owner",
  );
});

test("owner mapping requires explicit selection for multiple accounts", () => {
  const accounts = [
    { id: "synthetic-owner-a", status: "active" },
    { id: "synthetic-owner-b", status: "active" },
  ];
  assert.throws(
    () => selectExistingOwnerId(accounts),
    OwnerMappingError,
  );
  assert.equal(selectExistingOwnerId(accounts, "synthetic-owner-b"), "synthetic-owner-b");
});

test("inactive and unknown explicit owners are rejected", () => {
  assert.throws(
    () => selectExistingOwnerId([{ id: "synthetic-inactive", status: "disabled" }]),
    OwnerMappingError,
  );
  assert.throws(
    () => selectExistingOwnerId([{ id: "synthetic-active", status: "active" }], "unknown-owner"),
    OwnerMappingError,
  );
  assert.throws(
    () => selectExistingOwnerId([{ id: "synthetic-inactive", status: "disabled" }], "synthetic-inactive"),
    OwnerMappingError,
  );
});

function fakePool({ mapped = [], accounts = [], connectError, queryErrorOn } = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql: String(sql), values });
      if (queryErrorOn && String(sql).includes(queryErrorOn)) {
        const error = new Error("synthetic secret-like message");
        error.stack = "synthetic secret-like stack";
        error.code = "UNTRUSTED_SYNTHETIC_CODE";
        throw error;
      }
      if (String(sql).includes("FROM app_auth_identity")) return { rows: mapped };
      if (String(sql).includes("FROM accounts WHERE id = $1")) {
        return { rows: accounts.filter((account) => account.id === values[0]) };
      }
      if (String(sql).includes("FROM accounts ORDER BY")) return { rows: accounts };
      return { rows: [] };
    },
    release() {},
  };
  return {
    calls,
    async connect() {
      if (connectError) throw connectError;
      return client;
    },
  };
}

test("database owner resolution maps an existing account id without replacing it", async () => {
  const database = fakePool({
    accounts: [{ id: "synthetic-existing-owner", status: "active" }],
  });
  const ownerId = await resolveSingleOwnerId(database, "");
  assert.equal(ownerId, "synthetic-existing-owner");
  const mapping = database.calls.find((call) => call.sql.includes("INSERT INTO app_auth_identity"));
  assert.deepEqual(mapping.values, ["synthetic-existing-owner"]);
  assert.equal(database.calls.some((call) => call.sql.includes("INSERT INTO accounts")), false);
});

test("database owner resolution refuses ambiguous accounts without writing a mapping", async () => {
  const database = fakePool({
    accounts: [
      { id: "synthetic-owner-a", status: "active" },
      { id: "synthetic-owner-b", status: "active" },
    ],
  });
  await assert.rejects(
    () => resolveSingleOwnerId(database, ""),
    OwnerMappingError,
  );
  assert.equal(database.calls.some((call) => call.sql.includes("INSERT INTO app_auth_identity")), false);
  assert.equal(database.calls.some((call) => call.sql === "ROLLBACK"), true);
});

test("database owner resolution will not change a saved owner mapping", async () => {
  const database = fakePool({
    mapped: [{ owner_id: "synthetic-saved-owner" }],
    accounts: [{ id: "synthetic-saved-owner", status: "active" }],
  });
  await assert.rejects(
    () => resolveSingleOwnerId(database, "synthetic-other-owner"),
    OwnerMappingError,
  );
  assert.equal(database.calls.some((call) => call.sql.includes("INSERT INTO app_auth_identity")), false);
  assert.equal(database.calls.some((call) => call.sql === "ROLLBACK"), true);
});

test("a saved mapping to a non-active owner is rejected", async () => {
  const database = fakePool({
    mapped: [{ owner_id: "synthetic-saved-owner" }],
    accounts: [{ id: "synthetic-saved-owner", status: "disabled" }],
  });
  await assert.rejects(
    () => resolveSingleOwnerId(database, "synthetic-saved-owner"),
    OwnerMappingError,
  );
  assert.equal(database.calls.some((call) => call.sql.includes("INSERT INTO app_auth_identity")), false);
});

test("owner database connection and SQL errors propagate and SQL failures roll back", async () => {
  const connectError = new Error("synthetic private connection detail");
  connectError.code = "UNTRUSTED_SYNTHETIC_CODE";
  await assert.rejects(
    () => resolveSingleOwnerId(fakePool({ connectError }), "synthetic-owner"),
    (error) => error === connectError,
  );

  const database = fakePool({ queryErrorOn: "pg_advisory_xact_lock" });
  await assert.rejects(
    () => resolveSingleOwnerId(database, "synthetic-owner"),
    (error) => error instanceof Error &&
      error.message === "synthetic secret-like message",
  );
  assert.equal(database.calls.some((call) => call.sql === "ROLLBACK"), true);
});
