-- Additive, disabled-by-default MCP authorization storage.
-- This migration is intentionally not applied automatically.
CREATE TABLE mcp_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  resource text NOT NULL,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX mcp_authorizations_owner_client
  ON mcp_authorizations (owner_id, client_id);

CREATE TABLE mcp_authorization_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  redirect_uri text NOT NULL,
  response_state text NOT NULL,
  resource text NOT NULL,
  scopes text[] NOT NULL,
  code_challenge text NOT NULL,
  csrf_hash text NOT NULL UNIQUE,
  code_hash text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX mcp_authorization_codes_owner_expiry
  ON mcp_authorization_codes (owner_id, expires_at);

CREATE TABLE mcp_access_tokens (
  token_hash text PRIMARY KEY,
  authorization_id uuid NOT NULL
    REFERENCES mcp_authorizations(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  resource text NOT NULL,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX mcp_access_tokens_owner_client
  ON mcp_access_tokens (owner_id, client_id);
CREATE INDEX mcp_access_tokens_authorization
  ON mcp_access_tokens (authorization_id);

CREATE TABLE mcp_refresh_tokens (
  token_hash text PRIMARY KEY,
  authorization_id uuid NOT NULL
    REFERENCES mcp_authorizations(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX mcp_refresh_tokens_owner_client
  ON mcp_refresh_tokens (owner_id, client_id);
CREATE INDEX mcp_refresh_tokens_authorization
  ON mcp_refresh_tokens (authorization_id);

CREATE TABLE mcp_tool_requests (
  owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  request_id text NOT NULL,
  payload_hash text NOT NULL,
  result jsonb NOT NULL,
  ledger_revision integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, client_id, request_id)
);
CREATE INDEX mcp_tool_requests_created ON mcp_tool_requests (created_at);
