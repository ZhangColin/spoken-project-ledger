import type { Request, RequestHandler, Response } from "express";
import type { AuthService } from "./app-auth-service";
import { verifySameOrigin } from "./auth";

export const SESSION_COOKIE_NAME = "spoken_ledger_session";
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_LOGINS = 8;

type AttemptWindow = { count: number; expiresAt: number };

function readSessionCookie(req: Request): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  const matches = cookieHeader.split(";").map((value) => value.trim())
    .filter((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`));
  if (matches.length !== 1) return null;
  const value = matches[0]?.slice(SESSION_COOKIE_NAME.length + 1);
  return value && /^[A-Za-z0-9_-]{40,64}$/.test(value) ? value : null;
}

function writeSessionCookie(res: Response, token: string, expiresAt: Date): void {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`,
  );
}

export function clearSessionCookie(res: Response): void {
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
  );
}

function unauthorized(res: Response): void {
  res.status(401).json({ error: "UNAUTHORIZED", message: "请先登录。" });
}

export function createAuthHttpHandlers(
  authService: AuthService,
): {
  login: RequestHandler;
  requireSession: RequestHandler;
  session: RequestHandler;
  logout: RequestHandler;
} {
  const attempts = new Map<string, AttemptWindow>();

  const login: RequestHandler = async (req, res): Promise<void> => {
    if (!verifySameOrigin(req)) {
      res.status(403).json({ error: "ORIGIN_REJECTED", message: "请求来源无效。" });
      return;
    }

    const body = req.body;
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "username" && key !== "password") ||
      typeof body.username !== "string" ||
      typeof body.password !== "string" ||
      !body.username.length ||
      body.username.length > 128 ||
      !body.password.length ||
      body.password.length > 1024
    ) {
      res.status(400).json({ error: "INVALID_LOGIN", message: "请输入用户名和密码。" });
      return;
    }

    const now = Date.now();
    const attemptKey = req.ip || "unknown";
    const current = attempts.get(attemptKey);
    if (current && current.expiresAt > now && current.count >= MAX_FAILED_LOGINS) {
      res.status(429).json({ error: "LOGIN_RATE_LIMITED", message: "登录尝试过多，请稍后重试。" });
      return;
    }
    if (!current || current.expiresAt <= now) {
      attempts.set(attemptKey, { count: 0, expiresAt: now + LOGIN_WINDOW_MS });
    }

    try {
      const result = await authService.login(body.username, body.password);
      if (!result) {
        const window = attempts.get(attemptKey);
        if (window) window.count += 1;
        res.status(401).json({ error: "INVALID_LOGIN", message: "用户名或密码不正确。" });
        return;
      }
      attempts.delete(attemptKey);
      writeSessionCookie(res, result.token, result.expiresAt);
      res.setHeader("Cache-Control", "no-store");
      res.json({ authenticated: true, display_name: "本人" });
    } catch (error) {
      res.status(503).json({
        error: "AUTH_NOT_READY",
        message: "登录配置或现有账号绑定尚未完成；现有账本数据未更改。",
      });
    }
  };

  const requireSession: RequestHandler = async (req, res, next): Promise<void> => {
    const token = readSessionCookie(req);
    if (!token) {
      if (req.path === "/api/auth/logout") clearSessionCookie(res);
      unauthorized(res);
      return;
    }
    try {
      const session = await authService.getSession(token);
      if (!session) {
        clearSessionCookie(res);
        unauthorized(res);
        return;
      }
      (req as Request & { authOwnerId?: string }).authOwnerId = session.ownerId;
      res.locals.userId = session.ownerId;
      next();
    } catch {
      res.status(503).json({ error: "AUTH_UNAVAILABLE", message: "登录服务暂时不可用。" });
    }
  };

  const session: RequestHandler = (req, res): void => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ authenticated: true, display_name: "本人" });
  };

  const logout: RequestHandler = async (req, res): Promise<void> => {
    if (!verifySameOrigin(req)) {
      res.status(403).json({ error: "ORIGIN_REJECTED", message: "请求来源无效。" });
      return;
    }
    const token = readSessionCookie(req);
    if (!token) {
      clearSessionCookie(res);
      unauthorized(res);
      return;
    }
    try {
      await authService.logout(token);
      clearSessionCookie(res);
      res.status(204).end();
    } catch {
      res.status(503).json({ error: "AUTH_UNAVAILABLE", message: "退出登录未完成，请重试。" });
    }
  };

  return { login, requireSession, session, logout };
}

export function isSameOriginUnsafeRequest(req: Request): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) return true;
  return verifySameOrigin(req);
}


