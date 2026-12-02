"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Eye, LockKeyhole, RefreshCw, ShieldCheck, UserRoundPlus, X } from "lucide-react";
import "./ledger-sharing-panel.css";

type Permission =
  | "projects:read"
  | "projects:write"
  | "projects:delete"
  | "tasks:read"
  | "tasks:write"
  | "tasks:delete"
  | "attachments:read"
  | "attachments:write"
  | "attachments:delete"
  | "data:import"
  | "data:export"
  | "access:manage";

type Share = {
  id: string;
  grantee_id: string;
  permissions: Permission[];
  created_at: string;
  revoked_at: string | null;
  status: "active" | "revoked";
};

type IncomingShare = {
  share_id: string;
  owner_label: string;
  permissions: Permission[];
  created_at: string;
};

type SharedProject = {
  id: string;
  name: string;
  goal: string;
  status: string;
  version: number;
};

type SharedTask = {
  id: string;
  project_id: string;
  title: string;
  status: string;
  next_action: string;
  dependencies: string[];
  version: number;
  updated_at: string;
};

type SharedState = {
  share_id: string;
  owner_label: string;
  permissions: Permission[];
  revision: number;
  data: { projects: SharedProject[]; tasks: SharedTask[] };
};

type SharedChange = {
  type: "create" | "update" | "project";
  id?: string;
  values: Record<string, unknown>;
};

type SharedOperation = {
  operation_id: string;
  idempotency_key: string;
  source_event_id: string;
  base_version: number;
  occurred_at: string;
  raw_text: string;
  changes: SharedChange[];
};

class SharingApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function sharingApi<T>(path: string, scope: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    credentials: "include",
    cache: "no-store",
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      "X-Ledger-Account-Scope": scope,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    throw new SharingApiError(
      response.status,
      typeof payload.message === "string"
        ? payload.message
        : typeof payload.error === "string" ? payload.error : `请求失败（${response.status}）`,
    );
  }
  return payload as T;
}

const PERMISSION_LABELS: Record<Permission, string> = {
  "projects:read": "读取项目",
  "projects:write": "编辑项目",
  "projects:delete": "删除项目",
  "tasks:read": "读取任务",
  "tasks:write": "编辑任务",
  "tasks:delete": "删除任务",
  "attachments:read": "读取附件",
  "attachments:write": "修改附件",
  "attachments:delete": "删除附件",
  "data:import": "导入数据",
  "data:export": "导出数据",
  "access:manage": "管理账号和权限",
};

const VIEWER_PERMISSIONS: Permission[] = ["projects:read", "tasks:read"];
const EDITOR_PERMISSIONS: Permission[] = [
  "projects:read",
  "tasks:read",
  "projects:write",
  "tasks:write",
];

function freshOperation(revision: number, changes: SharedChange[]): SharedOperation {
  const id = crypto.randomUUID();
  return {
    operation_id: id,
    idempotency_key: id,
    source_event_id: id,
    base_version: revision,
    occurred_at: new Date().toISOString(),
    raw_text: "登录协作者提交的项目簿更新",
    changes,
  };
}

export default function LedgerSharingPanel({ scope }: { scope: string }) {
  const [owned, setOwned] = useState<Share[]>([]);
  const [incoming, setIncoming] = useState<IncomingShare[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [sharedState, setSharedState] = useState<SharedState | null>(null);
  const [granteeId, setGranteeId] = useState("");
  const [role, setRole] = useState<"viewer" | "editor">("viewer");
  const [taskId, setTaskId] = useState("");
  const [taskNextAction, setTaskNextAction] = useState("");
  const [newTaskProject, setNewTaskProject] = useState("");
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [projectId, setProjectId] = useState("");
  const [projectGoal, setProjectGoal] = useState("");
  const [stagedOperation, setStagedOperation] = useState<{
    shareId: string;
    request: SharedOperation;
    summary: string;
  } | null>(null);
  // Mirrors stagedOperation so the 10s poll can tell the user when it invalidated a preview.
  const stagedRef = useRef<{ shareId: string; request: SharedOperation; summary: string } | null>(null);
  useEffect(() => { stagedRef.current = stagedOperation; }, [stagedOperation]);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");

  const refreshManagement = useCallback(async () => {
    const [ownedResult, incomingResult] = await Promise.all([
      sharingApi<{ shares: Share[] }>("/api/ledger-shares", scope),
      sharingApi<{ ledgers: IncomingShare[] }>("/api/shared-ledgers", scope),
    ]);
    setOwned(ownedResult.shares);
    setIncoming(incomingResult.ledgers);
  }, [scope]);

  const refreshSharedState = useCallback(async (shareId: string) => {
    try {
      const result = await sharingApi<SharedState>(
        `/api/shared-ledgers/${encodeURIComponent(shareId)}/state`,
        scope,
      );
      const staged = stagedRef.current;
      const invalidated = !!staged && staged.shareId === shareId && staged.request.base_version !== result.revision;
      setSharedState(result);
      if (invalidated) setStagedOperation(null);
      // Never clear the message here: doing so erased the 409 "preview rejected"
      // notice, so a failed preview looked like a no-op.
      if (invalidated) setMessage("共享账本已被对方更新，之前的预览已失效，请重新核对后再确认。");
      return true;
    } catch (error) {
      if (error instanceof SharingApiError && [401, 403, 404].includes(error.status)) {
        setSharedState(null);
        setSelectedId("");
        setStagedOperation(null);
        setMessage("共享访问已失效或已撤销。");
      } else {
        setMessage(error instanceof Error ? error.message : "读取共享账本失败。");
      }
      return false;
    }
  }, [scope]);

  useEffect(() => {
    let alive = true;
    setBusy("load");
    void refreshManagement()
      .catch((error) => {
        if (alive) setMessage(error instanceof Error ? error.message : "无法读取共享授权。");
      })
      .finally(() => {
        if (alive) setBusy("");
      });
    return () => { alive = false; };
  }, [refreshManagement]);

  useEffect(() => {
    if (!selectedId) return;
    void refreshSharedState(selectedId);
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void refreshSharedState(selectedId);
    };
    const timer = window.setInterval(() => void refreshSharedState(selectedId), 10000);
    window.addEventListener("focus", refreshWhenVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshWhenVisible);
    };
  }, [selectedId, refreshSharedState]);

  async function createShare(event: FormEvent) {
    event.preventDefault();
    setBusy("grant");
    setMessage("");
    try {
      await sharingApi("/api/ledger-shares", scope, {
        grantee_id: granteeId.trim(),
        permissions: role === "editor" ? EDITOR_PERMISSIONS : VIEWER_PERMISSIONS,
        request_id: crypto.randomUUID(),
      });
      setGranteeId("");
      await refreshManagement();
      setMessage("已创建可撤销的共享关联。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "创建共享失败。");
    } finally {
      setBusy("");
    }
  }

  async function revokeShare(shareId: string) {
    if (!window.confirm("撤销后，该账号后续读取和写入会立即被服务端拒绝。继续吗？")) return;
    setBusy(`revoke:${shareId}`);
    setMessage("");
    try {
      await sharingApi(`/api/ledger-shares/${encodeURIComponent(shareId)}/revoke`, scope, {
        request_id: crypto.randomUUID(),
      });
      await refreshManagement();
      if (selectedId === shareId) {
        setSelectedId("");
        setSharedState(null);
        setStagedOperation(null);
      }
      setMessage("共享授权已撤销。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "撤销共享失败。");
    } finally {
      setBusy("");
    }
  }

  async function stageChanges(shareId: string, revision: number, changes: SharedChange[]) {
    const request = freshOperation(revision, changes);
    setBusy("preview");
    setMessage("");
    try {
      const preview = await sharingApi<{ summary: string }>(
        `/api/shared-ledgers/${encodeURIComponent(shareId)}/preview`,
        scope,
        request,
      );
      setStagedOperation({ shareId, request, summary: preview.summary });
      setMessage("请核对预览后再确认写入。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "预览失败。");
      if (error instanceof SharingApiError && error.status === 409) {
        await refreshSharedState(shareId);
      }
    } finally {
      setBusy("");
    }
  }

  async function commitStagedOperation() {
    if (!stagedOperation || stagedOperation.shareId !== selectedId) return;
    const staged = stagedOperation;
    setBusy("commit");
    setMessage("");
    try {
      await sharingApi(
        `/api/shared-ledgers/${encodeURIComponent(staged.shareId)}/operations`,
        scope,
        { ...staged.request, confirmed: true },
      );
      setStagedOperation(null);
      await refreshSharedState(staged.shareId);
      setMessage("变更已保存；操作回执记录实际登录操作者。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "保存失败。");
      if (error instanceof SharingApiError && error.status === 409) {
        setStagedOperation(null);
        await refreshSharedState(staged.shareId);
      }
    } finally {
      setBusy("");
    }
  }

  const canRead = sharedState?.permissions.includes("projects:read") &&
    sharedState.permissions.includes("tasks:read");
  const canWriteProjects = sharedState?.permissions.includes("projects:write");
  const canWriteTasks = sharedState?.permissions.includes("tasks:write");

  return (
    <section className="settings-card data-settings sharing-panel" aria-labelledby="sharing-title">
      <div className="section-title">
        <h2 id="sharing-title"><ShieldCheck size={18} />账号共享与权限</h2>
        <span className="small-label">独立应用账号 · 默认仅读取</span>
      </div>
      <p className="form-help">
        主账本所有者和实际登录操作者保持分离。每次请求都会重新验证共享关联；撤销后后续读取与写入立即失效。
        已显示在屏幕上的内容无法远程收回。
      </p>
      {message && <p className="sharing-message" role="status">{message}</p>}

      <form className="sharing-grant-form" onSubmit={(event) => void createShare(event)}>
        <label>
          协作者应用账号 ID
          <input
            value={granteeId}
            onChange={(event) => setGranteeId(event.target.value)}
            placeholder="user_…"
            pattern="user_[A-Za-z0-9_-]{3,128}"
            minLength={8}
            maxLength={133}
            required
          />
        </label>
        <label>
          授权范围
          <select value={role} onChange={(event) => setRole(event.target.value as "viewer" | "editor")}>
            <option value="viewer">只读：项目和任务</option>
            <option value="editor">编辑：项目和任务</option>
          </select>
        </label>
        <button className="button button-secondary button-small" disabled={!!busy || !granteeId.trim()}>
          {busy === "grant" ? <RefreshCw size={14} className="spin" /> : <UserRoundPlus size={14} />}
          创建共享授权
        </button>
      </form>

      <div className="sharing-permission-note">
        <strong>当前可授权</strong>
        <span>读取与编辑项目、任务；默认只读，编辑需所有者明确选择。</span>
        <strong>尚未开放</strong>
        <span>删除、附件、导入导出、账号及权限管理；这些权限不会被静默授予。</span>
      </div>

      <div className="sharing-columns">
        <div>
          <h3>我授予的访问</h3>
          {busy === "load" && !owned.length ? <p className="muted">读取中…</p> : owned.length === 0
            ? <p className="muted">尚未创建共享授权。</p>
            : <ul className="sharing-list">{owned.map((share) => (
              <li key={share.id}>
                <div>
                  <strong>{share.grantee_id}</strong>
                  <span>{share.status === "active" ? "有效" : "已撤销"} · {share.permissions.map((permission) => PERMISSION_LABELS[permission]).join("、")}</span>
                </div>
                {share.status === "active" && (
                  <button
                    className="text-button"
                    disabled={busy.startsWith("revoke:")}
                    onClick={() => void revokeShare(share.id)}
                  >
                    <X size={13} />撤销
                  </button>
                )}
              </li>
            ))}</ul>}
        </div>
        <div>
          <h3>授予我的账本</h3>
          {incoming.length === 0
            ? <p className="muted">当前账号没有收到共享授权。</p>
            : <ul className="sharing-list">{incoming.map((share) => (
              <li key={share.share_id}>
                <div>
                  <strong>{share.owner_label}</strong>
                  <span>{share.permissions.map((permission) => PERMISSION_LABELS[permission]).join("、")}</span>
                </div>
                <button
                  className="text-button"
                  onClick={() => {
                    setSelectedId(share.share_id);
                    setSharedState(null);
                    setStagedOperation(null);
                  }}
                >
                  <Eye size={13} />打开
                </button>
              </li>
            ))}</ul>}
        </div>
      </div>

      {selectedId && (
        <div className="shared-ledger-view" aria-live="polite">
          <div className="section-title">
            <h3>{sharedState?.owner_label ? `${sharedState.owner_label} 的共享账本` : "共享账本"}</h3>
            <div className="button-row">
              <span className="small-label">版本 {sharedState?.revision ?? "…"}</span>
              <button className="text-button" onClick={() => void refreshSharedState(selectedId)} disabled={!!busy}>
                <RefreshCw size={13} />刷新
              </button>
              <button className="text-button" onClick={() => { setSelectedId(""); setSharedState(null); setStagedOperation(null); }}>
                <X size={13} />关闭
              </button>
            </div>
          </div>
          {!sharedState && <p className="muted">正在核验授权并读取共享内容…</p>}
          {sharedState && canRead && (
            <>
              <div className="shared-data-grid">
                <div>
                  <h4>项目</h4>
                  {sharedState.data.projects.map((project) => (
                    <article key={project.id} className="shared-data-card">
                      <strong>{project.name}</strong>
                      <p>{project.goal || "暂无目标说明"}</p>
                      <span>{project.status} · v{project.version}</span>
                    </article>
                  ))}
                  {sharedState.data.projects.length === 0 && <p className="muted">暂无项目。</p>}
                </div>
                <div>
                  <h4>任务</h4>
                  {sharedState.data.tasks.map((task) => (
                    <article key={task.id} className="shared-data-card">
                      <strong>{task.title}</strong>
                      <p>{task.next_action}</p>
                      <span>{task.status} · v{task.version}</span>
                    </article>
                  ))}
                  {sharedState.data.tasks.length === 0 && <p className="muted">暂无任务。</p>}
                </div>
              </div>
              {canWriteTasks && (
                <div className="shared-write-forms">
                  <h4>编辑任务（先预览，再确认）</h4>
                  <form onSubmit={(event) => {
                    event.preventDefault();
                    const task = sharedState.data.tasks.find((item) => item.id === taskId);
                    if (task && taskNextAction.trim()) {
                      void stageChanges(selectedId, sharedState.revision, [{
                        type: "update",
                        id: task.id,
                        values: { next_action: taskNextAction.trim() },
                      }]);
                    }
                  }}>
                    <select value={taskId} onChange={(event) => setTaskId(event.target.value)} required>
                      <option value="">选择任务</option>
                      {sharedState.data.tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
                    </select>
                    <input value={taskNextAction} onChange={(event) => setTaskNextAction(event.target.value)} placeholder="新的下一步" required />
                    <button className="button button-secondary button-small" disabled={!!busy || !taskId}>
                      <Eye size={13} />预览任务更新
                    </button>
                  </form>
                  <form onSubmit={(event) => {
                    event.preventDefault();
                    if (newTaskProject && newTaskTitle.trim()) {
                      void stageChanges(selectedId, sharedState.revision, [{
                        type: "create",
                        values: { project_id: newTaskProject, title: newTaskTitle.trim(), next_action: newTaskTitle.trim() },
                      }]);
                    }
                  }}>
                    <select value={newTaskProject} onChange={(event) => setNewTaskProject(event.target.value)} required>
                      <option value="">选择项目</option>
                      {sharedState.data.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                    </select>
                    <input value={newTaskTitle} onChange={(event) => setNewTaskTitle(event.target.value)} placeholder="新任务名称" required />
                    <button className="button button-secondary button-small" disabled={!!busy || !newTaskProject}>
                      <Eye size={13} />预览新增任务
                    </button>
                  </form>
                </div>
              )}
              {canWriteProjects && (
                <div className="shared-write-forms">
                  <h4>编辑项目目标（先预览，再确认）</h4>
                  <form onSubmit={(event) => {
                    event.preventDefault();
                    if (projectId && projectGoal.trim()) {
                      void stageChanges(selectedId, sharedState.revision, [{
                        type: "project",
                        id: projectId,
                        values: { goal: projectGoal.trim() },
                      }]);
                    }
                  }}>
                    <select value={projectId} onChange={(event) => setProjectId(event.target.value)} required>
                      <option value="">选择项目</option>
                      {sharedState.data.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                    </select>
                    <input value={projectGoal} onChange={(event) => setProjectGoal(event.target.value)} placeholder="新的项目目标" required />
                    <button className="button button-secondary button-small" disabled={!!busy || !projectId}>
                      <Eye size={13} />预览项目更新
                    </button>
                  </form>
                </div>
              )}
            </>
          )}
          {stagedOperation?.shareId === selectedId && (
            <div className="sharing-preview">
              <p>{stagedOperation.summary}</p>
              <span>基于版本 {stagedOperation.request.base_version}；此步骤尚未写入。</span>
              <div className="button-row">
                <button className="text-button" onClick={() => setStagedOperation(null)} disabled={!!busy}>取消</button>
                <button className="button button-primary button-small" onClick={() => void commitStagedOperation()} disabled={!!busy}>
                  {busy === "commit" ? <RefreshCw size={13} className="spin" /> : <Check size={13} />}
                  明确确认并保存
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      <p className="sharing-footer"><LockKeyhole size={13} />共享页面不提供附件、完整历史、导入、导出或账号管理接口。</p>
    </section>
  );
}
