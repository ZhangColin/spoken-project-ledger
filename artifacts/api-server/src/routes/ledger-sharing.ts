import { Router, type IRouter, type Request, type RequestHandler, type Response } from "express";
import { AppError, applyChanges, type Ledger, type Submit } from "../lib/ledger-domain/model";
import { getUserId, ensureAccount, verifyAccountScope, verifySameOrigin } from "../lib/auth";
import { readLedger, commitOperation } from "../lib/ledger-store";
import {
  getActiveLedgerShare,
  ledgerSharingStore,
  requireSharePermissions,
} from "../lib/ledger-sharing-store";
import {
  requiredPermissionsForSharedChanges,
  type LedgerPermission,
} from "../lib/ledger-sharing-permissions";

type SharingRouterDependencies = {
  getActorId: (req: Request) => string | null;
  ensureAccount: (actorId: string) => Promise<void>;
  verifySameOrigin: (req: Request) => boolean;
  verifyAccountScope: (req: Request, res: Response, actorId: string) => boolean;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const submitKeys = new Set([
  "operation_id",
  "idempotency_key",
  "source_event_id",
  "base_version",
  "occurred_at",
  "raw_text",
  "changes",
  "confirmed",
]);

function asyncRoute(handler: RequestHandler): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function objectBody(req: Request, allowed: readonly string[], required: readonly string[] = []) {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError(400, "INVALID_REQUEST", "请求内容须为 JSON 对象。");
  }
  const allowedSet = new Set(allowed);
  if (Object.keys(body).some((key) => !allowedSet.has(key))) {
    throw new AppError(400, "UNEXPECTED_FIELD", "请求包含不允许的字段。");
  }
  if (required.some((key) => !Object.hasOwn(body, key))) {
    throw new AppError(400, "MISSING_FIELD", "请求缺少必填字段。");
  }
  return body as Record<string, unknown>;
}

function parseSubmit(req: Request, requireConfirmation: boolean): Submit {
  const body = objectBody(req, [...submitKeys], [
    "operation_id",
    "idempotency_key",
    "source_event_id",
    "base_version",
    "occurred_at",
    "raw_text",
    "changes",
  ]);
  if (
    body.confirmed !== undefined && body.confirmed !== true ||
    requireConfirmation && body.confirmed !== true
  ) {
    throw new AppError(400, "CONFIRMATION_REQUIRED", "请先核对预览并明确确认变更。");
  }
  return { ...body, confirmed: true } as Submit;
}

function assertShareId(value: string) {
  if (!uuidPattern.test(value)) throw new AppError(404, "SHARE_NOT_FOUND", "共享授权不存在。");
}

function shareIdFromRequest(req: Request): string {
  const value = req.params.shareId;
  if (typeof value !== "string") throw new AppError(404, "SHARE_NOT_FOUND", "共享授权不存在。");
  assertShareId(value);
  return value;
}

function safeProject(project: Ledger["projects"][number]) {
  return {
    id: project.id,
    name: project.name,
    goal: project.goal,
    status: project.status,
    version: project.version,
    ...(project.start_date !== undefined ? { start_date: project.start_date } : {}),
    ...(project.target_end_date !== undefined ? { target_end_date: project.target_end_date } : {}),
    ...(project.completed_date !== undefined ? { completed_date: project.completed_date } : {}),
  };
}

function safeTask(task: Ledger["tasks"][number]) {
  return {
    id: task.id,
    project_id: task.project_id,
    ...(task.parent_id !== undefined ? { parent_id: task.parent_id } : {}),
    title: task.title,
    status: task.status,
    next_action: task.next_action,
    dependencies: [...task.dependencies],
    version: task.version,
    updated_at: task.updated_at,
    ...(task.created_at !== undefined ? { created_at: task.created_at } : {}),
    ...(task.completed_at !== undefined ? { completed_at: task.completed_at } : {}),
    ...(task.planned_date !== undefined ? { planned_date: task.planned_date } : {}),
    ...(task.due_at !== undefined ? { due_at: task.due_at } : {}),
    ...(task.waiting_for !== undefined ? { waiting_for: task.waiting_for } : {}),
    ...(task.expected_result !== undefined ? { expected_result: task.expected_result } : {}),
    ...(task.review_at !== undefined ? { review_at: task.review_at } : {}),
    verification_state: task.verification_state,
    ...(task.item_type !== undefined ? { item_type: task.item_type } : {}),
    ...(task.event_status !== undefined ? { event_status: task.event_status } : {}),
    ...(task.event_date !== undefined ? { event_date: task.event_date } : {}),
    ...(task.start_at !== undefined ? { start_at: task.start_at } : {}),
    ...(task.fact_date !== undefined ? { fact_date: task.fact_date } : {}),
    ...(task.fact_at !== undefined ? { fact_at: task.fact_at } : {}),
    ...(task.location !== undefined ? { location: task.location } : {}),
  };
}

function safeChanges(
  changes: unknown,
  ledger: Ledger,
): Array<Record<string, unknown>> {
  if (!Array.isArray(changes)) return [];
  const safe: Array<Record<string, unknown>> = [];
  for (const candidate of changes) {
    if (!candidate || typeof candidate !== "object") continue;
    const change = candidate as { type?: unknown; id?: unknown; values?: unknown };
    if (change.type === "project" && typeof change.id === "string") {
      const project = ledger.projects.find((item) => item.id === change.id);
      if (project) safe.push({ type: "project", id: project.id, values: safeProject(project) });
      continue;
    }
    if ((change.type === "create" || change.type === "update") && typeof change.id === "string") {
      const task = ledger.tasks.find((item) => item.id === change.id);
      if (task) safe.push({ type: change.type, id: task.id, values: safeTask(task) });
    }
  }
  return safe;
}

function requirePermissions(
  permissions: readonly LedgerPermission[],
  required: readonly LedgerPermission[],
) {
  requireSharePermissions({ permissions: [...permissions] }, required);
}

export function createLedgerSharingRouter(
  overrides: Partial<SharingRouterDependencies> = {},
): IRouter {
  const dependencies: SharingRouterDependencies = {
    getActorId: getUserId,
    ensureAccount,
    verifySameOrigin,
    verifyAccountScope,
    ...overrides,
  };
  const router: IRouter = Router();
  const actorMiddleware: RequestHandler = async (req, res, next) => {
    const actorId = dependencies.getActorId(req);
    if (!actorId) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "请先登录。" });
      return;
    }
    if (!dependencies.verifySameOrigin(req)) {
      res.status(403).json({ error: "ORIGIN_REJECTED", message: "请求来源无效。" });
      return;
    }
    if (!dependencies.verifyAccountScope(req, res, actorId)) return;
    res.locals.actorId = actorId;
    try {
      await dependencies.ensureAccount(actorId);
      next();
    } catch (error) {
      next(error);
    }
  };

  router.get(
    "/ledger-shares",
    actorMiddleware,
    asyncRoute(async (_req, res) => {
      const actorId = res.locals.actorId as string;
      res.setHeader("Cache-Control", "no-store");
      res.json({ shares: await ledgerSharingStore.listOwned(actorId) });
    }),
  );

  router.post(
    "/ledger-shares",
    actorMiddleware,
    asyncRoute(async (req, res) => {
      const body = objectBody(req, ["grantee_id", "permissions", "request_id"], ["grantee_id", "request_id"]);
      if (typeof body.grantee_id !== "string" || typeof body.request_id !== "string") {
        throw new AppError(400, "INVALID_REQUEST", "接收账号和 request_id 格式无效。");
      }
      const actorId = res.locals.actorId as string;
      const result = await ledgerSharingStore.create({
        ownerId: actorId,
        actorId,
        granteeId: body.grantee_id,
        permissions: body.permissions,
        requestId: body.request_id,
      });
      res.setHeader("Cache-Control", "no-store");
      res.status(result.duplicate ? 200 : 201).json(result);
    }),
  );

  router.post(
    "/ledger-shares/:shareId/revoke",
    actorMiddleware,
    asyncRoute(async (req, res) => {
      const shareId = shareIdFromRequest(req);
      const body = objectBody(req, ["request_id"], ["request_id"]);
      if (typeof body.request_id !== "string") {
        throw new AppError(400, "INVALID_REQUEST_ID", "request_id 必须为 UUID。");
      }
      const actorId = res.locals.actorId as string;
      const result = await ledgerSharingStore.revoke({
        ownerId: actorId,
        actorId,
        shareId,
        requestId: body.request_id,
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    }),
  );

  router.get(
    "/shared-ledgers",
    actorMiddleware,
    asyncRoute(async (_req, res) => {
      const actorId = res.locals.actorId as string;
      res.setHeader("Cache-Control", "no-store");
      res.json({ ledgers: await ledgerSharingStore.listIncoming(actorId) });
    }),
  );

  router.get(
    "/shared-ledgers/:shareId/state",
    actorMiddleware,
    asyncRoute(async (req, res) => {
      const shareId = shareIdFromRequest(req);
      const actorId = res.locals.actorId as string;
      const state = await ledgerSharingStore.withActiveLedger(
        actorId,
        shareId,
        ["projects:read", "tasks:read"],
        (share, ledger) => ({
          share_id: share.id,
          owner_label: share.ownerLabel,
          permissions: share.permissions,
          revision: ledger.revision,
          data: {
            projects: ledger.data.projects.map(safeProject),
            tasks: ledger.data.tasks.map(safeTask),
          },
        }),
      );
      res.setHeader("Cache-Control", "no-store");
      res.json(state);
    }),
  );

  router.post(
    "/shared-ledgers/:shareId/preview",
    actorMiddleware,
    asyncRoute(async (req, res) => {
      const shareId = shareIdFromRequest(req);
      const request = parseSubmit(req, false);
      const required = requiredPermissionsForSharedChanges(request.changes);
      const actorId = res.locals.actorId as string;
      const preview = await ledgerSharingStore.withActiveLedger(
        actorId,
        shareId,
        required,
        (_share, ledger) => {
          if (request.base_version !== ledger.revision) {
            throw new AppError(409, "REVISION_CONFLICT", "账本已有更新，请重新读取后预览。", {
              current_revision: ledger.revision,
            });
          }
          const applied = applyChanges(
            ledger.data,
            request.changes,
            new Date().toISOString(),
            request.occurred_at,
          );
          return {
            base_version: ledger.revision,
            changes: safeChanges(applied.effective, applied.data),
            summary: `将变更 ${applied.effective.length} 项；当前账本版本为 ${ledger.revision}。`,
          };
        },
      );
      res.setHeader("Cache-Control", "no-store");
      res.json(preview);
    }),
  );

  router.post(
    "/shared-ledgers/:shareId/operations",
    actorMiddleware,
    asyncRoute(async (req, res) => {
      const shareId = shareIdFromRequest(req);
      const request = parseSubmit(req, true);
      const required = requiredPermissionsForSharedChanges(request.changes);
      const actorId = res.locals.actorId as string;
      const share = await getActiveLedgerShare(actorId, shareId);
      requirePermissions(share.permissions, required);
      const receipt = await commitOperation(share.ownerId, request, undefined, {
        actorId,
        shareId: share.id,
        requiredPermissions: required,
      });
      const ledger = await readLedger(share.ownerId);
      if (!ledger) throw new AppError(404, "LEDGER_NOT_INITIALIZED", "共享账本尚未初始化。");
      const result: Record<string, unknown> = {
        state: receipt.state,
        operation_id: receipt.operation_id,
        result_version: receipt.result_version,
        duplicate: receipt.duplicate === true,
        changes: safeChanges(receipt.changes, ledger.data),
      };
      res.setHeader("Cache-Control", "no-store");
      res.status(receipt.duplicate === true ? 200 : 201).json(result);
    }),
  );

  return router;
}

export default createLedgerSharingRouter();
