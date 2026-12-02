import { useEffect, useState, type FormEvent } from "react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, LoaderCircle, LockKeyhole } from "lucide-react";
import {
  getLedgerLoginSession,
  loginToLedger,
  logoutOfLedger,
} from "@workspace/api-client-react";
import LedgerClient from "./app/ledger-client";
import { clearVoiceSettings } from "./app/voice-key-storage.js";
import "./app/globals.css";
import "./app/auth-wall.css";

const queryClient = new QueryClient();
const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

type AuthState = "checking" | "signed-out" | "signed-in" | "unavailable";

function clearVoiceKey() {
  try {
    clearVoiceSettings(window.sessionStorage);
  } catch {
    // Sign-out still has to clear the server session if browser storage is unavailable.
  }
}

function statusOf(error: unknown): number | undefined {
  return error && typeof error === "object" && "status" in error &&
    typeof error.status === "number"
    ? error.status
    : undefined;
}

function LoginWall({ onLogin }: { onLogin: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await loginToLedger({ username, password });
      setPassword("");
      onLogin();
    } catch (error) {
      const status = statusOf(error);
      setMessage(
        status === 401
          ? "用户名或密码不正确。"
          : status === 429
            ? "登录尝试过多，请稍后重试。"
            : status === 503
              ? "登录尚未配置或账号绑定需要处理。请检查服务器 .env.production 里的 APP_LOGIN_USERNAME 与 APP_LOGIN_PASSWORD。"
              : "登录暂时不可用，请稍后重试。",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-wall">
      <section className="auth-card" aria-labelledby="login-title">
        <div className="auth-brand">
          <img src={`${basePath}/logo.svg`} alt="" />
          <span>项目簿</span>
        </div>
        <p className="auth-eyebrow">私有工作空间</p>
        <h1 id="login-title">登录项目簿</h1>
        <p className="auth-description">请输入你配置的用户名和密码。</p>
        <form className="auth-form" onSubmit={(event) => { void submit(event); }}>
          <label>
            用户名
            <input
              type="text"
              name="username"
              autoComplete="username"
              required
              maxLength={128}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              data-testid="input-login-username"
            />
          </label>
          <label>
            密码
            <input
              type="password"
              name="password"
              autoComplete="current-password"
              required
              maxLength={1024}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              data-testid="input-login-password"
            />
          </label>
          {message && <p className="auth-error" role="alert" data-testid="status-login-error"><AlertCircle size={16} />{message}</p>}
          <button className="auth-submit" type="submit" disabled={busy || !username || !password} data-testid="button-login">
            {busy ? <LoaderCircle size={17} className="spin" /> : <LockKeyhole size={17} />}
            {busy ? "正在登录…" : "登录"}
          </button>
        </form>
        <p className="auth-privacy">此应用不提供注册、密码重置或第三方登录。</p>
      </section>
    </main>
  );
}

function Workspace({ onLogout }: { onLogout: () => void }) {
  const queryCache = useQueryClient();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function logout() {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await logoutOfLedger();
      clearVoiceKey();
      queryCache.clear();
      onLogout();
    } catch (error) {
      if (statusOf(error) === 401) {
        clearVoiceKey();
        queryCache.clear();
        onLogout();
        return;
      }
      setMessage("退出登录未完成；请检查连接后重试。");
    } finally {
      setBusy(false);
    }
  }

  function handleSessionExpired() {
    clearVoiceKey();
    queryCache.clear();
    onLogout();
  }

  return (
    <div className="workspace-with-auth">
      <div className="account-auth-bar">
        <span>已登录：本人</span>
        {message && <span role="alert">{message}</span>}
        <button type="button" onClick={() => { void logout(); }} disabled={busy} data-testid="button-logout">
          {busy ? "正在退出…" : "退出登录"}
        </button>
      </div>
      <LedgerClient onSessionExpired={handleSessionExpired} />
    </div>
  );
}

function AuthenticatedApp() {
  const [state, setState] = useState<AuthState>("checking");
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    getLedgerLoginSession()
      .then(() => {
        if (active) setState("signed-in");
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (statusOf(error) === 401) {
          clearVoiceKey();
          setState("signed-out");
        } else {
          setState("unavailable");
        }
      });
    return () => {
      active = false;
    };
  }, [retry]);

  if (state === "checking") {
    return <main className="auth-checking" aria-live="polite"><LoaderCircle size={20} className="spin" />正在检查登录状态…</main>;
  }
  if (state === "unavailable") {
    return (
      <main className="auth-checking auth-checking-error">
        <p role="alert">暂时无法验证登录状态。应用数据未展示。</p>
        <button type="button" onClick={() => { setState("checking"); setRetry((value) => value + 1); }} data-testid="button-retry-session">
          重试
        </button>
      </main>
    );
  }
  if (state === "signed-out") {
    return <LoginWall onLogin={() => setState("signed-in")} />;
  }
  return <Workspace onLogout={() => setState("signed-out")} />;
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthenticatedApp />
    </QueryClientProvider>
  );
}
