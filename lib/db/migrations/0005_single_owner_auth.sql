-- Additive single-owner login/session storage. Existing account and ledger rows
-- are deliberately left unchanged.
CREATE TABLE IF NOT EXISTS app_auth_identity (
  identity_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL UNIQUE REFERENCES accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT app_auth_identity_single_owner_check
    CHECK (identity_key = 'single-owner')
);

CREATE TABLE IF NOT EXISTS app_auth_sessions (
  token_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  auth_version TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS app_auth_sessions_owner_idx
  ON app_auth_sessions(owner_id);
