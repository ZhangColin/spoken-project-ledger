CREATE TABLE accounts (
  id text PRIMARY KEY,
  display_name text NOT NULL DEFAULT '本人',
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledgers (
  owner_id text PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 0,
  data jsonb NOT NULL,
  data_raw text,
  last_operation text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  operation_id text NOT NULL,
  idempotency_key text NOT NULL,
  source_event_id text NOT NULL,
  payload_hash text NOT NULL,
  receipt jsonb NOT NULL,
  receipt_raw text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX operations_owner_operation ON operations (owner_id, operation_id);
CREATE UNIQUE INDEX operations_owner_idempotency ON operations (owner_id, idempotency_key);
CREATE UNIQUE INDEX operations_owner_source ON operations (owner_id, source_event_id);
CREATE INDEX operations_owner_created ON operations (owner_id, created_at DESC);
