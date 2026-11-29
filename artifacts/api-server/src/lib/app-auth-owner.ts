import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";

export class OwnerMappingError extends Error {
  constructor() {
    super("Single-owner account mapping is unavailable.");
    this.name = "OwnerMappingError";
  }
}

export function selectExistingOwnerId(
  accounts: Array<{ id: string; status: string }>,
  configuredOwnerId?: string,
): string | null {
  if (configuredOwnerId) {
    const configured = accounts.find((account) => account.id === configuredOwnerId);
    if (!configured) throw new OwnerMappingError();
    if (configured.status !== "active") throw new OwnerMappingError();
    return configured.id;
  }

  if (accounts.length > 1) {
    throw new OwnerMappingError();
  }

  if (accounts.length === 1) {
    if (accounts[0]?.status !== "active") {
      throw new OwnerMappingError();
    }
    return accounts[0]?.id ?? null;
  }

  return null;
}

export async function resolveSingleOwnerId(
  database: typeof pool = pool,
  configuredOwnerId = process.env.APP_LOGIN_OWNER_ID?.trim() || undefined,
): Promise<string> {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('spoken-ledger-single-owner', 0))",
    );

    const mapped = await client.query<{ owner_id: string }>(
      `SELECT owner_id
       FROM app_auth_identity
       WHERE identity_key = 'single-owner'
       FOR UPDATE`,
    );
    if (mapped.rows[0]) {
      const ownerId = String(mapped.rows[0].owner_id);
      if (configuredOwnerId && configuredOwnerId !== ownerId) {
        throw new OwnerMappingError();
      }
      const account = await client.query<{ status: string }>(
        "SELECT status FROM accounts WHERE id = $1",
        [ownerId],
      );
      if (account.rows[0]?.status !== "active") {
        throw new OwnerMappingError();
      }
      await client.query("COMMIT");
      return ownerId;
    }

    const existing = configuredOwnerId
      ? await client.query<{ id: string; status: string }>(
          "SELECT id, status FROM accounts WHERE id = $1",
          [configuredOwnerId],
        )
      : await client.query<{ id: string; status: string }>(
          "SELECT id, status FROM accounts ORDER BY created_at, id LIMIT 2",
        );
    let ownerId = selectExistingOwnerId(existing.rows, configuredOwnerId);
    if (!ownerId) {
      ownerId = `solo_${randomUUID()}`;
      await client.query(
        "INSERT INTO accounts (id, display_name, status) VALUES ($1, '本人', 'active')",
        [ownerId],
      );
    }
    await client.query(
      "INSERT INTO app_auth_identity (identity_key, owner_id) VALUES ('single-owner', $1)",
      [ownerId],
    );
    await client.query("COMMIT");
    return ownerId;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original failure while attempting rollback.
    }
    throw error;
  } finally {
    client.release();
  }
}
