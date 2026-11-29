-- Short-lived, one-use OAuth request continuation for Clerk sign-in.
-- This stores no account grant and is not applied automatically.
CREATE TABLE mcp_oauth_login_intents (
  ticket_hash text PRIMARY KEY,
  client_id text NOT NULL,
  redirect_uri text NOT NULL,
  response_state text NOT NULL,
  resource text NOT NULL,
  scopes text[] NOT NULL,
  code_challenge text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX mcp_oauth_login_intents_expiry
  ON mcp_oauth_login_intents (expires_at);
