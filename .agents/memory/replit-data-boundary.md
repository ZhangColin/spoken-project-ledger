---
name: Replit data boundary
description: The authentication and data-isolation decision for the Replit project.
---

This Replit version uses Replit-managed Clerk for authentication and its own Replit database and object storage. Never connect to or modify the original ChatGPT Sites production D1. The user authorized importing a private account export into this Replit app; preserve the full unredacted copy first, then make a separate redacted version later.

**Why:** The user selected Clerk login with independent data, then clarified that a full private account export should be migrated before creating a redacted copy.

**How to apply:** Accept only the user's authenticated, private exported snapshot in Replit; keep account records and attachments owner-isolated in Replit services. Do not request credentials, change authentication configuration, or touch the original Sites app or D1.

Content-addressed image and recognition IDs can repeat across Replit accounts, so their database keys and all reads/writes must be scoped by owner as well as ID.

**Why:** A synthetic multi-account import exposed a global image primary-key collision for the same image hash.

**How to apply:** Preserve composite owner-and-ID keys; never restore global uniqueness or perform unscoped image/recognition lookups.

Generic Library attachments must remain separate private objects, with a database mapping from the original Library reference and version to an owner-scoped private file. Keep the original ledger and receipt text intact rather than rewriting history to point at replacement IDs.

**Why:** Historical receipts may refer to multiple versions of the same source document, and the user requires exact history preservation while the files move into a different private store.

**How to apply:** Resolve downloads by `(owner, library_ref, version_id)`, verify bytes against the manifest, and serve active formats such as HTML only as non-executable downloads.
