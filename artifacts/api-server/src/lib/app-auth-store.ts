import { pool } from "@workspace/db";

export type AuthSessionRecord = {
  ownerId: string;
  expiresAt: Date;
};

export type AuthStore = {
  resolveOwnerId(): Promise<string>;
  createSession(input: {
    tokenHash: string;
    ownerId: string;
    authVersion: string;
    expiresAt: Date;
  }): Promise<void>;
  findSession(tokenHash: string, authVersion: string): Promise<AuthSessionRecord | null>;
  revokeSession(tokenHash: string): Promise<void>;
};

export function createDatabaseAuthStore(
  resolveOwnerId: () => Promise<string>,
  database: typeof pool = pool,
): AuthStore {
  return {
    resolveOwnerId,
    async createSession({ tokenHash, ownerId, authVersion, expiresAt }) {
      const client = await database.connect();
      try {
        await client.query(
          `INSERT INTO app_auth_sessions
             (token_hash, owner_id, auth_version, expires_at)
           VALUES ($1, $2, $3, $4)`,
          [tokenHash, ownerId, authVersion, expiresAt],
        );
      } finally {
        client.release();
      }
    },
    async findSession(tokenHash, authVersion) {
      const result = await database.query<{ owner_id: string; expires_at: Date }>(
        `SELECT s.owner_id, s.expires_at
         FROM app_auth_sessions s
         JOIN app_auth_identity i
           ON i.identity_key = 'single-owner' AND i.owner_id = s.owner_id
         JOIN accounts a ON a.id = s.owner_id AND a.status = 'active'
         WHERE s.token_hash = $1
           AND s.auth_version = $2
           AND s.revoked_at IS NULL
           AND s.expires_at > NOW()
         LIMIT 1`,
        [tokenHash, authVersion],
      );
      const row = result.rows[0];
      return row
        ? { ownerId: String(row.owner_id), expiresAt: new Date(row.expires_at) }
        : null;
    },
    async revokeSession(tokenHash) {
      await database.query(
        `UPDATE app_auth_sessions
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE token_hash = $1`,
        [tokenHash],
      );
    },
  };
}
