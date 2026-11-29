import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { AppError } from "./ledger-domain/model";
import {
  normalizeGrantPermissions,
  type LedgerPermission,
} from "./ledger-sharing-permissions";
import type { LedgerRow } from "./ledger-store";
import type { Ledger } from "./ledger-domain/model";

type ShareRow = {
  id: string;
  owner_id: string;
  grantee_id: string;
  permissions: string[];
  created_at: Date | string;
  revoked_at: Date | string | null;
};

type AuditRow = {
  action: string;
  payload_hash: string;
  share_id: string | null;
};

export type LedgerShareView = {
  id: string;
  grantee_id: string;
  permissions: LedgerPermission[];
  created_at: string;
  revoked_at: string | null;
  status: "active" | "revoked";
};

export type ActiveLedgerShare = {
  id: string;
  ownerId: string;
  ownerLabel: string;
  permissions: LedgerPermission[];
};

export type IncomingLedgerShare = {
  share_id: string;
  owner_label: string;
  permissions: LedgerPermission[];
  created_at: string;
};

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function shareView(row: ShareRow): LedgerShareView {
  return {
    id: row.id,
    grantee_id: row.grantee_id,
    permissions: [...row.permissions] as LedgerPermission[],
    created_at: iso(row.created_at)!,
    revoked_at: iso(row.revoked_at),
    status: row.revoked_at ? "revoked" : "active",
  };
}

function hashPayload(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function validateOwner(ownerId: string) {
  if (typeof ownerId !== "string" || !ownerId) {
    throw new AppError(401, "AUTHENTICATION_REQUIRED", "请先登录。");
  }
}

function validateRequestId(requestId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw new AppError(400, "INVALID_REQUEST_ID", "request_id 必须为 UUID。");
  }
}

function validateGranteeId(granteeId: string, ownerId: string) {
  if (!/^user_[A-Za-z0-9_-]{3,128}$/.test(granteeId) || granteeId === ownerId) {
    throw new AppError(400, "INVALID_GRANTEE", "接收方必须是另一位已登录应用账号。");
  }
}

function activeView(row: ShareRow): LedgerShareView {
  return shareView(row);
}

export async function createLedgerShare(input: {
  ownerId: string;
  actorId: string;
  granteeId: string;
  permissions?: unknown;
  requestId: string;
}) {
  validateOwner(input.ownerId);
  validateGranteeId(input.granteeId, input.ownerId);
  validateRequestId(input.requestId);
  if (input.actorId !== input.ownerId) {
    throw new AppError(403, "OWNER_ACTION_REQUIRED", "只有账本所有者可以授权。");
  }

  const permissions = normalizeGrantPermissions(input.permissions);
  const payloadHash = hashPayload({
    action: "grant",
    grantee_id: input.granteeId,
    permissions,
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [JSON.stringify([input.ownerId, input.requestId])],
    );
    const prior = await client.query<AuditRow>(
      `SELECT action, payload_hash, share_id
       FROM ledger_share_audit
       WHERE ledger_owner_id = $1 AND request_id = $2
       FOR UPDATE`,
      [input.ownerId, input.requestId],
    );
    if (prior.rows[0]) {
      const row = prior.rows[0];
      if (row.action !== "grant" || row.payload_hash !== payloadHash || !row.share_id) {
        throw new AppError(409, "IDEMPOTENCY_CONFLICT", "相同 request_id 已用于不同请求。");
      }
      const existing = await client.query<ShareRow>(
        `SELECT id, owner_id, grantee_id, permissions, created_at, revoked_at
         FROM ledger_shares WHERE id = $1 AND owner_id = $2`,
        [row.share_id, input.ownerId],
      );
      if (!existing.rows[0]) {
        throw new AppError(409, "SHARE_NO_LONGER_AVAILABLE", "该授权记录已不再可用。");
      }
      await client.query("COMMIT");
      return { share: activeView(existing.rows[0]), duplicate: true };
    }

    const active = await client.query(
      `SELECT 1 FROM ledger_shares
       WHERE owner_id = $1 AND grantee_id = $2 AND revoked_at IS NULL`,
      [input.ownerId, input.granteeId],
    );
    if (active.rowCount) {
      throw new AppError(409, "SHARE_ALREADY_ACTIVE", "该账号已有有效共享授权。");
    }

    const inserted = await client.query<ShareRow>(
      `INSERT INTO ledger_shares (owner_id, grantee_id, permissions)
       VALUES ($1, $2, $3)
       RETURNING id, owner_id, grantee_id, permissions, created_at, revoked_at`,
      [input.ownerId, input.granteeId, permissions],
    );
    const share = inserted.rows[0];
    await client.query(
      `INSERT INTO ledger_share_audit
         (ledger_owner_id, actor_id, share_id, action, request_id, payload_hash)
       VALUES ($1, $2, $3, 'grant', $4, $5)`,
      [input.ownerId, input.actorId, share.id, input.requestId, payloadHash],
    );
    await client.query("COMMIT");
    return { share: shareView(share), duplicate: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (error instanceof AppError) throw error;
    if (error && typeof error === "object" && "code" in error && error.code === "23505") {
      throw new AppError(409, "SHARE_ALREADY_ACTIVE", "该账号已有有效共享授权。");
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function revokeLedgerShare(input: {
  ownerId: string;
  actorId: string;
  shareId: string;
  requestId: string;
}) {
  validateOwner(input.ownerId);
  validateRequestId(input.requestId);
  if (input.actorId !== input.ownerId) {
    throw new AppError(403, "OWNER_ACTION_REQUIRED", "只有账本所有者可以撤销授权。");
  }

  const payloadHash = hashPayload({ action: "revoke", share_id: input.shareId });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [JSON.stringify([input.ownerId, input.requestId])],
    );
    const prior = await client.query<AuditRow>(
      `SELECT action, payload_hash, share_id
       FROM ledger_share_audit
       WHERE ledger_owner_id = $1 AND request_id = $2
       FOR UPDATE`,
      [input.ownerId, input.requestId],
    );
    if (prior.rows[0]) {
      const row = prior.rows[0];
      if (row.action !== "revoke" || row.payload_hash !== payloadHash || !row.share_id) {
        throw new AppError(409, "IDEMPOTENCY_CONFLICT", "相同 request_id 已用于不同请求。");
      }
      const existing = await client.query<ShareRow>(
        `SELECT id, owner_id, grantee_id, permissions, created_at, revoked_at
         FROM ledger_shares WHERE id = $1 AND owner_id = $2`,
        [row.share_id, input.ownerId],
      );
      if (!existing.rows[0]) {
        throw new AppError(404, "SHARE_NOT_FOUND", "共享授权不存在。");
      }
      await client.query("COMMIT");
      return { share: shareView(existing.rows[0]), duplicate: true };
    }

    const locked = await client.query<ShareRow>(
      `SELECT id, owner_id, grantee_id, permissions, created_at, revoked_at
       FROM ledger_shares WHERE id = $1 AND owner_id = $2
       FOR UPDATE`,
      [input.shareId, input.ownerId],
    );
    const share = locked.rows[0];
    if (!share) throw new AppError(404, "SHARE_NOT_FOUND", "共享授权不存在。");
    let revoked = share;
    let duplicate = false;
    if (!share.revoked_at) {
      const updated = await client.query<ShareRow>(
        `UPDATE ledger_shares
         SET revoked_at = now(), revoked_by = $3
         WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL
         RETURNING id, owner_id, grantee_id, permissions, created_at, revoked_at`,
        [input.shareId, input.ownerId, input.actorId],
      );
      revoked = updated.rows[0];
    } else {
      duplicate = true;
    }
    await client.query(
      `INSERT INTO ledger_share_audit
         (ledger_owner_id, actor_id, share_id, action, request_id, payload_hash)
       VALUES ($1, $2, $3, 'revoke', $4, $5)`,
      [input.ownerId, input.actorId, input.shareId, input.requestId, payloadHash],
    );
    await client.query("COMMIT");
    return { share: shareView(revoked), duplicate };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (error instanceof AppError) throw error;
    throw error;
  } finally {
    client.release();
  }
}

export async function listOwnedLedgerShares(ownerId: string) {
  validateOwner(ownerId);
  const result = await pool.query<ShareRow>(
    `SELECT id, owner_id, grantee_id, permissions, created_at, revoked_at
     FROM ledger_shares WHERE owner_id = $1
     ORDER BY created_at DESC, id DESC`,
    [ownerId],
  );
  return result.rows.map(shareView);
}

export async function listIncomingLedgerShares(actorId: string): Promise<IncomingLedgerShare[]> {
  validateOwner(actorId);
  const result = await pool.query<{
    share_id: string;
    owner_label: string;
    permissions: string[];
    created_at: Date | string;
  }>(
    `SELECT s.id AS share_id, a.display_name AS owner_label, s.permissions, s.created_at
     FROM ledger_shares s
     JOIN accounts a ON a.id = s.owner_id
     WHERE s.grantee_id = $1 AND s.revoked_at IS NULL
     ORDER BY s.created_at DESC, s.id DESC`,
    [actorId],
  );
  return result.rows.map((row) => ({
    share_id: row.share_id,
    owner_label: row.owner_label,
    permissions: [...row.permissions] as LedgerPermission[],
    created_at: iso(row.created_at)!,
  }));
}

export async function getActiveLedgerShare(actorId: string, shareId: string): Promise<ActiveLedgerShare> {
  validateOwner(actorId);
  const result = await pool.query<ShareRow & { owner_label: string }>(
    `SELECT s.id, s.owner_id, s.grantee_id, s.permissions, s.created_at, s.revoked_at,
            a.display_name AS owner_label
     FROM ledger_shares s
     JOIN accounts a ON a.id = s.owner_id
     WHERE s.id = $1 AND s.grantee_id = $2 AND s.revoked_at IS NULL`,
    [shareId, actorId],
  );
  const row = result.rows[0];
  if (!row) throw new AppError(404, "SHARE_NOT_FOUND", "共享授权不存在或已撤销。");
  return {
    id: row.id,
    ownerId: row.owner_id,
    ownerLabel: row.owner_label,
    permissions: [...row.permissions] as LedgerPermission[],
  };
}

export function requireSharePermissions(
  share: Pick<ActiveLedgerShare, "permissions">,
  required: readonly LedgerPermission[],
) {
  if (required.some((permission) => !share.permissions.includes(permission))) {
    throw new AppError(403, "SHARE_PERMISSION_DENIED", "当前共享授权不包含此操作所需权限。");
  }
}

export async function withActiveSharedLedger<T>(
  actorId: string,
  shareId: string,
  required: readonly LedgerPermission[],
  read: (share: ActiveLedgerShare, ledger: LedgerRow) => T,
): Promise<T> {
  validateOwner(actorId);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const accessResult = await client.query<ShareRow & { owner_label: string }>(
      `SELECT s.id, s.owner_id, s.grantee_id, s.permissions, s.created_at, s.revoked_at,
              a.display_name AS owner_label
       FROM ledger_shares s
       JOIN accounts a ON a.id = s.owner_id
       WHERE s.id = $1 AND s.grantee_id = $2 AND s.revoked_at IS NULL
       FOR SHARE OF s`,
      [shareId, actorId],
    );
    const access = accessResult.rows[0];
    if (!access) throw new AppError(404, "SHARE_NOT_FOUND", "共享授权不存在或已撤销。");
    const share: ActiveLedgerShare = {
      id: access.id,
      ownerId: access.owner_id,
      ownerLabel: access.owner_label,
      permissions: [...access.permissions] as LedgerPermission[],
    };
    requireSharePermissions(share, required);
    const ledgerResult = await client.query<LedgerRow>(
      `SELECT owner_id, revision, data, last_operation
       FROM ledgers WHERE owner_id = $1`,
      [share.ownerId],
    );
    const ledger = ledgerResult.rows[0];
    if (!ledger) throw new AppError(404, "LEDGER_NOT_INITIALIZED", "共享账本尚未初始化。");
    const value = read(share, ledger);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const ledgerSharingStore = {
  create: createLedgerShare,
  revoke: revokeLedgerShare,
  listOwned: listOwnedLedgerShares,
  listIncoming: listIncomingLedgerShares,
  getActive: getActiveLedgerShare,
  requirePermissions: requireSharePermissions,
  withActiveLedger: withActiveSharedLedger,
};
