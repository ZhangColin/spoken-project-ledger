import {
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { AuthStore } from "./app-auth-store";

const PASSWORD_HASH_PREFIX = "scrypt";
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 64;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PASSWORD_CHARACTERS = 1024;
const MAX_PASSWORD_UTF8_BYTES = 4096;
const DIRECT_PASSWORD_SESSION_VERSION = "direct-password-v1";
const DIRECT_SESSION_NONCE_BYTES = 16;
const DIRECT_SESSION_TAG_BYTES = 16;
const DIRECT_SESSION_TOKEN_BYTES = DIRECT_SESSION_NONCE_BYTES + DIRECT_SESSION_TAG_BYTES;

export class AuthConfigurationError extends Error {
  constructor(message = "Single-owner login is not configured.") {
    super(message);
    this.name = "AuthConfigurationError";
  }
}

export type AuthConfig =
  | { username: string; credentialType: "direct"; password: string }
  | { username: string; credentialType: "hash"; passwordHash: string };

export type AuthPrincipal = {
  ownerId: string;
  expiresAt: Date;
};

export type AuthService = {
  login(username: string, password: string): Promise<{ token: string; expiresAt: Date } | null>;
  getSession(token: string): Promise<AuthPrincipal | null>;
  logout(token: string): Promise<void>;
};

function parsePasswordHash(encoded: string): {
  salt: Buffer;
  digest: Buffer;
} {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== PASSWORD_HASH_PREFIX) {
    throw new AuthConfigurationError("The configured password hash is invalid.");
  }
  const [, n, r, p, saltText, digestText] = parts;
  if (
    n !== String(SCRYPT_N) ||
    r !== String(SCRYPT_R) ||
    p !== String(SCRYPT_P)
  ) {
    throw new AuthConfigurationError("The configured password hash is invalid.");
  }
  if (!/^[a-f0-9]{32}$/.test(saltText)) {
    throw new AuthConfigurationError("The configured password hash is invalid.");
  }
  if (!/^[a-f0-9]{128}$/.test(digestText)) {
    throw new AuthConfigurationError("The configured password hash is invalid.");
  }
  return { salt: Buffer.from(saltText, "hex"), digest: Buffer.from(digestText, "hex") };
}

function derivePasswordDigest(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, SCRYPT_KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
}

export function createPasswordHash(
  password: string,
  salt: Buffer = randomBytes(16),
): string {
  if (password.length < 12 || password.length > 1024) {
    throw new Error("Password must be between 12 and 1024 characters.");
  }
  const digest = scryptSync(password, salt, SCRYPT_KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return `${PASSWORD_HASH_PREFIX}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${digest.toString("hex")}`;
}

export function verifyPassword(password: string, encoded: string): boolean {
  const { salt, digest } = parsePasswordHash(encoded);
  const candidate = derivePasswordDigest(password, salt);
  return timingSafeEqual(candidate, digest);
}

function timingSafeTextEqual(candidate: string, expected: string): boolean {
  const candidateWithinLimit =
    candidate.length <= MAX_PASSWORD_CHARACTERS &&
    Buffer.byteLength(candidate, "utf8") <= MAX_PASSWORD_UTF8_BYTES;
  const candidateBytes = candidateWithinLimit
    ? Buffer.from(candidate, "utf8")
    : Buffer.alloc(0);
  const expectedBytes = Buffer.from(expected, "utf8");
  const candidateBuffer = Buffer.alloc(MAX_PASSWORD_UTF8_BYTES);
  const expectedBuffer = Buffer.alloc(MAX_PASSWORD_UTF8_BYTES);
  candidateBytes.copy(candidateBuffer);
  expectedBytes.copy(expectedBuffer);
  const equalBytes = timingSafeEqual(candidateBuffer, expectedBuffer);
  return candidateWithinLimit &&
    candidateBytes.length === expectedBytes.length &&
    equalBytes;
}

function directSessionTag(password: string, username: string, nonce: Buffer): Buffer {
  return createHmac("sha256", Buffer.from(password, "utf8"))
    .update("spoken-ledger/direct-session/v1\u0000")
    .update(username, "utf8")
    .update("\u0000")
    .update(nonce)
    .digest()
    .subarray(0, DIRECT_SESSION_TAG_BYTES);
}

function createDirectSessionToken(config: Extract<AuthConfig, { credentialType: "direct" }>): string {
  const nonce = randomBytes(DIRECT_SESSION_NONCE_BYTES);
  const tag = directSessionTag(config.password, config.username, nonce);
  return Buffer.concat([nonce, tag]).toString("base64url");
}

function verifyDirectSessionToken(
  token: string,
  config: Extract<AuthConfig, { credentialType: "direct" }>,
): boolean {
  if (token.length !== 43) return false;
  const tokenBytes = Buffer.from(token, "base64url");
  if (
    tokenBytes.length !== DIRECT_SESSION_TOKEN_BYTES ||
    tokenBytes.toString("base64url") !== token
  ) {
    return false;
  }
  const nonce = tokenBytes.subarray(0, DIRECT_SESSION_NONCE_BYTES);
  const providedTag = tokenBytes.subarray(DIRECT_SESSION_NONCE_BYTES);
  const expectedTag = directSessionTag(config.password, config.username, nonce);
  return timingSafeEqual(providedTag, expectedTag);
}

function readConfig(env: NodeJS.ProcessEnv): AuthConfig {
  const username = env.APP_LOGIN_USERNAME;
  if (!username) {
    throw new AuthConfigurationError();
  }
  if (username.length > 128) {
    throw new AuthConfigurationError("Single-owner login configuration is invalid.");
  }
  const password = env.APP_LOGIN_PASSWORD;
  if (password) {
    if (
      password.length > MAX_PASSWORD_CHARACTERS ||
      Buffer.byteLength(password, "utf8") > MAX_PASSWORD_UTF8_BYTES
    ) {
      throw new AuthConfigurationError("Single-owner login configuration is invalid.");
    }
    return { username, credentialType: "direct", password };
  }
  const passwordHash = env.APP_LOGIN_PASSWORD_HASH;
  if (!passwordHash) throw new AuthConfigurationError();
  return { username, credentialType: "hash", passwordHash };
}

function authVersion(config: AuthConfig): string {
  if (config.credentialType === "direct") return DIRECT_PASSWORD_SESSION_VERSION;
  return createHash("sha256")
    .update(`${config.username}\u0000${config.passwordHash}`)
    .digest("hex");
}

function opaqueTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function createAuthService(options: {
  store: AuthStore;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  generateToken?: () => string;
  derivePasswordDigestForTest?: (password: string, salt: Buffer) => Buffer;
}): AuthService {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const generateToken = options.generateToken ?? (() => randomBytes(32).toString("base64url"));
  const deriveDigest = options.derivePasswordDigestForTest ?? derivePasswordDigest;

  return {
    async login(username, password) {
      const config = readConfig(env);

      const usernameMatch = timingSafeEqual(
        createHash("sha256").update(username).digest(),
        createHash("sha256").update(config.username).digest(),
      );
      let passwordMatch: boolean;
      if (config.credentialType === "direct") {
        passwordMatch = timingSafeTextEqual(password, config.password);
      } else {
        const parsedHash = parsePasswordHash(config.passwordHash);
        const passwordDigest = deriveDigest(password, parsedHash.salt);
        passwordMatch = timingSafeEqual(passwordDigest, parsedHash.digest);
      }
      if (!usernameMatch || !passwordMatch) return null;

      const ownerId = await options.store.resolveOwnerId();
      const token = config.credentialType === "direct"
        ? createDirectSessionToken(config)
        : generateToken();
      const expiresAt = new Date(now() + SESSION_TTL_MS);
      await options.store.createSession({
        tokenHash: opaqueTokenHash(token),
        ownerId,
        authVersion: authVersion(config),
        expiresAt,
      });
      return { token, expiresAt };
    },
    async getSession(token) {
      if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) return null;
      let config: AuthConfig;
      try {
        config = readConfig(env);
        if (config.credentialType === "hash") {
          parsePasswordHash(config.passwordHash);
        } else if (!verifyDirectSessionToken(token, config)) {
          return null;
        }
      } catch {
        return null;
      }
      const session = await options.store.findSession(
        opaqueTokenHash(token),
        authVersion(config),
      );
      if (!session || session.expiresAt.getTime() <= now()) return null;
      return session;
    },
    async logout(token) {
      if (/^[A-Za-z0-9_-]{40,64}$/.test(token)) {
        await options.store.revokeSession(opaqueTokenHash(token));
      }
    },
  };
}
