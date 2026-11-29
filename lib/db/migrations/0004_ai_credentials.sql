-- Each Clerk account may store its own encrypted BYOK key; plaintext is never persisted.
CREATE TABLE ai_credentials (
  owner_id text PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'openai' CHECK (provider = 'openai'),
  encrypted_key text NOT NULL,
  nonce text NOT NULL,
  auth_tag text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
