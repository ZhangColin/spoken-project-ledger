-- Generic, account-scoped voice BYOK. Independent of the legacy OpenAI-only table.
-- NOTE ON SECRETS: the `*_nonce` / `*_auth_tag` columns are historical names. This
-- build stores the account's provider key as-is in `encrypted_*` and leaves those
-- two columns empty (see voice-provider-settings-service.ts); protection comes from
-- database access control, not from application-side encryption. Do not read the
-- column names as a security promise.
CREATE TABLE voice_provider_settings (
  owner_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  transcription_mode TEXT NOT NULL
    CHECK (transcription_mode IN ('compatible', 'deepseek-asr')),
  transcription_base_url TEXT NOT NULL DEFAULT '',
  transcription_model TEXT NOT NULL DEFAULT '',
  separate_transcription BOOLEAN NOT NULL DEFAULT FALSE,
  share_transcription_key BOOLEAN NOT NULL DEFAULT TRUE,
  encrypted_api_key TEXT NOT NULL,
  api_key_nonce TEXT NOT NULL,
  api_key_auth_tag TEXT NOT NULL,
  encrypted_transcription_key TEXT,
  transcription_key_nonce TEXT,
  transcription_key_auth_tag TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT voice_provider_settings_transcription_key_parts_check CHECK (
    (share_transcription_key AND encrypted_transcription_key IS NULL AND transcription_key_nonce IS NULL AND transcription_key_auth_tag IS NULL)
    OR
    (NOT share_transcription_key AND encrypted_transcription_key IS NOT NULL AND transcription_key_nonce IS NOT NULL AND transcription_key_auth_tag IS NOT NULL)
  )
);
