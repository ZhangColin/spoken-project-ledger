import { createPasswordHash, createAuthService } from "../src/lib/app-auth-service.ts";

export function createMemoryAuthService({
  username = "synthetic-owner",
  password = "synthetic-only-password-42",
  ownerId = "synthetic-owner-id",
  now = () => Date.now(),
  token = Buffer.alloc(32, 19).toString("base64url"),
  env = {},
} = {}) {
  const sessions = new Map();
  const store = {
    async resolveOwnerId() {
      return ownerId;
    },
    async createSession(input) {
      sessions.set(input.tokenHash, { ...input, revoked: false });
    },
    async findSession(tokenHash, authVersion) {
      const session = sessions.get(tokenHash);
      if (
        !session ||
        session.revoked ||
        session.authVersion !== authVersion ||
        session.expiresAt.getTime() <= now()
      ) return null;
      return { ownerId: session.ownerId, expiresAt: session.expiresAt };
    },
    async revokeSession(tokenHash) {
      const session = sessions.get(tokenHash);
      if (session) session.revoked = true;
    },
  };
  const config = {
    APP_LOGIN_USERNAME: username,
    APP_LOGIN_PASSWORD_HASH: createPasswordHash(password, Buffer.alloc(16, 7)),
    ...env,
  };
  return {
    service: createAuthService({
      store,
      env: config,
      now,
      generateToken: () => token,
    }),
    store,
    sessions,
    username,
    password,
    ownerId,
    env: config,
  };
}
