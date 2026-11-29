import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import express from "express";

const connectionString = process.env.LEDGER_SHARING_TEST_DATABASE_URL;
const tempRoot = process.env.LEDGER_SHARING_TEST_TEMP_ROOT;
if (!connectionString || !tempRoot) {
  throw new Error("Run only through run-ledger-sharing-integration.sh.");
}
const parsedDatabaseUrl = new URL(connectionString);
const socketDirectory = parsedDatabaseUrl.searchParams.get("host");
if (
  parsedDatabaseUrl.pathname !== "/ledger_sharing_test" ||
  !socketDirectory?.startsWith(`${tempRoot}/socket`) ||
  process.env.PGHOST !== socketDirectory ||
  process.env.PGPORT !== parsedDatabaseUrl.port
) {
  throw new Error("The test was not given an isolated temporary database.");
}
process.env.DATABASE_URL = connectionString;

const { pool } = await import("@workspace/db");
const { createLedgerSharingRouter } = await import("../src/routes/ledger-sharing.ts");
const { getAccountScope } = await import("../src/lib/auth.ts");

const owner = "user_synthetic_owner";
const assistant = "user_synthetic_assistant";
const third = "user_synthetic_third";
const serverApp = express();
let server;
let baseUrl;

function syntheticLedger(suffix) {
  return {
    projects: [{
      id: `synthetic-project-${suffix}`,
      name: `Synthetic project ${suffix}`,
      goal: `Synthetic goal ${suffix}`,
      status: "active",
      completion_rule: "Synthetic completion rule",
      external_links: ["https://synthetic.invalid/private"],
      version: 1,
      created_at: "2026-01-01T00:00:00.000Z",
    }],
    tasks: [{
      id: `synthetic-task-${suffix}`,
      project_id: `synthetic-project-${suffix}`,
      title: `Synthetic task ${suffix}`,
      status: "todo",
      next_action: "Review synthetic fixture",
      dependencies: [],
      verification_state: "unverified",
      source_ref: "Synthetic private source reference",
      attachment_ids: ["img_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
      version: 1,
      updated_at: "2026-01-01T00:00:00.000Z",
    }],
    documents: [{
      id: `synthetic-doc-private-${suffix}`,
      project_id: `synthetic-project-${suffix}`,
      filename: "synthetic-private.pdf",
      versions: [{
        id: `synthetic-version-${suffix}`,
        library_ref: "libfile_SyntheticPrivate",
        summary: "Synthetic private version",
        created_at: "2026-01-01T00:00:00.000Z",
      }],
      current_version: `synthetic-version-${suffix}`,
      accepted_version: null,
    }],
    pending: [{ id: "synthetic-pending-private", question: "Synthetic only" }],
    settings: {
      timezone: "UTC",
      intervalHours: 24,
      workStart: "09:00",
      workEnd: "17:00",
      enabled: false,
    },
    reminderLog: [{ reason: "Synthetic private reminder" }],
  };
}

function errorHandler(error, _req, res, _next) {
  const status = Number.isInteger(error?.status) ? error.status : 500;
  res.status(status).json({
    error: error?.code ?? "INTERNAL_ERROR",
    message: error?.message ?? "Unexpected test error",
    ...(error?.details ?? {}),
  });
}

serverApp.use(express.json());
serverApp.use("/api", createLedgerSharingRouter({
  getActorId: (req) => req.get("x-synthetic-actor") ?? null,
  ensureAccount: async (actorId) => {
    await pool.query(
      "INSERT INTO accounts (id, display_name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING",
      [actorId],
    );
  },
  verifySameOrigin: (req) => req.get("origin") === "https://synthetic.test",
}));
serverApp.use(errorHandler);

async function call(actorId, path, method = "GET", body, options = {}) {
  const headers = {
    origin: options.origin ?? "https://synthetic.test",
    ...(actorId ? {
      "x-synthetic-actor": actorId,
      "X-Ledger-Account-Scope": getAccountScope(actorId),
    } : {}),
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  };
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

function operation({
  id,
  revision,
  changes,
  rawText = "Synthetic shared change",
}) {
  return {
    operation_id: id,
    idempotency_key: id,
    source_event_id: id,
    base_version: revision,
    occurred_at: new Date().toISOString(),
    raw_text: rawText,
    changes,
  };
}

before(async () => {
  await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
  const baseSchema = await readFile(new URL("./fixtures/mcp-postgres-base.sql", import.meta.url), "utf8");
  const sharingMigration = await readFile(
    new URL("../../../lib/db/migrations/0003_ledger_sharing.sql", import.meta.url),
    "utf8",
  );
  await pool.query(baseSchema);
  await pool.query(sharingMigration);
  for (const [id, label, suffix] of [
    [owner, "Synthetic owner", "owner"],
    [assistant, "Synthetic assistant", "assistant"],
    [third, "Synthetic third party", "third"],
  ]) {
    await pool.query("INSERT INTO accounts (id, display_name) VALUES ($1, $2)", [id, label]);
    await pool.query(
      "INSERT INTO ledgers (owner_id, revision, data, last_operation) VALUES ($1, 0, $2::jsonb, '')",
      [id, JSON.stringify(syntheticLedger(suffix))],
    );
  }

  await new Promise((resolve, reject) => {
    server = serverApp.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve());
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.query("DELETE FROM accounts WHERE id = ANY($1::text[])", [[owner, assistant, third]]).catch(() => undefined);
  await pool.end();
});

test("synthetic session sharing enforces owner, scope, revocation, audit, idempotency and concurrency", async () => {
  const noAuth = await call(null, "/api/shared-ledgers");
  assert.equal(noAuth.status, 401, "missing authenticated actor is rejected");

  const badScope = await fetch(`${baseUrl}/api/shared-ledgers`, {
    headers: {
      origin: "https://synthetic.test",
      "x-synthetic-actor": assistant,
      "X-Ledger-Account-Scope": "forged",
    },
  });
  assert.equal(badScope.status, 409, "account scope is checked against the authenticated actor");

  const wrongOrigin = await call(assistant, "/api/shared-ledgers", "GET", undefined, {
    origin: "https://attacker.invalid",
  });
  assert.equal(wrongOrigin.status, 403, "cross-origin state-changing/read access is rejected");

  const forgedOwner = await call(owner, "/api/ledger-shares", "POST", {
    owner_id: third,
    grantee_id: assistant,
    request_id: "10000000-0000-4000-8000-000000000001",
  });
  assert.equal(forgedOwner.status, 400, "caller cannot choose a ledger owner");

  const grantRequest = {
    grantee_id: assistant,
    permissions: ["projects:read", "tasks:read"],
    request_id: "10000000-0000-4000-8000-000000000002",
  };
  const grant = await call(owner, "/api/ledger-shares", "POST", grantRequest);
  assert.equal(grant.status, 201);
  assert.deepEqual(grant.payload.share.permissions, ["projects:read", "tasks:read"]);
  const shareId = grant.payload.share.id;

  const grantRetry = await call(owner, "/api/ledger-shares", "POST", grantRequest);
  assert.equal(grantRetry.status, 200);
  assert.equal(grantRetry.payload.duplicate, true, "same grant request is idempotent");
  const replayGrant = await call(owner, "/api/ledger-shares", "POST", {
    ...grantRequest,
    grantee_id: third,
  });
  assert.equal(replayGrant.status, 409, "same request ID with changed content is rejected");

  for (const sensitivePermission of ["tasks:delete", "attachments:read", "data:export", "access:manage"]) {
    const blocked = await call(owner, "/api/ledger-shares", "POST", {
      grantee_id: third,
      permissions: ["projects:read", "tasks:read", sensitivePermission],
      request_id: `20000000-0000-4000-8000-${String(10 + ["tasks:delete", "attachments:read", "data:export", "access:manage"].indexOf(sensitivePermission)).padStart(12, "0")}`,
    });
    assert.equal(blocked.status, 403, `${sensitivePermission} is not grantable`);
  }

  const ownerShares = await call(owner, "/api/ledger-shares");
  assert.equal(ownerShares.status, 200);
  assert.equal(ownerShares.payload.shares.length, 1);
  const incoming = await call(assistant, "/api/shared-ledgers");
  assert.equal(incoming.status, 200);
  assert.equal(incoming.payload.ledgers.length, 1);
  const state = await call(assistant, `/api/shared-ledgers/${shareId}/state`);
  assert.equal(state.status, 200);
  assert.equal(state.payload.data.projects[0].id, "synthetic-project-owner");
  assert.equal(state.payload.data.tasks[0].id, "synthetic-task-owner");
  assert.equal("owner_id" in state.payload, false);
  assert.equal("documents" in state.payload.data, false);
  assert.equal("settings" in state.payload.data, false);
  assert.equal("source_ref" in state.payload.data.tasks[0], false);
  assert.equal("attachment_ids" in state.payload.data.tasks[0], false);
  assert.equal("external_links" in state.payload.data.projects[0], false);

  const thirdIncoming = await call(third, "/api/shared-ledgers");
  assert.equal(thirdIncoming.status, 200);
  assert.deepEqual(thirdIncoming.payload.ledgers, []);
  const thirdReadsGuessedShare = await call(third, `/api/shared-ledgers/${shareId}/state`);
  assert.equal(thirdReadsGuessedShare.status, 404, "third account cannot use another actor's share ID");

  const viewerWrite = await call(assistant, `/api/shared-ledgers/${shareId}/operations`, "POST", {
    ...operation({
      id: "synthetic-viewer-write",
      revision: 0,
      changes: [{ type: "update", id: "synthetic-task-owner", values: { next_action: "Denied" } }],
    }),
    confirmed: true,
  });
  assert.equal(viewerWrite.status, 403, "read-only grant cannot write");

  const revoke = await call(owner, `/api/ledger-shares/${shareId}/revoke`, "POST", {
    request_id: "10000000-0000-4000-8000-000000000003",
  });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.payload.share.status, "revoked");
  assert.equal((await call(assistant, `/api/shared-ledgers/${shareId}/state`)).status, 404);
  assert.equal((await call(assistant, `/api/shared-ledgers/${shareId}/operations`, "POST", {
    ...operation({
      id: "synthetic-revoked-write",
      revision: 0,
      changes: [{ type: "update", id: "synthetic-task-owner", values: { next_action: "Denied" } }],
    }),
    confirmed: true,
  })).status, 404, "existing authenticated session loses shared access after revocation");

  const editorGrant = await call(owner, "/api/ledger-shares", "POST", {
    grantee_id: assistant,
    permissions: ["projects:read", "tasks:read", "projects:write", "tasks:write"],
    request_id: "10000000-0000-4000-8000-000000000004",
  });
  assert.equal(editorGrant.status, 201);
  const editorShareId = editorGrant.payload.share.id;

  const baseUpdate = operation({
    id: "synthetic-shared-update-1",
    revision: 0,
    changes: [{ type: "update", id: "synthetic-task-owner", values: { next_action: "Updated by synthetic assistant" } }],
  });
  const preview = await call(assistant, `/api/shared-ledgers/${editorShareId}/preview`, "POST", baseUpdate);
  assert.equal(preview.status, 200, JSON.stringify(preview.payload));
  assert.match(preview.payload.summary, /1/);
  const beforeCommit = await pool.query("SELECT revision FROM ledgers WHERE owner_id = $1", [owner]);
  assert.equal(beforeCommit.rows[0].revision, 0, "preview has no write side effect");

  const sensitiveChange = await call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", {
    ...operation({
      id: "synthetic-attachment-write",
      revision: 0,
      changes: [{
        type: "update",
        id: "synthetic-task-owner",
        values: { attachment_ids: ["img_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] },
      }],
    }),
    confirmed: true,
  });
  assert.equal(sensitiveChange.status, 403, "task editor cannot mutate attachments");
  const documentChange = await call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", {
    ...operation({
      id: "synthetic-document-write",
      revision: 0,
      changes: [{ type: "document", id: "synthetic-doc-private", values: { filename: "changed.pdf" } }],
    }),
    confirmed: true,
  });
  assert.equal(documentChange.status, 403, "attachments and documents have no shared write route");

  const committed = await call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", {
    ...baseUpdate,
    confirmed: true,
  });
  assert.equal(committed.status, 201);
  assert.equal(committed.payload.operation_id, baseUpdate.operation_id);
  assert.equal("before" in committed.payload, false);
  assert.equal("after" in committed.payload, false);
  assert.equal("raw_text" in committed.payload, false);
  assert.equal("actor_id" in committed.payload, false);
  const operationRow = await pool.query(
    "SELECT receipt FROM operations WHERE owner_id = $1 AND operation_id = $2",
    [owner, baseUpdate.operation_id],
  );
  assert.equal(operationRow.rows[0].receipt.actor_id, assistant, "receipt records the actual logged-in operator");
  assert.equal(operationRow.rows[0].receipt.shared_share_id, editorShareId);
  const duplicate = await call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", {
    ...baseUpdate,
    confirmed: true,
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.payload.duplicate, true);
  const changedReplay = await call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", {
    ...baseUpdate,
    raw_text: "Different synthetic content",
    confirmed: true,
  });
  assert.equal(changedReplay.status, 409, "same idempotency ID with changed content is rejected");

  const projectWrite = await call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", {
    ...operation({
      id: "synthetic-project-update",
      revision: 1,
      changes: [{
        type: "project",
        id: "synthetic-project-owner",
        values: { goal: "Updated by synthetic assistant" },
      }],
    }),
    confirmed: true,
  });
  assert.equal(projectWrite.status, 201, "editor can update project fields");

  const staleA = operation({
    id: "synthetic-concurrent-a",
    revision: 2,
    changes: [{ type: "update", id: "synthetic-task-owner", values: { next_action: "Concurrent A" } }],
  });
  const staleB = operation({
    id: "synthetic-concurrent-b",
    revision: 2,
    changes: [{ type: "update", id: "synthetic-task-owner", values: { next_action: "Concurrent B" } }],
  });
  const [concurrentA, concurrentB] = await Promise.all([
    call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", { ...staleA, confirmed: true }),
    call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", { ...staleB, confirmed: true }),
  ]);
  assert.deepEqual([concurrentA.status, concurrentB.status].sort(), [201, 409]);
  assert.equal((await pool.query("SELECT revision FROM ledgers WHERE owner_id = $1", [owner])).rows[0].revision, 3);

  const concurrentDuplicateRequest = operation({
    id: "synthetic-concurrent-duplicate",
    revision: 3,
    changes: [{ type: "update", id: "synthetic-task-owner", values: { next_action: "Concurrent duplicate safe" } }],
  });
  const [sameA, sameB] = await Promise.all([
    call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", { ...concurrentDuplicateRequest, confirmed: true }),
    call(assistant, `/api/shared-ledgers/${editorShareId}/operations`, "POST", { ...concurrentDuplicateRequest, confirmed: true }),
  ]);
  assert.deepEqual([sameA.status, sameB.status].sort(), [200, 201]);
  assert.equal([sameA.payload.duplicate, sameB.payload.duplicate].filter(Boolean).length, 1);
  const duplicateCount = await pool.query(
    "SELECT count(*)::int AS count FROM operations WHERE owner_id = $1 AND operation_id = $2",
    [owner, concurrentDuplicateRequest.operation_id],
  );
  assert.equal(duplicateCount.rows[0].count, 1);

  const auditRows = await pool.query(
    `SELECT action, actor_id, ledger_owner_id FROM ledger_share_audit
     WHERE ledger_owner_id = $1 ORDER BY created_at`,
    [owner],
  );
  assert.ok(auditRows.rows.some((row) => row.action === "grant" && row.actor_id === owner));
  assert.ok(auditRows.rows.some((row) => row.action === "revoke" && row.actor_id === owner));
  assert.equal(auditRows.rows.some((row) => row.ledger_owner_id === assistant), false);

  const assistantOwnLedger = await pool.query("SELECT data FROM ledgers WHERE owner_id = $1", [assistant]);
  assert.equal(
    assistantOwnLedger.rows[0].data.projects[0].id,
    "synthetic-project-assistant",
    "shared access never substitutes the assistant's own ledger identity",
  );
  assert.equal(assistantOwnLedger.rows[0].data.tasks[0].next_action, "Review synthetic fixture");
  const ownerFinal = await pool.query("SELECT revision, data FROM ledgers WHERE owner_id = $1", [owner]);
  assert.equal(ownerFinal.rows[0].revision, 4);
  assert.ok(ownerFinal.rows[0].data.tasks[0].next_action.startsWith("Concurrent "));
  const thirdData = await pool.query("SELECT data FROM ledgers WHERE owner_id = $1", [third]);
  assert.equal(thirdData.rows[0].data.tasks[0].next_action, "Review synthetic fixture");
});
