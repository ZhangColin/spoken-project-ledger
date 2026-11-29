import express, { type Express } from "express";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import {
  createAuthHttpHandlers,
  isSameOriginUnsafeRequest,
} from "./lib/app-auth-http";
import { createAuthService } from "./lib/app-auth-service";
import { createDatabaseAuthStore } from "./lib/app-auth-store";
import { resolveSingleOwnerId } from "./lib/app-auth-owner";
import type { AuthService } from "./lib/app-auth-service";
import type { IRouter } from "express";

export function getRequestLogLevel(
  path: string | undefined,
  statusCode: number,
  hasError: boolean,
): "silent" | "error" | "warn" | "info" {
  if (hasError || statusCode >= 500) return "error";
  if (statusCode >= 400) return "warn";
  return "info";
}

const databaseAuthStore = createDatabaseAuthStore(
  () => resolveSingleOwnerId(),
);
const defaultAuthService = createAuthService({ store: databaseAuthStore });

export function createApp(options: {
  authService?: AuthService;
  apiRouter?: IRouter;
} = {}): Express {
  const app: Express = express();
  const authService = options.authService ?? defaultAuthService;
  const apiRouter = options.apiRouter ?? router;
  const auth = createAuthHttpHandlers(authService);

  app.use(
    pinoHttp({
      logger,
      customLogLevel(req, res, error) {
        return getRequestLogLevel(req.url, res.statusCode, Boolean(error));
      },
      serializers: {
        req(req) {
          return {
            id: req.id,
            method: req.method,
            url: req.url?.split("?")[0],
          };
        },
        res(res) {
          return {
            statusCode: res.statusCode,
          };
        },
      },
    }),
  );
  // Login is the only unauthenticated application endpoint.
  app.post("/api/auth/login", express.json({ limit: "1mb" }), auth.login);
  app.use(auth.requireSession);
  app.use((req, res, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase()) &&
        !isSameOriginUnsafeRequest(req)) {
      res.status(403).json({ error: "ORIGIN_REJECTED", message: "请求来源无效。" });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  app.get("/api/auth/session", auth.session);
  app.post("/api/auth/logout", auth.logout);
  app.use("/api", apiRouter);

  return app;
}

const app = createApp();
export default app;
