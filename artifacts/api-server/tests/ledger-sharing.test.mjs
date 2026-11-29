import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/lib/ledger-domain/model.ts";
import {
  DEFAULT_LEDGER_PERMISSIONS,
  normalizeGrantPermissions,
  requiredPermissionsForSharedChanges,
} from "../src/lib/ledger-sharing-permissions.ts";

test("shared access defaults to read-only and only owners can explicitly add write scopes", () => {
  assert.deepEqual(normalizeGrantPermissions(undefined), DEFAULT_LEDGER_PERMISSIONS);
  assert.deepEqual(
    normalizeGrantPermissions(["tasks:write", "tasks:read", "projects:write", "projects:read"]),
    ["projects:read", "projects:write", "tasks:read", "tasks:write"],
  );
  assert.throws(
    () => normalizeGrantPermissions(["projects:write", "tasks:read"]),
    (error) => error instanceof AppError && error.code === "READ_SCOPE_REQUIRED",
  );
});

test("delete, attachment, import/export and access management scopes remain unavailable", () => {
  for (const permission of [
    "projects:delete",
    "tasks:delete",
    "attachments:read",
    "attachments:write",
    "attachments:delete",
    "data:import",
    "data:export",
    "access:manage",
  ]) {
    assert.throws(
      () => normalizeGrantPermissions(["projects:read", "tasks:read", permission]),
      (error) => error instanceof AppError &&
        error.status === 403 &&
        error.code === "SENSITIVE_PERMISSION_REQUIRES_APPROVAL",
      permission,
    );
  }
});

test("shared changes require separate read/write scopes and reject private fields or operations", () => {
  assert.deepEqual(
    requiredPermissionsForSharedChanges([{
      type: "update",
      id: "synthetic-task",
      values: { next_action: "Synthetic next step" },
    }]),
    ["tasks:read", "tasks:write"],
  );
  assert.deepEqual(
    requiredPermissionsForSharedChanges([{
      type: "project",
      id: "synthetic-project",
      values: { goal: "Synthetic goal" },
    }]),
    ["projects:read", "projects:write"],
  );
  for (const change of [
    { type: "update", id: "task", values: { attachment_ids: [] } },
    { type: "document", id: "doc", values: { filename: "synthetic.pdf" } },
    { type: "settings", values: { enabled: true } },
    { type: "restore", values: { data: {} } },
    { type: "delete", id: "task", values: {} },
    { type: "update", id: "task", values: { source_ref: "private" } },
  ]) {
    assert.throws(
      () => requiredPermissionsForSharedChanges([change]),
      (error) => error instanceof AppError &&
        error.status === 403 &&
        (error.code === "SENSITIVE_PERMISSION_REQUIRES_APPROVAL" || error.code === "SHARED_FIELD_DENIED"),
      JSON.stringify(change),
    );
  }
});
