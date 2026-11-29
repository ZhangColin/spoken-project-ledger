# Account-bound voice provider settings

Voice-provider settings are stored per authenticated account in the existing
`voice_provider_settings` table. The existing key columns are reused directly;
the API key values are stored as entered, without AES encryption or a separate
environment key. The metadata endpoint returns provider settings and whether a
key is present, never the full key.

This is plaintext credential storage at rest. Access is scoped to the
authenticated account and the server uses the stored key only for that
account's requested voice-provider calls. Do not copy these values into logs,
URLs, task data, or responses.

Rows written by the earlier encrypted implementation have non-empty nonce and
authentication-tag columns. This version does not decrypt those rows or treat
their ciphertext as a usable provider key. The account owner must enter and
save the key again once; the same save replaces the old row values and clears
the old markers. No table or ledger migration is needed.
