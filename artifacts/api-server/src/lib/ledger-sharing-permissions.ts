import { AppError, type Change } from "./ledger-domain/model";

export const LEDGER_PERMISSION_CATALOG = [
  "projects:read",
  "projects:write",
  "projects:delete",
  "tasks:read",
  "tasks:write",
  "tasks:delete",
  "attachments:read",
  "attachments:write",
  "attachments:delete",
  "data:import",
  "data:export",
  "access:manage",
] as const;

export type LedgerPermission = (typeof LEDGER_PERMISSION_CATALOG)[number];

export const GRANTABLE_LEDGER_PERMISSIONS = [
  "projects:read",
  "tasks:read",
  "projects:write",
  "tasks:write",
] as const satisfies readonly LedgerPermission[];

export const DEFAULT_LEDGER_PERMISSIONS: LedgerPermission[] = [
  "projects:read",
  "tasks:read",
];

const GRANTABLE_SET = new Set<string>(GRANTABLE_LEDGER_PERMISSIONS);
const ALL_PERMISSION_SET = new Set<string>(LEDGER_PERMISSION_CATALOG);
const PERMISSION_ORDER = new Map(
  LEDGER_PERMISSION_CATALOG.map((permission, index) => [permission, index]),
);
const SHARED_TASK_FIELDS = new Set([
  "title",
  "project_id",
  "status",
  "next_action",
  "planned_date",
  "due_at",
  "waiting_for",
  "expected_result",
  "review_at",
  "dependencies",
  "verification_state",
  "parent_id",
]);
const SHARED_PROJECT_FIELDS = new Set([
  "name",
  "goal",
  "status",
  "start_date",
  "target_end_date",
  "completed_date",
]);

export function normalizeGrantPermissions(value: unknown): LedgerPermission[] {
  const requested = value === undefined ? DEFAULT_LEDGER_PERMISSIONS : value;
  if (
    !Array.isArray(requested) ||
    requested.length === 0 ||
    requested.length > LEDGER_PERMISSION_CATALOG.length ||
    requested.some((permission) => typeof permission !== "string") ||
    new Set(requested).size !== requested.length
  ) {
    throw new AppError(400, "INVALID_SHARE_PERMISSIONS", "共享权限格式无效。");
  }

  const permissions = requested as string[];
  const sensitive = permissions.filter((permission) => ALL_PERMISSION_SET.has(permission) && !GRANTABLE_SET.has(permission));
  if (sensitive.length) {
    throw new AppError(
      403,
      "SENSITIVE_PERMISSION_REQUIRES_APPROVAL",
      "删除、附件、导入导出和账号/权限管理权限尚未开放，需另行批准。",
      { blocked_permissions: sensitive },
    );
  }
  if (permissions.some((permission) => !GRANTABLE_SET.has(permission))) {
    throw new AppError(400, "INVALID_SHARE_PERMISSIONS", "共享权限不受支持。");
  }

  const result = [...permissions] as LedgerPermission[];
  if (result.includes("projects:write") && !result.includes("projects:read")) {
    throw new AppError(400, "READ_SCOPE_REQUIRED", "项目写入必须同时包含项目读取权限。");
  }
  if (result.includes("tasks:write") && !result.includes("tasks:read")) {
    throw new AppError(400, "READ_SCOPE_REQUIRED", "任务写入必须同时包含任务读取权限。");
  }
  return result.sort((left, right) => PERMISSION_ORDER.get(left)! - PERMISSION_ORDER.get(right)!);
}

export function requiredPermissionsForSharedChanges(changes: unknown): LedgerPermission[] {
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > 100) {
    throw new AppError(400, "INVALID_SHARED_CHANGES", "共享变更数量无效。");
  }
  const required = new Set<LedgerPermission>();
  for (const candidate of changes) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new AppError(400, "INVALID_SHARED_CHANGE", "共享变更格式无效。");
    }
    const change = candidate as Partial<Change>;
    const values = change.values;
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      throw new AppError(400, "INVALID_SHARED_CHANGE", "共享变更内容无效。");
    }
    if (change.type === "project") {
      required.add("projects:read");
      required.add("projects:write");
    } else if (change.type === "create" || change.type === "update") {
      required.add("tasks:read");
      required.add("tasks:write");
    } else {
      const sensitive = change.type === "document"
        ? "attachments:write"
        : change.type === "settings"
          ? "access:manage"
          : change.type === "restore"
            ? "data:import"
            : "access:manage";
      throw new AppError(
        403,
        "SENSITIVE_PERMISSION_REQUIRES_APPROVAL",
        "此类变更不在当前共享权限范围内。",
        { required_permission: sensitive },
      );
    }

    if (
      Object.hasOwn(values, "attachment_ids") ||
      Object.hasOwn(values, "library_ref") ||
      Object.hasOwn(values, "accepted_version")
    ) {
      throw new AppError(
        403,
        "SENSITIVE_PERMISSION_REQUIRES_APPROVAL",
        "附件访问权限尚未开放，需另行批准。",
        { required_permission: "attachments:write" },
      );
    }
    const allowedFields = change.type === "project" ? SHARED_PROJECT_FIELDS : SHARED_TASK_FIELDS;
    if (Object.keys(values).some((field) => !allowedFields.has(field))) {
      throw new AppError(403, "SHARED_FIELD_DENIED", "此字段不在当前共享数据权限范围内。");
    }
  }
  return [...required];
}
