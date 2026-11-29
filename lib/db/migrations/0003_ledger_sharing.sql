-- Clerk-account sharing is additive and remains unused until an owner creates a grant.
CREATE TABLE ledger_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  grantee_id text NOT NULL CHECK (length(grantee_id) BETWEEN 8 AND 133),
  permissions text[] NOT NULL
    CHECK (cardinality(permissions) > 0)
    CHECK (permissions <@ ARRAY[
      'projects:read',
      'projects:write',
      'tasks:read',
      'tasks:write'
    ]::text[]),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by text,
  CHECK (grantee_id <> owner_id)
);
CREATE UNIQUE INDEX ledger_shares_active_owner_grantee
  ON ledger_shares (owner_id, grantee_id) WHERE revoked_at IS NULL;
CREATE INDEX ledger_shares_grantee_active
  ON ledger_shares (grantee_id, revoked_at);

CREATE TABLE ledger_share_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ledger_owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  share_id uuid REFERENCES ledger_shares(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN ('grant', 'revoke')),
  request_id text NOT NULL,
  payload_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ledger_owner_id, request_id)
);
CREATE INDEX ledger_share_audit_owner_created
  ON ledger_share_audit (ledger_owner_id, created_at DESC);
