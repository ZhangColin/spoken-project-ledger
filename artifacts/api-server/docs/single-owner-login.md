# Single-owner login setup

The application uses one private username/password pair. There is no registration, email flow, password reset, SSO, or second role/account system. If the required credentials are absent or malformed, login fails closed and the signed-out page remains visible.

## Replit Secrets

Set these Secrets in the Replit environment that runs the app:

- `APP_LOGIN_USERNAME`
- `APP_LOGIN_PASSWORD` (optional direct-password mode)
- `APP_LOGIN_PASSWORD_HASH` (fallback mode when the direct password is absent or empty)
- `APP_LOGIN_OWNER_ID` only if that database contains multiple account rows and the owner cannot be selected unambiguously.

When `APP_LOGIN_PASSWORD` is non-empty, the app compares it directly with the submitted password using a constant-time comparison. It does not read, parse, or require `APP_LOGIN_PASSWORD_HASH` in this mode, even if that hash is malformed. If `APP_LOGIN_PASSWORD` is absent or empty, the existing scrypt hash flow remains in use and requires a valid `APP_LOGIN_PASSWORD_HASH`. Do not trim the password; leading, trailing, and Unicode characters are significant. A direct password must be no more than 1024 characters.

Only set a direct password in the Replit Secrets UI. Do not put plaintext passwords in project files, chat, shell arguments, or environment logs. If using the hash fallback instead, from the workspace Shell run:

```sh
pnpm --filter @workspace/api-server exec tsx scripts/create-login-password-hash.mjs
```

The terminal prompts hide both inputs. Enter the existing password exactly as used; leading and trailing spaces are significant and are not trimmed. The helper generates a hash with the application's actual hash function, verifies it with the application's actual verifier, then prints the hash body once on its own line. Copy only that single line, not the label or surrounding terminal lines.

Next, paste the exact text you intend to save into the hidden verification prompt and press **Ctrl+D** to finish. Enter/newline characters in the pasted text are retained and cause format validation to fail; they do not submit the check. Bracketed-paste framing added by the terminal is handled separately from the pasted content. The helper reports only `generated_self_check`, `format_valid`, and `password_match` booleans. Update the production `APP_LOGIN_PASSWORD_HASH` Secret only if all three are `true`; the helper does not access or update Secrets, write files, read/write the clipboard, or publish. Clear terminal scrollback after you have completed the private workflow. Use a password with at least 12 characters. Never commit a hash.

If an existing database has exactly one active account, the first successful login binds to that account ID without changing its ledger rows. If there are multiple accounts, login fails closed until `APP_LOGIN_OWNER_ID` names the intended existing active account. A saved mapping cannot later be changed by supplying a different ID. Do not set an owner ID by guessing.

The auth tables are additive. Existing account, ledger, history, file, import, and sharing rows are not rewritten. The development migration does not run a login or create the owner mapping; the mapping is written only after a valid login.

## Voice BYOK

The OpenAI key is entered in the voice panel and remains only in that browser tab's `sessionStorage`. It is sent in the `X-OpenAI-API-Key` header for the voice request only. It is not placed in Replit Secrets, the database, the URL, the ledger, or server logs. Closing the tab or selecting Clear removes it. The backend has no OpenAI environment-key fallback.

## Legacy data

The old encrypted `ai_credentials` table and old MCP authorization tables are retained in the database schema to avoid deleting existing rows. Their credential-reading code and public routes are removed; the new application does not use those records. Existing Clerk Secrets are not deleted by this source change, because the already-published app is intentionally left untouched.
