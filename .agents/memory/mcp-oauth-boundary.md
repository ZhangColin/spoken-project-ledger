---
name: Clerk ledger sharing boundary
description: Keep authenticated operators distinct from ledger owners and require explicit revocable sharing.
---

Keep Clerk as the app's user-identity provider. For delegated ledger access, preserve the verified Clerk user as the real operator and resolve the ledger owner only through an explicit, active, revocable sharing grant. Never globally replace the operator identity with the ledger owner or accept owner identity from caller input. The MCP OAuth path is paused and must remain unavailable unless the user explicitly resumes that work.

**Why:** The user paused the OAuth connection and requested a separate assistant account that can access the same ledger through existing Clerk login, with least privilege and immediate revocation.

**How to apply:** Check the active grant and requested permission on every shared request, record the real operator in audit history, and ensure revocation blocks existing sessions immediately. Keep sensitive permissions unavailable without separate approval; do not apply migrations to existing databases or create real grants unless explicitly authorized.
