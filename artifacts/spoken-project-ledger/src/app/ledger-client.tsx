"use client";

import { readTextDraft, writeTextDraft } from "./text-draft-storage";
import { AccountEpoch, type AccountTicket } from "./account-epoch";
import { wouldCreateDependencyCycle } from "./task-dependencies";

import { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowDownToLine, ArrowLeft, ArrowRight, Bell, BookOpen, CalendarDays, Check, CheckCheck, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleHelp, Clock3, CloudOff, Copy, FileText, FileUp, FolderClosed, History, Inbox, Link2, ListTodo, LoaderCircle, LockKeyhole, MessageSquareText, Mic, MoreHorizontal, Plus, RefreshCw, Search, Settings2, ShieldCheck, SlidersHorizontal, Undo2, Unplug, X } from "lucide-react";
import CalendarView from "./calendar-view";
import { ErrorBoundary, type ErrorFallbackProps } from "@/components/error-boundary";
import AccountImportDialog from "./account-import-dialog";
import LedgerSharingPanel from "./ledger-sharing-panel";
import VoiceTaskCapture from "./voice-task-capture";
import type { CalendarData } from "@/lib/calendar";
import ImageIntake, { hasPendingImageDraft } from "./image-intake";
import { getItemType, getEventDate, getEventStart, getEventStatus, isVisibleOnDay, shiftDay } from "@/lib/schedule";
import type { ItemType, EventStatus } from "@/lib/model";
import "./schedule.css";
import "./capture-mode.css";

type TaskStatus = "todo" | "doing" | "waiting" | "blocked" | "done" | "cancelled";
type Tab = "today" | "calendar" | "projects" | "pending" | "files" | "settings" | "history";
type Group = "todo" | "waiting" | "pending" | "done";
type Project = { id: string; name: string; goal: string; status: string; external_links: (string | { url: string; label?: string })[]; version: number; created_at?: string; start_date?: string | null; target_end_date?: string | null; completed_date?: string | null };
type Task = { id: string; project_id: string; parent_id?: string; title: string; status: TaskStatus; next_action: string; planned_date?: string; due_at?: string; waiting_for?: string; expected_result?: string; review_at?: string; dependencies: string[]; verification_state: "user_reported" | "unverified" | "confirmed"; completed_at?: string; updated_at: string; version: number; source_ref?: unknown; item_type?: ItemType; event_status?: EventStatus; event_date?: string | null; start_at?: string | null; location?: string | null; attachment_ids?: string[]; fact_date?: string | null; fact_at?: string | null };
type DocumentVersion = { id: string; library_ref: string; summary: string; created_at: string; checksum?: string };
type DocumentRecord = { id: string; project_id: string; task_id?: string; filename: string; versions: DocumentVersion[]; current_version: string; accepted_version?: string };
type Pending = { id: string; question: string; status: "open" | "resolved"; context?: unknown };
type ReminderSettings = { timezone: string; intervalHours: number; workStart: string; workEnd: string; enabled: boolean };
type LedgerData = { projects: Project[]; tasks: Task[]; documents: DocumentRecord[]; pending: Pending[]; settings: ReminderSettings; reminderLog: { id?: string; state?: string; scheduled_at?: string; sent_at?: string; reason?: string }[] };
type AppState = { initialized: boolean; revision: number; data: LedgerData | null; identity: { displayName: string; draftScope: string } };
type Change = { type: "create" | "update" | "settings" | "document" | "pending" | "project" | "restore"; id?: string; values: Record<string, unknown> };
type Preview = { changes: Change[]; questions: (string | { id?: string; question: string })[]; summary: string; base_version: number; source_event_id: string; occurred_at: string };
type OperationRequest = { operation_id: string; idempotency_key: string; source_event_id: string; base_version: number; occurred_at: string; raw_text: string; changes: Change[]; confirmed: boolean };
type Receipt = { state: "verified" | "pending_verification" | string; operation_id: string; result_version: number; changes: Change[]; before: unknown; after: unknown; duplicate?: boolean; current_revision?: number; undo_of?: string; raw_text?: string; occurred_at?: string; created_at?: string; source_event_id?: string };
type PrivateFileReference = { library_ref: string; version_id: string | null };

function libraryReferencesIn(...values: unknown[]): PrivateFileReference[] {
  const references = new Map<string, PrivateFileReference>();
  const visit = (value: unknown, inVersions = false) => {
    if (Array.isArray(value)) {
      value.forEach(item => visit(item, inVersions));
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (typeof record.library_ref === "string" && /^libfile_[A-Za-z0-9]+$/.test(record.library_ref)) {
      const versionId = typeof record.version_id === "string"
        ? record.version_id
        : inVersions && typeof record.id === "string" ? record.id : null;
      references.set(`${record.library_ref}\u0000${versionId ?? "*"}`, { library_ref: record.library_ref, version_id: versionId });
    }
    Object.entries(record).forEach(([key, child]) => visit(child, key === "versions"));
  };
  values.forEach(value => visit(value));
  return [...references.values()];
}
type Notice = { kind: "success" | "error" | "warning" | "info"; title: string; detail?: string };
const NoticeContext = createContext<Notice | null>(null);
type EditorTask = Partial<Task> & { title: string; project_id: string; next_action: string; status: TaskStatus };
const STATUS: Record<TaskStatus, string> = { todo: "待办", doing: "进行中", waiting: "等待反馈", blocked: "有前序依赖", done: "已完成", cancelled: "已取消" };
const EVENT_STATUS: Record<EventStatus, string> = { reserved: "已预约", planned: "已安排", completed: "活动已完成", cancelled: "活动已取消" };
const LABELS: Record<Tab, string> = { today: "今天", calendar: "日历", projects: "项目", pending: "待确认", files: "成果文件", settings: "设置", history: "操作历史" };
const CHANGE_LABELS: Record<Change["type"], string> = { create: "新增", update: "更新", settings: "配置", document: "文件", pending: "待确认", project: "项目", restore: "恢复" };
const NAV = [{ id: "today" as const, icon: CalendarDays }, { id: "calendar" as const, icon: CalendarDays }, { id: "projects" as const, icon: FolderClosed }, { id: "pending" as const, icon: CircleHelp }, { id: "files" as const, icon: FileText }, { id: "settings" as const, icon: Settings2 }];
const emptySettings: ReminderSettings = { timezone: "Asia/Shanghai", intervalHours: 2, workStart: "09:00", workEnd: "19:00", enabled: false };
// Stable identity so memoised derivations do not re-run on every render.
const EMPTY_LEDGER_DATA: LedgerData = { projects: [], tasks: [], documents: [], pending: [], settings: emptySettings, reminderLog: [] };
class ApiError extends Error {
  status: number; payload: Record<string, unknown>;
  constructor(status: number, payload: Record<string, unknown>) { super(String(payload.message || payload.error || `请求未完成（${status}）`)); this.status = status; this.payload = payload; }
}
async function api<T>(path: string, body?: unknown, scope?: string): Promise<T> {
  if (path !== "/api/state" && !scope) throw new ApiError(409, { error: "ACCOUNT_CHANGED", message: "请先核验当前登录账号" });
  const controller = new AbortController(); const timer = window.setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(path, { method: body === undefined ? "GET" : "POST", credentials: "include", cache: "no-store", headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(scope ? { "X-Ledger-Account-Scope": scope } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
    const result = await response.json().catch(() => ({ error: "响应格式异常，请稍后按操作编号核对" })) as Record<string, unknown>;
    if (!response.ok) { if (result.error === "ACCOUNT_CHANGED") window.dispatchEvent(new Event("ledger:account-changed")); throw new ApiError(response.status, result); }
    return result as T;
  } finally { window.clearTimeout(timer); }
}
function uid(prefix: string) { return `${prefix}_${globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`; }
function dateText(value?: string, time = false) {
  if (!value) return "未设置"; const date = new Date(value); if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", ...(time ? { hour: "2-digit", minute: "2-digit" } : {}) }).format(date);
}
function shanghaiDay() { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
function errorText(error: unknown) { return error instanceof Error ? (error.name === "AbortError" ? "请求超时，保存结果尚不确定" : error.message) : "连接未完成，请稍后重试"; }
function plain(value: unknown): string { if (value === null || value === undefined || value === "") return "未设置"; if (Array.isArray(value)) return value.map(plain).join("、") || "无"; if (typeof value === "object") return JSON.stringify(value); return String(value); }
const FIELD_NAMES: Record<string, string> = { title: "任务", name: "项目", status: "状态", next_action: "下一步", planned_date: "计划日期", due_at: "截止时间", waiting_for: "等待对象", expected_result: "等待结果", review_at: "复查时间", project_id: "所属项目", parent_id: "父任务", dependencies: "前序依赖", library_ref: "Library 引用", filename: "文件名", summary: "修改摘要", accepted_version: "正式采用版本", timezone: "时区", intervalHours: "提醒间隔（小时）", workStart: "工作开始", workEnd: "工作结束", enabled: "网页内提醒配置", verification_state: "核实状态", question: "待确认问题", current_version: "最新版本", start_date: "实际进场日期", target_end_date: "计划完成日期", completed_date: "实际完成日期", created_at: "首次登记时间" };
function fieldValue(key: string, value: unknown, data?: LedgerData) {
  if (key === "status" && typeof value === "string") return STATUS[value as TaskStatus] || ({ open: "待确认", resolved: "已确认" }[value] || value);
  if (key === "project_id") return data?.projects.find(p => p.id === value)?.name || plain(value);
  if (key === "dependencies" && Array.isArray(value)) return value.map(id => data?.tasks.find(t => t.id === id)?.title || id).join("、") || "无";
  if (key === "enabled") return value ? "开启配置" : "关闭配置";
  if (key === "verification_state") return ({ user_reported: "用户陈述", unverified: "状态待核", confirmed: "已核实" }[String(value)] || plain(value));
  return plain(value);
}
function toLocalInput(value: string) {
  const date = new Date(value); if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(date).replace(" ", "T");
}
function ViewFallback({ resetError }: ErrorFallbackProps) {
  return <div className="empty-state" role="alert"><div className="empty-icon"><CircleAlert /></div><h3>这个视图暂时无法显示</h3><p>切换标签或重试即可；正式记录没有受到影响。</p><button className="button button-secondary button-small" onClick={resetError}>重试</button></div>;
}
function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) { return <div className="empty-state"><div className="empty-icon">{icon || <Inbox />}</div><h3>{title}</h3>{children && <p>{children}</p>}</div>; }
function StatusBadge({ status }: { status: TaskStatus }) { return <span className={`status-badge status-${status}`}><span />{STATUS[status]}</span>; }
function Modal({ title, subtitle, onClose, children, wide = false }: { title: string; subtitle?: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const notice = useContext(NoticeContext);
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => { const element = dialogRef.current; element?.showModal(); return () => { element?.close(); }; }, []);
  // If a caller ignores the close request (e.g. Escape while saving), the browser
  // can still close the native <dialog>. Re-open it on the next render so the
  // visible form and the React state can never diverge.
  useEffect(() => { const element = dialogRef.current; if (element && !element.open) element.showModal(); });
  return <dialog ref={dialogRef} aria-label={title} className={`modal ${wide ? "modal-wide" : ""}`} onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}><div className="modal-inner"><div className="modal-head"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" onClick={onClose} aria-label="关闭"><X /></button></div>{notice && ["error", "warning"].includes(notice.kind) && <div className={`notice notice-${notice.kind}`} role="alert"><strong>{notice.title}</strong><p>{notice.detail}</p></div>}{children}</div></dialog>;
}

export default function LedgerClient({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [state, setState] = useState<AppState | null>(null);
  const [connection, setConnection] = useState<"loading" | "connected" | "offline" | "error" | "unauthorized" | "forbidden">("loading");
  const [syncAt, setSyncAt] = useState<string>();
  const [accountRevalidationRequired, setAccountRevalidationRequired] = useState(false);
  const [tab, setTab] = useState<Tab>("today"); const [group, setGroup] = useState<Group>("todo"); const [search, setSearch] = useState(""); const [selectedProject, setSelectedProject] = useState<string>();
  const [dayView, setDayView] = useState<"today" | "tomorrow">("today"); const [calendarDay, setCalendarDay] = useState(shanghaiDay);
  useEffect(() => { const timer = window.setInterval(() => setCalendarDay(shanghaiDay()), 60000); return () => window.clearInterval(timer); }, []);
  const [viewReady, setViewReady] = useState(false);
  const [calendar, setCalendar] = useState<CalendarData | null>(null); const [calendarLoading, setCalendarLoading] = useState(false); const [calendarError, setCalendarError] = useState("");
  const calendarRequest = useRef(0);
  const [text, setText] = useState(""); const [draftReadyScope, setDraftReadyScope] = useState<string | null>(null); const [sourceId, setSourceId] = useState(""); const [occurredAt, setOccurredAt] = useState("");
  const [showTextEntry, setShowTextEntry] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null); const [pendingRequest, setPendingRequest] = useState<OperationRequest | null>(null); const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [imagePendingState, setImagePendingState] = useState<"checking" | "pending" | "none" | "error">("checking");
  const imagePendingCheck = useRef(0);
  const updateImagePending = useCallback((pending: boolean, scope: string) => { if(activeAccountScope.current!==scope)return; imagePendingCheck.current++; setImagePendingState(pending ? "pending" : "none"); }, []);
  const [notice, setNotice] = useState<Notice | null>(null); const [busy, setBusy] = useState<string | null>(null); const [conflict, setConflict] = useState<{ expected: number; current: number; details: string } | null>(null);
  const [history, setHistory] = useState<Receipt[]>([]); const [historyLoading, setHistoryLoading] = useState(false); const [historyError, setHistoryError] = useState(""); const [expandedOperation, setExpandedOperation] = useState<string>();
  const [editingTask, setEditingTask] = useState<EditorTask | null>(null);
  const [dependencySearch, setDependencySearch] = useState("");
  const [taskPath, setTaskPath] = useState<string[]>([]);
  const [editorReturnPath, setEditorReturnPath] = useState<string[]>([]);
  const taskDetail = taskPath[taskPath.length - 1];
  function setTaskDetail(id?: string) { setTaskPath(id ? [id] : []); }
  function openPredecessor(id: string, from: string) {
    const path = taskPath.length ? taskPath : editorReturnPath;
    setEditingTask(null); setEditorReturnPath([]);
    setTaskPath(path[path.length - 1] === from ? [...path, id] : [from, id]);
  }
  function openTaskEditor(task: Task) {
    const path = taskDetail ? (taskDetail === task.id ? taskPath : [...taskPath, task.id]) : [];
    setEditorReturnPath(path.length > 1 ? path : []);
    setDependencySearch(""); setEditingTask({ ...task }); setTaskDetail(undefined);
  }
  function closeTaskEditor() {
    setEditingTask(null);
    if (editorReturnPath.length) setTaskPath(editorReturnPath);
    setEditorReturnPath([]);
  }
  const [editingProject, setEditingProject] = useState<Partial<Project> | null>(null); const [projectLinks, setProjectLinks] = useState("");
  const [fileForm, setFileForm] = useState(false); const [editingDocument, setEditingDocument] = useState<DocumentRecord | null>(null);
  const [fileProject, setFileProject] = useState(""); const [fileTask, setFileTask] = useState(""); const [fileName, setFileName] = useState(""); const [fileRef, setFileRef] = useState(""); const [fileSummary, setFileSummary] = useState(""); const [fileFilter, setFileFilter] = useState("");
  const [settings, setSettings] = useState<ReminderSettings>(emptySettings); const [undoTarget, setUndoTarget] = useState<Receipt | null>(null); const [pendingTarget, setPendingTarget] = useState<Pending | null>(null); const [pendingAnswer, setPendingAnswer] = useState("");
  const [restoreData, setRestoreData] = useState<LedgerData | null>(null); const [restoreName, setRestoreName] = useState("");
  const [showAccountImport, setShowAccountImport] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const activeAccountScope = useRef<string | null>(null);
  const accountEpoch = useRef(new AccountEpoch());
  const stateRequest = useRef(0);
  // A background revalidation must not overwrite reminder settings the user is editing.
  const settingsDirty = useRef(false);
  const current = (ticket: AccountTicket | null) => accountEpoch.current.valid(ticket);
  // A mutation returning 401 means the session died: show the login panel instead of
  // leaving the header on 已连接 while every action fails one by one.
  const expiredSession = (error: unknown) => error instanceof ApiError && error.status === 401;
  const draftScope = state?.identity?.draftScope ?? null;
  // "checking"/"pending" must block writes until the image draft is known; a failed
  // probe ("error") must not, or a blocked browser store would disable every save
  // with a message that blames the image draft.
  const imageDraftBlocksWrites = imagePendingState === "checking" || imagePendingState === "pending";

  const loadState = useCallback(async (quiet = false) => {
    const request = ++stateRequest.current;
    if (!quiet) setConnection("loading");
    try { const latest = await api<AppState>("/api/state");
      if (request !== stateRequest.current) throw new Error("账号核验已被更新请求取代");
      if (!/^[a-f0-9]{64}$/.test(latest.identity?.draftScope || "")) throw new ApiError(401, { message: "无法核验账号草稿空间" });
      if (activeAccountScope.current !== latest.identity.draftScope) {
        activeAccountScope.current = latest.identity.draftScope; accountEpoch.current.set(latest.identity.draftScope); calendarRequest.current++;
        setText(""); setSourceId(""); setOccurredAt(""); setShowTextEntry(false); setVoiceBusy(false); setPendingRequest(null); setPreview(null); setReceipt(null); setConflict(null); setHistory([]); setHistoryLoading(false); setHistoryError(""); setExpandedOperation(undefined); setCalendar(null); setCalendarError(""); setCalendarLoading(false); setSearch(""); setSelectedProject(undefined); setTaskPath([]); setEditorReturnPath([]); setEditingTask(null); setEditingProject(null); setProjectLinks(""); setEditingDocument(null); setFileForm(false); setFileProject(""); setFileTask(""); setFileName(""); setFileRef(""); setFileSummary(""); setFileFilter(""); setRestoreData(null); setRestoreName(""); setPendingTarget(null); setPendingAnswer(""); setUndoTarget(null); setNotice(null); setBusy(null); settingsDirty.current = false; setDraftReadyScope(null);
      }
      setState(latest); if (!settingsDirty.current) setSettings({ ...emptySettings, ...latest.data?.settings }); setConnection("connected"); setAccountRevalidationRequired(false); setSyncAt(new Date().toISOString()); return latest; }
    catch (error) { if (request !== stateRequest.current) throw error; if (error instanceof ApiError && (error.status === 401 || error.status === 403)) { setState(null); activeAccountScope.current = null; accountEpoch.current.set(null); calendarRequest.current++; setText(""); setPendingRequest(null); setPreview(null); setReceipt(null); setHistory([]); setCalendar(null); setCalendarError(""); setCalendarLoading(false); setSearch(""); setDraftReadyScope(null); setSelectedProject(undefined); setTaskPath([]); setEditorReturnPath([]); setEditingTask(null); setEditingProject(null); setProjectLinks(""); setEditingDocument(null); setFileForm(false); setFileProject(""); setFileTask(""); setFileName(""); setFileRef(""); setFileSummary(""); setFileFilter(""); setRestoreData(null); setRestoreName(""); setPendingTarget(null); setPendingAnswer(""); setUndoTarget(null); setConflict(null); setNotice(null); setBusy(null); setAccountRevalidationRequired(false); } setConnection(error instanceof ApiError && error.status === 401 ? "unauthorized" : error instanceof ApiError && error.status === 403 ? "forbidden" : !navigator.onLine ? "offline" : "error"); if (!quiet) setNotice({ kind: "error", title: "尚未读取到正式记录", detail: errorText(error) }); throw error; }
  }, []);
  useEffect(() => { void loadState().catch(() => {}); }, [loadState]);
  useEffect(() => {
    const readView = () => { const value = new URL(window.location.href).searchParams.get("view"); setTab(value && Object.hasOwn(LABELS, value) ? value as Tab : "today"); };
    readView(); setViewReady(true); window.addEventListener("popstate", readView);
    return () => window.removeEventListener("popstate", readView);
  }, []);
  useEffect(() => { if (!viewReady) return; const url = new URL(window.location.href); url.searchParams.set("view", tab); window.history.replaceState(null, "", url); }, [tab, viewReady]);
  const loadCalendar = useCallback(async () => {
    const ticket=accountEpoch.current.capture(); if(!ticket)return; const request = ++calendarRequest.current; setCalendarLoading(true); setCalendarError("");
    try { const result = await api<CalendarData>("/api/calendar", undefined, ticket.scope); if (request === calendarRequest.current && current(ticket)) setCalendar(result); }
    catch (error) { if (request === calendarRequest.current && current(ticket)) setCalendarError(errorText(error)); }
    finally { if (request === calendarRequest.current && current(ticket)) setCalendarLoading(false); }
  }, []);
  useEffect(() => { if (tab === "calendar" && state?.initialized && connection === "connected") void loadCalendar(); }, [tab, state?.revision, state?.initialized, connection, loadCalendar]);
  useEffect(() => {
    const online = () => { accountEpoch.current.suspend(); setAccountRevalidationRequired(true); setBusy(null); setHistoryLoading(false); setCalendarLoading(false); setConnection("loading"); void loadState(true).catch(() => {}); };
    const revalidate = () => { if (document.visibilityState !== "visible") return; accountEpoch.current.suspend(); setAccountRevalidationRequired(true); setBusy(null); setHistoryLoading(false); setCalendarLoading(false); setConnection("loading"); void loadState(true).catch(() => {}); };
    const changed = () => { accountEpoch.current.suspend(); setAccountRevalidationRequired(true); setBusy(null); setHistoryLoading(false); setCalendarLoading(false); setConnection("loading"); void loadState(true).catch(() => {}); };
    const offline = () => { accountEpoch.current.suspend(); setAccountRevalidationRequired(true); setBusy(null); setConnection("offline"); setNotice({ kind: "warning", title: "当前离线，正式状态尚未同步", detail: "输入会保留为本机草稿；恢复连接后请重试原操作。" }); };
    window.addEventListener("online", online); window.addEventListener("offline", offline); window.addEventListener("focus", revalidate); document.addEventListener("visibilitychange", revalidate); window.addEventListener("ledger:account-changed", changed);
    return () => { window.removeEventListener("online", online); window.removeEventListener("offline", offline); window.removeEventListener("focus", revalidate); document.removeEventListener("visibilitychange", revalidate); window.removeEventListener("ledger:account-changed", changed); };
  }, [loadState]);
  useEffect(() => {
    if (!draftScope || !/^[a-f0-9]{64}$/.test(draftScope)) { setDraftReadyScope(null); return; }
    setText(""); setSourceId(""); setOccurredAt(""); setPendingRequest(null);
    try { const draft = readTextDraft(localStorage, draftScope); if (draft) { if (typeof draft.text === "string") setText(draft.text); if (typeof draft.sourceId === "string") setSourceId(draft.sourceId); if (typeof draft.occurredAt === "string") setOccurredAt(draft.occurredAt); if (draft.pendingRequest?.operation_id) { setPendingRequest(draft.pendingRequest as OperationRequest); setNotice({ kind: "warning", title: "发现上次未核验的提交草稿", detail: "先按原操作编号查询结果，再决定是否重试。" }); } } } catch { /* Storage can be unavailable; do not read unscoped legacy drafts. */ }
    setDraftReadyScope(draftScope);
  }, [draftScope]);
  useEffect(() => {
    const generation=++imagePendingCheck.current; let cancelled=false; setImagePendingState("checking");
    if(draftScope) void hasPendingImageDraft(draftScope).then(pending => { if(!cancelled && generation===imagePendingCheck.current)setImagePendingState(pending?"pending":"none"); }).catch(() => { if(!cancelled && generation===imagePendingCheck.current)setImagePendingState("error"); setNotice({ kind: "warning", title: "本机图片草稿空间不可用", detail: "浏览器存储被禁用或读取失败：图片录入暂不可用，文字、任务与设置保存不受影响。" }); });
    return () => {cancelled=true;};
  }, [draftScope]);
  useEffect(() => { if (!draftScope || draftReadyScope !== draftScope) return; try { writeTextDraft(localStorage, draftScope, { text, sourceId, occurredAt, pendingRequest: pendingRequest ?? undefined }); } catch { /* Keep the draft in memory when browser storage is unavailable. */ } }, [text, sourceId, occurredAt, pendingRequest, draftReadyScope, draftScope]);
  const loadHistory = useCallback(async () => { const ticket=accountEpoch.current.capture(); if (!ticket) return; setHistoryLoading(true); setHistoryError(""); try { const result = await api<{ operations: Receipt[] }>("/api/operations", undefined, ticket.scope); if (current(ticket)) setHistory(result.operations || []); } catch (error) { if (current(ticket)) setHistoryError(errorText(error)); } finally { if (current(ticket)) setHistoryLoading(false); } }, []);
  useEffect(() => { if (tab === "history" || selectedProject || taskDetail) void loadHistory(); }, [tab, selectedProject, taskDetail, loadHistory]);
  async function refreshHistoryReceipt(operationId: string) {
    const ticket=accountEpoch.current.capture(); if(!ticket)return;
    try { const verified=await api<Receipt>(`/api/operations/${encodeURIComponent(operationId)}`,undefined,ticket.scope); if(current(ticket))setHistory(items=>items.map(item=>item.operation_id===verified.operation_id?verified:item)); }
    catch (error) { if(current(ticket))setNotice({kind:"warning",title:"回执暂时无法重新读回",detail:errorText(error)}); }
  }
  function changeText(value: string) { setText(value); setPreview(null); setReceipt(null); setConflict(null); if (!pendingRequest) { setSourceId(""); setOccurredAt(""); } }
  async function initialize() {
    const ticket=accountEpoch.current.capture(); if(!ticket)return;
    setBusy("initialize"); setNotice(null);
    try { await api("/api/initialize", {}, ticket.scope); if(!current(ticket))return; await loadState(true); if(current(ticket))setNotice({ kind: "success", title: "个人空间已创建并读回", detail: "现在可以建立项目并记录自己的进展。" }); }
    catch (error) { if(current(ticket))setNotice({ kind: "error", title: "初始化未确认成功", detail: errorText(error) }); }
    finally { if(current(ticket))setBusy(null); }
  }
  async function onAccountImportComplete(result: { import_id: string; counts: Record<string, number> }) {
    setShowAccountImport(false);
    try {
      const latest = await loadState(true);
      setTab("today");
      setNotice({
        kind: "success",
        title: "完整备份已迁入并读回",
        detail: `迁移编号 ${result.import_id} · ${Object.entries(result.counts).map(([name, count]) => `${name} ${count}`).join(" · ")}。原操作回执与原图关联已保留。`,
      });
      if (latest.initialized) void loadHistory();
    } catch {
      setNotice({ kind: "warning", title: "迁入已提交，页面状态尚未刷新", detail: `迁移编号 ${result.import_id}。请刷新正式记录，不要再次导入同一份备份。` });
    }
  }
  async function parseText() {
    const ticket=accountEpoch.current.capture(); if(!ticket)return;
    if (imageDraftBlocksWrites) { setNotice({kind:"warning",title:"请先核对图片事项草稿",detail:"请处理图片事项中未核验的提交，或等待草稿读取完成。"});return; }
    if (!text.trim()) { inputRef.current?.focus(); return; }
    if (pendingRequest) { setNotice({ kind: "warning", title: "先核对上次提交结果", detail: `操作 ${pendingRequest.operation_id} 尚未确认，请查询原操作。` }); return; }
    setBusy("preview"); setNotice(null); setPreview(null); setConflict(null); setReceipt(null);
    const event = sourceId || uid("source"); const occurred = occurredAt || new Date().toISOString(); setSourceId(event); setOccurredAt(occurred);
    try { const result=await api<Preview>("/api/preview", { text: text.trim(), source_event_id: event, occurred_at: occurred },ticket.scope); if(current(ticket))setPreview(result); }
    catch (error) { if(current(ticket))setNotice({ kind: "error", title: "解析未完成，原话已保留", detail: errorText(error) }); }
    finally { if(current(ticket))setBusy(null); }
  }
  async function verifyOperation(operationId: string, fallback?: Receipt, initialTicket?:AccountTicket, clearTextDraft = true) {
    const ticket=initialTicket || accountEpoch.current.capture(); if(!current(ticket))return false;
    let saved: Receipt;
    try { saved = await api<Receipt>(`/api/operations/${encodeURIComponent(operationId)}`,undefined,ticket.scope); if(!current(ticket))return false; saved = { ...saved, duplicate: fallback?.duplicate ?? saved.duplicate }; }
    catch (error) { if(!current(ticket))return false; if (fallback) { setReceipt({ ...fallback, state: "pending_verification" }); setNotice({ kind: "warning", title: "已收到保存响应，读回仍待验证", detail: `操作 ${operationId}。请查询该编号，不要重新创建任务。${errorText(error)}` }); return false; } throw error; }
    try {
      const latest = await loadState(true); if(!current(ticket))return false;
      if (saved.state !== "verified" || latest.revision < saved.result_version) { setReceipt({ ...saved, state: "pending_verification" }); setNotice({ kind: "warning", title: "操作已记录，验证尚未完成", detail: `提交版本 v${saved.result_version}，请按原编号再次核验。` }); return false; }
      setReceipt(saved); if(clearTextDraft) { setPendingRequest(null); setPreview(null); setText(""); setSourceId(""); setOccurredAt(""); setConflict(null); }
      setNotice({ kind: "success", title: saved.duplicate ? "已读回原操作，没有重复插入" : saved.undo_of ? "撤销已保存并读回" : "已保存，并从正式记录读回", detail: `操作 ${saved.operation_id} · 本次版本 v${saved.result_version}${latest.revision > saved.result_version ? ` · 当前已有更新版本 v${latest.revision}` : ""}。回执证明应用已记录，现实进展按来源单独核实。` }); void loadHistory(); return true;
    } catch (error) { if(!current(ticket))return false; setReceipt({ ...saved, state: "pending_verification" }); setNotice({ kind: "warning", title: "操作可查询，正式状态仍待读回", detail: errorText(error) }); return false; }
  }
  async function submitOperation(request: OperationRequest, clearTextDraft = true) {
    const ticket=accountEpoch.current.capture(); if(!ticket)return false;
    // Only a save that originates from the dictation draft may bind that draft to
    // the operation. Any other save (task checkbox, editor, settings, undo) must
    // leave the in-progress note untouched and must not rebind its pending request.
    if (clearTextDraft) {
      try { writeTextDraft(localStorage,ticket.scope,{text,sourceId,occurredAt,pendingRequest:request}); }
      catch { setNotice({kind:"error",title:"本机草稿未能保存",detail:"请先恢复本机草稿空间，再提交；未发起正式保存。"});return false; }
    }
    setBusy("save"); setNotice({ kind: "info", title: "正在保存并核对正式记录…", detail: `操作 ${request.operation_id}` }); setPendingRequest(request); setConflict(null);
    try { const response = await api<Receipt>("/api/operations", request,ticket.scope); if(!current(ticket))return false; return await verifyOperation(request.operation_id, response,ticket,clearTextDraft); }
    catch (error) {
      if(!current(ticket))return false;
      if (expiredSession(error)) { setConnection("unauthorized"); setNotice({ kind: "error", title: "登录已失效，请重新验证", detail: "本次操作没有写入；原话与原操作编号已保留。" }); return false; } if (error instanceof ApiError && error.status === 409 && (error.payload.error === "DUPLICATE_TASK" || error.payload.error === "POSSIBLE_DUPLICATE")) {
        // A rejected duplicate wrote nothing, so the pending marker must not block the
        // next save. Name the colliding task instead of pretending it was a revision conflict.
        const candidate = error.payload.candidate;
        const existingTitle = candidate && typeof candidate === "object" && typeof (candidate as { title?: unknown }).title === "string" ? (candidate as { title: string }).title : "";
        setPendingRequest(null); setPreview(null); setConflict(null); setReceipt(null);
        setNotice({ kind: "warning", title: error.payload.error === "DUPLICATE_TASK" ? "已有同名待办，没有重复新增" : "有相近的待办，需要先核对", detail: `${existingTitle ? `已存在「${existingTitle}」。` : ""}${errorText(error)}。请改用更明确的标题再保存；确需再建一条时，在语音整理里勾选“仍然新增”。` });
      }
      else if (error instanceof ApiError && error.status === 409) { setConflict({ expected: request.base_version, current: Number(error.payload.current_revision ?? state?.revision ?? 0), details: error.message }); setNotice({ kind: "warning", title: "保存遇到版本冲突，本次没有覆盖最新记录", detail: "请读取最新状态，核对差异后重新预览。原话和操作编号已保留。" }); }
      else if (error instanceof ApiError && error.status !== 408 && error.status < 500) { setNotice({ kind: "error", title: "本次保存失败", detail: `${errorText(error)}。输入与原操作编号已保留。` }); }
      else { try { if (await verifyOperation(request.operation_id,undefined,ticket,clearTextDraft)) return true; } catch (lookupError) { if(!current(ticket))return false; const absent = lookupError instanceof ApiError && lookupError.status === 404; setNotice({ kind: absent ? "error" : "warning", title: absent ? "未找到已提交记录，保存未确认成功" : "连接中断，保存结果待核验", detail: `${errorText(error)}。${absent ? "可使用同一操作编号重试。" : "请先查询原操作编号；不要新建相同任务。"}` }); } }
      return false;
    } finally { if(current(ticket))setBusy(null); }
  }
  async function savePreview() { if (!preview || !state || imageDraftBlocksWrites) return; await submitOperation({ operation_id: uid("op"), idempotency_key: uid("key"), source_event_id: preview.source_event_id || sourceId, base_version: preview.base_version, occurred_at: preview.occurred_at || occurredAt, raw_text: text, changes: preview.changes, confirmed: true }); }
  async function saveChanges(changes: Change[], raw: string, baseVersion?: number) {
    if (!state) return false;
    if (imageDraftBlocksWrites) { setNotice({kind:"warning",title:"请先核对图片事项草稿",detail:"请处理图片事项中未核验的提交，或等待草稿读取完成。"});setTab("today");return false; }
    if (pendingRequest) { setNotice({ kind: "warning", title: "请先处理上一条未核验提交", detail: "回到今天页，按原操作编号查询结果或安全重试。" }); setTab("today"); return false; }
    return submitOperation({ operation_id: uid("op"), idempotency_key: uid("key"), source_event_id: uid("manual"), base_version: baseVersion ?? state.revision, occurred_at: new Date().toISOString(), raw_text: raw, changes, confirmed: true }, false);
  }
  async function lookupPending() { const ticket=accountEpoch.current.capture(); if (!ticket||(!pendingRequest && !receipt)) return; setBusy("verify"); try { await verifyOperation(pendingRequest?.operation_id || receipt!.operation_id,undefined,ticket); } catch (error) { if(current(ticket))setNotice({ kind: "warning", title: error instanceof ApiError && error.status === 404 ? "原编号尚无已提交记录" : "暂时无法核验", detail: `${errorText(error)}。原操作已保留，可继续查询或重试。` }); } finally { if(current(ticket))setBusy(null); } }
  async function rebase() {
    const ticket=accountEpoch.current.capture(); if(!ticket)return;
    if (pendingRequest) {
      try { await api<Receipt>(`/api/operations/${encodeURIComponent(pendingRequest.operation_id)}`,undefined,ticket.scope); if(current(ticket))await verifyOperation(pendingRequest.operation_id,undefined,ticket); return; }
      catch (error) { if(!current(ticket))return; if (!(error instanceof ApiError && error.status === 404)) { setNotice({ kind: "warning", title: "原提交仍待核验，暂不能重新编辑", detail: errorText(error) }); return; } }
    }
    try { await loadState(true); if(!current(ticket))return; setPendingRequest(null); setSourceId(""); setOccurredAt(""); setPreview(null); setConflict(null); setNotice({ kind: "info", title: "已读到最新状态，请重新预览", detail: "原话仍保留。新提交将使用新的操作编号，并再次核对最新版本。" }); }
    catch (error) { if(current(ticket))setNotice({ kind: "error", title: "尚未读到最新状态", detail: errorText(error) }); }
  }
  async function undo() { const ticket=accountEpoch.current.capture(); if (!ticket||!undoTarget || !state) return; setBusy("undo"); setNotice(null); try { const response = await api<Receipt>("/api/undo", { operation_id: undoTarget.operation_id, base_version: state.revision, idempotency_key: uid("undo") },ticket.scope); if(!current(ticket))return; await verifyOperation(response.operation_id, response,ticket); if(current(ticket))setUndoTarget(null); } catch (error) { if(current(ticket)) { if (expiredSession(error)) { setConnection("unauthorized"); setNotice({ kind: "error", title: "登录已失效，请重新验证", detail: "撤销没有完成。" }); } else setNotice({ kind: "error", title: error instanceof ApiError && error.status === 409 ? "记录已有后续改动，不能直接撤销" : "撤销未确认成功", detail: `${errorText(error)}。请刷新后核对受影响记录。` }); } } finally { if(current(ticket))setBusy(null); } }
  function newTask(projectId?: string) { setEditorReturnPath([]); setDependencySearch(""); setEditingTask({ title: "", next_action: "", project_id: projectId || state?.data?.projects[0]?.id || "", status: "todo", dependencies: [], verification_state: "user_reported" }); }
  async function saveTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!editingTask) return;
    const originalTask = state?.data?.tasks.find(task => task.id === editingTask.id);
    const eventStatus = originalTask && getItemType(originalTask) === "event" && originalTask.status !== editingTask.status ? { event_status: editingTask.status === "done" ? "completed" : editingTask.status === "cancelled" ? "cancelled" : "planned" } : {};
    const values = { title: editingTask.title.trim(), project_id: editingTask.project_id, next_action: editingTask.next_action.trim(), status: editingTask.status, ...eventStatus, waiting_for: editingTask.waiting_for || "", expected_result: editingTask.expected_result || "", planned_date: editingTask.planned_date || "", due_at: editingTask.due_at || "", review_at: editingTask.review_at || "", dependencies: editingTask.dependencies || [], parent_id: editingTask.parent_id || "", verification_state: editingTask.verification_state || "user_reported" };
    if (await saveChanges([{ type: editingTask.id ? "update" : "create", ...(editingTask.id ? { id: editingTask.id } : {}), values }], `${editingTask.id ? "人工更新" : "人工新增"}：${values.title}`)) closeTaskEditor();
  }
  function editProject(project?: Project) { setEditingProject(project || { name: "", goal: "", status: "active", external_links: [] }); setProjectLinks((project?.external_links || []).map(link => typeof link === "string" ? link : link.url).join("\n")); }
  async function saveProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!editingProject) return;
    const links = projectLinks.split("\n").map(link => link.trim()).filter(Boolean);
    if (links.some(link => !/^(https:\/\/|codex:\/\/)/i.test(link))) { setNotice({ kind: "error", title: "外部入口格式不正确", detail: "请使用经本人核实的 https:// 或 codex:// 入口，一行一个。" }); return; }
    if (await saveChanges([{ type: "project", ...(editingProject.id ? { id: editingProject.id } : {}), values: { name: editingProject.name?.trim(), goal: editingProject.goal?.trim(), status: editingProject.status, external_links: links, start_date: editingProject.start_date || null, target_end_date: editingProject.target_end_date || null, completed_date: editingProject.completed_date || null } }], `人工${editingProject.id ? "更新" : "新建"}项目：${editingProject.name}`)) setEditingProject(null);
  }
  function openFile(document?: DocumentRecord) { setEditingDocument(document || null); setFileProject(document?.project_id || selectedProject || state?.data?.projects[0]?.id || ""); setFileTask(document?.task_id || ""); setFileName(document?.filename || ""); setFileRef(""); setFileSummary(""); setFileForm(true); }
  async function saveFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!/^libfile_[A-Za-z0-9]+$/.test(fileRef.trim())) { setNotice({ kind: "error", title: "请填入有效的 Library 文件引用", detail: "例如 libfile_ 开头的文件编号。不会上传、公开或向他人发送文件。" }); return; }
    if (await saveChanges([{ type: "document", ...(editingDocument ? { id: editingDocument.id } : {}), values: { project_id: fileProject, task_id: fileTask || undefined, filename: fileName.trim(), library_ref: fileRef.trim(), summary: fileSummary.trim() } }], `${editingDocument ? "关联文件新版本" : "关联成果文件"}：${fileName}`)) setFileForm(false);
  }
  const editSettings = (patch: Partial<ReminderSettings>) => { settingsDirty.current = true; setSettings(previous => ({ ...previous, ...patch })); };
  async function saveSettings(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const saved = await saveChanges([{ type: "settings", values: { ...settings, timezone: "Asia/Shanghai" } }], "人工更新提醒配置；未开通外部推送"); if (saved) settingsDirty.current = false; }
  async function resolvePending(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (!pendingTarget || !pendingAnswer.trim()) return; if (await saveChanges([{ type: "pending", id: pendingTarget.id, values: { status: "resolved", answer: pendingAnswer.trim() } }], `确认：${pendingTarget.question}；答复：${pendingAnswer.trim()}`)) { setPendingTarget(null); setPendingAnswer(""); } }
  async function exportData() {
    const ticket=accountEpoch.current.capture();if(!ticket)return;
    setBusy("export"); try { const result = await api<unknown>("/api/export",undefined,ticket.scope); if(!current(ticket))return; const blob = new Blob([JSON.stringify(result)],{type:"application/json"}); const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = `项目簿-${shanghaiDay()}.json`; document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1500); setNotice({ kind: "info", title: "已生成本人数据导出", detail: "文件包含项目状态、任务、历史与文件引用；Library 文件本体仍保留在原位置。" }); }
    catch (error) { if(current(ticket))setNotice({ kind: "error", title: "未能导出数据", detail: errorText(error) }); } finally { if(current(ticket))setBusy(null); }
  }
  async function exportAccountBackup() {
    const ticket=accountEpoch.current.capture();if(!ticket)return;
    setBusy("account-backup");
    try {
      const response=await fetch("/api/account-backup",{credentials:"same-origin",cache:"no-store",headers:{"X-Ledger-Backup":"download","X-Ledger-Account-Scope":ticket.scope}});
      if(!current(ticket))return;
      if(!response.ok)throw new Error(`备份请求失败（${response.status}）。请检查登录状态和数据量；完整备份上限为 128 MB。`);
      if(response.redirected||!response.headers.get("content-type")?.toLowerCase().includes("application/zip"))throw new Error("未收到有效的本人完整备份，请重新登录后重试。");
      const blob=await response.blob();if(blob.size<100||!current(ticket))throw new Error("备份内容不完整，未下载；请重试。");
      if(document.visibilityState!=="visible"||!document.hasFocus())throw new Error("页面已切到后台或失去焦点，备份未下载；请返回并重新核验账号后重试。");
      const url=URL.createObjectURL(blob);const link=document.createElement("a");link.href=url;link.download=`项目簿本人完整备份-${shanghaiDay()}.zip`;document.body.appendChild(link);link.click();link.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1500);
      setNotice({kind:"info",title:"已下载本人完整备份",detail:"ZIP 包含账号快照、原图、Library 文件清单及附件原件。导入时先解压，再选择快照、清单和全部附件。"});
    } catch(error) { if(current(ticket))setNotice({kind:"error",title:"未能下载本人备份",detail:errorText(error)}); }
    finally { if(current(ticket))setBusy(null); }
  }
  async function readBackup(file?: File) {
    const ticket=accountEpoch.current.capture();if (!ticket||!file) return;
    try { const backup = JSON.parse(await file.text()); if(!current(ticket))return; const candidate = backup.data; if (!candidate || !Array.isArray(candidate.projects) || !Array.isArray(candidate.tasks) || !Array.isArray(candidate.documents)) throw new Error("此文件不包含可恢复的项目、任务与文件索引"); setRestoreData(candidate); setRestoreName(file.name); }
    catch (error) { if(current(ticket))setNotice({ kind: "error", title: "无法读取备份", detail: errorText(error) }); }
  }
  async function restoreBackup() { if (!restoreData) return; if (await saveChanges([{ type: "restore", values: { data: restoreData } }], `人工确认恢复备份：${restoreName}；不重放历史提醒`)) setRestoreData(null); }
  async function copyReference(reference: string) { const ticket=accountEpoch.current.capture();if(!ticket)return; try { await navigator.clipboard.writeText(reference); if(!current(ticket))return; setNotice({ kind: "info", title: "Library 引用已复制", detail: "请在本人 Library 中打开；复制引用不会向他人授权。" }); } catch { if(current(ticket))setNotice({ kind: "info", title: "请手动复制以下 Library 引用", detail: reference }); } }
  async function downloadPrivateLibraryFile(reference: string, versionId: string | null) {
    const ticket = accountEpoch.current.capture();
    if (!ticket) return;
    try {
      const query = new URLSearchParams({ library_ref: reference });
      if (versionId) query.set("version_id", versionId);
      const resolvedResponse = await fetch(`/api/account-files/resolve?${query.toString()}`, {
        credentials: "same-origin",
        cache: "no-store",
        headers: { "X-Ledger-Account-Scope": ticket.scope },
      });
      const resolved = await resolvedResponse.json().catch(() => ({})) as {
        files?: Array<{ file_name: string; download_path: string }>;
        message?: string;
      };
      if (!current(ticket)) return;
      if (!resolvedResponse.ok) throw new Error(resolved.message || `文件引用解析失败（${resolvedResponse.status}）。`);
      const file = resolved.files?.[0];
      if (!file?.download_path || !file.file_name) throw new Error("没有找到属于当前账号的文件版本。");
      const response = await fetch(file.download_path, {
        credentials: "same-origin",
        cache: "no-store",
        headers: { "X-Ledger-Account-Scope": ticket.scope },
      });
      if (!current(ticket)) return;
      if (!response.ok || response.headers.get("content-type")?.toLowerCase().startsWith("application/octet-stream") !== true) {
        const payload = await response.json().catch(() => ({})) as { message?: string };
        throw new Error(payload.message || `私有文件下载失败（${response.status}）。`);
      }
      const blob = await response.blob();
      if (!blob.size || !current(ticket)) throw new Error("下载文件为空或登录状态已变化。");
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = file.file_name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      setNotice({ kind: "info", title: "已安全下载私有文件", detail: `${file.file_name} 已从当前账号的私有存储读取并校验。` });
    } catch (error) {
      if (current(ticket)) setNotice({ kind: "error", title: "未能读取此文件版本", detail: errorText(error) });
    }
  }

  const data: LedgerData = state?.data || EMPTY_LEDGER_DATA; const pending = data.pending.filter(item => item.status === "open"); const allTasks = data.tasks;
  const needsCheck = useMemo(() => allTasks.filter(task => task.verification_state === "unverified" && !["done", "cancelled"].includes(task.status)), [allTasks]);
  const selectedDay = dayView === "today" ? calendarDay : shiftDay(calendarDay, 1)!;
  const projectNameById = useMemo(() => new Map(data.projects.map(item => [item.id, item.name] as const)), [data.projects]);
  const statusById = useMemo(() => new Map(allTasks.map(item => [item.id, item.status] as const)), [allTasks]);
  const executionTasks = useMemo(() => allTasks.filter(task => getItemType(task) === "task"), [allTasks]);
  const dayEvents = useMemo(() => allTasks.filter(task => getItemType(task) === "event" && getEventDate(task) === selectedDay), [allTasks, selectedDay]);
  const groups = useMemo<Record<Group, Task[]>>(() => ({
    todo: executionTasks.filter(task => ["todo", "doing", "blocked"].includes(task.status) && task.verification_state !== "unverified" && isVisibleOnDay(task, selectedDay)),
    waiting: executionTasks.filter(task => task.status === "waiting" && task.verification_state !== "unverified" && isVisibleOnDay(task, selectedDay)),
    pending: needsCheck,
    done: executionTasks.filter(task => task.status === "done"),
  }), [executionTasks, needsCheck, selectedDay]);
  const groupDefs = [{ id: "todo" as const, name: dayView === "today" ? "今天要做" : "明天要做", sub: "执行任务 · 未安排日期归今天", icon: ListTodo, count: groups.todo.length }, { id: "waiting" as const, name: "等待别人", sub: "留意反馈与资料", icon: Clock3, count: groups.waiting.length }, { id: "pending" as const, name: "待确认", sub: "把不确定说清楚", icon: CircleHelp, count: pending.length + groups.pending.length }, { id: "done" as const, name: "已完成", sub: "全部完成记录", icon: CircleCheck, count: groups.done.length }];
  const project = data?.projects.find(item => item.id === selectedProject); const detailTask = allTasks.find(task => task.id === taskDetail);
  const returnTask = allTasks.find(task => task.id === taskPath[taskPath.length - 2]);
  const unfinishedDependencies = (task: Partial<Task>) => (task.dependencies || []).filter(id => allTasks.find(item => item.id === id)?.status !== "done");
  const editingBlocked = !!editingTask && unfinishedDependencies(editingTask).length > 0;
  const editingActiveBlocked = !!editingTask && editingBlocked && ["doing", "waiting", "done"].includes(editingTask.status);
  const originalEditingTask = editingTask?.id ? allTasks.find(task => task.id === editingTask.id) : undefined;
  const editingWouldSkipOriginal = !!editingTask && !!originalEditingTask && ["doing", "waiting", "done"].includes(editingTask.status) && unfinishedDependencies(originalEditingTask).length > 0;
  const dependencyCandidates = useMemo(() => editingTask ? allTasks.filter(task => task.id !== editingTask.id && `${task.title} ${projectNameById.get(task.project_id) ?? ""}`.toLowerCase().includes(dependencySearch.trim().toLowerCase())).sort((a, b) => Number(b.project_id === editingTask.project_id) - Number(a.project_id === editingTask.project_id)) : [], [editingTask, allTasks, dependencySearch, projectNameById]);
  function predecessorRow(id: string, from: string) {
    const predecessor = allTasks.find(task => task.id === id);
    return <button type="button" className="dependency-row dependency-link" key={id} aria-label={predecessor ? `查看前序任务：${predecessor.title}` : `前序任务暂不可读取：${id}`} disabled={!predecessor || !!busy} onClick={() => openPredecessor(id, from)}><Link2 size={16} aria-hidden="true" /><span className="dependency-title">{predecessor?.title || id}</span>{predecessor ? <StatusBadge status={predecessor.status} /> : <span className="muted">请刷新后重试</span>}<ChevronRight size={18} aria-hidden="true" /></button>;
  }
  const today = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "long", day: "numeric", weekday: "long" }).format(new Date());
  const filteredTasks = useMemo(() => { const needle = search.toLowerCase(); return groups[group].filter(task => `${task.title} ${task.next_action} ${projectNameById.get(task.project_id) ?? ""}`.toLowerCase().includes(needle)); }, [groups, group, search, projectNameById]);
  const actionable = useMemo(() => groups.todo.filter(task => ["doing", "todo"].includes(task.status) && (task.dependencies || []).every(id => statusById.get(id) === "done")), [groups.todo, statusById]);
  const focusTask = actionable.find(task => task.status === "doing") || actionable[0];
  const filteredProjects = useMemo(() => data.projects.filter(item => `${item.name} ${item.goal}`.toLowerCase().includes(search.toLowerCase())), [data.projects, search]);
  const saving = busy === "save" || busy === "verify" || busy === "undo"; const disconnected = connection !== "connected";
  function taskCard(task: Task, compact = false) {
    const linkedProject = data?.projects.find(p => p.id === task.project_id); const blockedBy = unfinishedDependencies(task).map(id => ({ id, title: allTasks.find(item => item.id === id)?.title || id }));
    return <article className={`task-card ${task.status === "done" ? "task-is-done" : ""} ${compact ? "task-compact" : ""}`} key={task.id}><button className={`task-check ${task.status === "done" ? "is-done" : ""}`} aria-label={task.status === "done" ? `重新打开${task.title}` : `标记${task.title}完成`} title={task.status === "done" ? "重新打开" : blockedBy.length ? "请先完成前序依赖" : "标记完成"} disabled={!!busy || disconnected || (!!blockedBy.length && task.status !== "done")} onClick={() => { void saveChanges([{ type: "update", id: task.id, values: { status: task.status === "done" ? "todo" : "done", ...(getItemType(task) === "event" ? { event_status: task.status === "done" ? "planned" : "completed" } : {}) } }], `人工${task.status === "done" ? "重新打开" : "标记完成"}：${task.title}`); }}>{task.status === "done" && <Check size={13} />}</button><div className="task-body"><div className="task-meta"><button onClick={() => { setSelectedProject(task.project_id); setTab("projects"); }}>{linkedProject?.name || "项目"}</button>{task.parent_id && <span>子任务</span>}{task.verification_state === "unverified" && <span className="verification-tag">状态待核</span>}</div><button className="task-title" onClick={() => setTaskDetail(task.id)}>{task.title}</button><p className="next-action">{task.next_action || (task.status === "done" ? "本步骤已完成，后续事项单独保留。" : "下一步待补充")}</p><div className="task-foot">{getItemType(task) === "event" ? <span className="event-status">{EVENT_STATUS[getEventStatus(task)]}</span> : getItemType(task) === "reference" ? <span className="event-status">参考资料</span> : <StatusBadge status={task.status} />}{getItemType(task) === "task" && !task.planned_date && !task.due_at && <span>未安排日期</span>}{task.waiting_for && <span className="task-person"><span className="person-avatar">{task.waiting_for.slice(0, 1)}</span>等 {task.waiting_for}</span>}{getItemType(task) === "event" ? <>{getEventDate(task) && <span><CalendarDays size={12} />活动日期 {dateText(getEventDate(task)!)}</span>}{getEventStart(task) && <span><CalendarDays size={12} />{task.start_at ? "活动时间" : "旧活动时间"} {dateText(getEventStart(task)!, true)}</span>}</> : <>{task.planned_date && <span><CalendarDays size={12} />计划 {dateText(task.planned_date)}</span>}{task.due_at && <span className={new Date(task.due_at).getTime() < Date.now() && task.status !== "done" ? "text-error" : ""}><CalendarDays size={12} />截止 {dateText(task.due_at, true)}</span>}</>}{task.review_at && <span><Bell size={12} />复查 {dateText(task.review_at, true)}</span>}{blockedBy.length > 0 && <span title={blockedBy.map(item => item?.title).join("、")}><Link2 size={12} />{blockedBy.length} 个前序未完成</span>}</div></div><button className="icon-button task-more" onClick={() => openTaskEditor(task)} aria-label={`编辑${task.title}`} title={getItemType(task) === "event" ? "编辑活动" : getItemType(task) === "reference" ? "编辑资料" : "编辑任务"}><MoreHorizontal size={19} /></button></article>;
  }
  function operationPanel(operation: Receipt) {
    const historicFiles = libraryReferencesIn(operation.changes, operation.before, operation.after);
    return <div className="operation-detail"><p className="operation-original">{operation.raw_text || "人工操作，详见下方变更记录。"}</p><div className="meta-grid"><span>操作编号<strong className="mono">{operation.operation_id}</strong></span><span>提交版本<strong>v{operation.result_version}</strong></span><span>核验状态<strong>{operation.state === "verified" ? "已读回验证" : "待验证"}</strong></span><span>来源编号<strong className="mono">{operation.source_event_id || "人工录入"}</strong></span></div>{operation.undo_of && <p className="muted">这是对 {operation.undo_of} 的反向变更。</p>}{historicFiles.length > 0 && <div className="operation-files"><strong>此历史回执引用的附件</strong>{historicFiles.map((file, index) => <button className="reference-link" key={`${file.library_ref}-${file.version_id}-${index}`} onClick={() => { void downloadPrivateLibraryFile(file.library_ref, file.version_id); }}><ArrowDownToLine size={12} /><span>{file.library_ref}{file.version_id ? ` · ${file.version_id}` : " · 未记录版本"}</span></button>)}</div>}<details><summary>查看本次差异与前后记录</summary><div className="json-grid"><div><span>变更</span><pre>{JSON.stringify(operation.changes, null, 2)}</pre></div><div><span>保存前</span><pre>{operation.before === undefined ? "较早的记录只保留变更明细" : JSON.stringify(operation.before, null, 2)}</pre></div><div><span>保存后</span><pre>{operation.after === undefined ? "较早的记录只保留变更明细" : JSON.stringify(operation.after, null, 2)}</pre></div></div></details><button className="button button-secondary button-small" onClick={() => setUndoTarget(operation)} disabled={!!busy}><Undo2 size={14} />撤销这次应用记录</button></div>;
  }
  function documentCard(document: DocumentRecord) {
    const latest = document.versions.find(version => version.id === document.current_version); const adopted = document.versions.find(version => version.id === document.accepted_version);
    return <article className="document-card" key={document.id}><div className="document-top"><div className="document-icon"><FileText size={22} /></div><div><span className="eyebrow">{data?.projects.find(p => p.id === document.project_id)?.name}</span><h3>{document.filename}</h3></div><button className="icon-button" onClick={() => openFile(document)} aria-label={`为${document.filename}关联新版本`} title="关联新版本"><Plus size={18} /></button></div>{document.task_id && <p className="document-task"><Link2 size={13} />{allTasks.find(task => task.id === document.task_id)?.title || document.task_id}</p>}<div className="version-labels"><span>最新 <strong>{latest ? `v${document.versions.findIndex(version => version.id === latest.id) + 1}` : "待核"}</strong></span><span>正式采用 <strong>{adopted ? `v${document.versions.findIndex(version => version.id === adopted.id) + 1}` : "未指定"}</strong></span></div><details className="document-versions"><summary>{document.versions.length} 个版本 <ChevronDown size={14} /></summary>{[...document.versions].reverse().map(version => <div className="version-row" key={version.id}><div><strong>v{document.versions.findIndex(item => item.id === version.id) + 1}</strong><span>{dateText(version.created_at, true)}</span>{version.id === document.accepted_version && <span className="adopted-tag">正式采用</span>}</div><p>{version.summary || "未填写修改摘要"}</p><button className="reference-link" onClick={() => { void copyReference(version.library_ref); }}><Copy size={12} /><span>{version.library_ref}</span></button><button className="text-button" disabled={!!busy || disconnected} onClick={() => { void downloadPrivateLibraryFile(version.library_ref, version.id); }}><ArrowDownToLine size={12} />下载原文件</button>{version.id !== document.accepted_version && <button className="text-button" disabled={!!busy || disconnected} onClick={() => { void saveChanges([{ type: "document", id: document.id, values: { accepted_version: version.id } }], `将 ${document.filename} 的 ${version.id} 标为正式采用`); }}>标为正式采用</button>}</div>)}</details></article>;
  }

  const verifyingAccount = (connection === "loading" || accountRevalidationRequired) && !!state;
  return <><div hidden={verifyingAccount}><NoticeContext.Provider value={notice}><div className="app-shell">
    <a className="skip-link" href="#main-content">跳到主内容</a>
    <aside className="sidebar"><button className="brand" onClick={() => { setTab("today"); setSelectedProject(undefined); }}><span className="brand-mark"><BookOpen size={21} strokeWidth={1.7} /></span><span>项目簿<small>口述记录 · 进展有据</small></span></button><div className="workspace-label"><span className="workspace-avatar">我</span><div><strong>我的工作空间</strong><span><LockKeyhole size={10} />仅本人可访问</span></div><ChevronDown size={13} /></div><nav aria-label="主导航">{NAV.map(item => <button key={item.id} className={`nav-item ${tab === item.id ? "active" : ""}`} onClick={() => { setTab(item.id); setSearch(""); }}><item.icon size={18} strokeWidth={1.7} /><span>{LABELS[item.id]}</span>{item.id === "pending" && pending.length > 0 && <span className="nav-count">{pending.length}</span>}</button>)}</nav><div className="sidebar-projects"><div className="sidebar-heading">正在推进<span>{data?.projects.filter(item => item.status !== "archived").length || 0}</span></div>{data?.projects.filter(item => item.status !== "archived").slice(0, 6).map((item, index) => <button key={item.id} className={`sidebar-project ${selectedProject === item.id && tab === "projects" ? "selected" : ""}`} onClick={() => { setSelectedProject(item.id); setTab("projects"); }}><span className={`project-dot dot-${index % 4}`} /><span>{item.name}</span></button>)}</div><div className="sidebar-bottom"><button className={`nav-item ${tab === "history" ? "active" : ""}`} onClick={() => setTab("history")}><History size={18} strokeWidth={1.7} /><span>操作历史</span></button><div className="sidebar-note"><ShieldCheck size={17} /><div>正式状态保存在应用<p>每一次更新，都可以追溯。</p></div></div><div className="user-profile"><span className="user-avatar">{state?.identity?.displayName?.slice(0, 1) || "我"}</span><span>{state?.identity?.displayName || "本人空间"}<small>个人项目管理</small></span><LockKeyhole size={13} /></div></div></aside>
    <div className="main-shell"><header className="topbar"><div className="breadcrumb"><span>我的工作空间</span><ChevronRight size={13} /><strong>{LABELS[tab]}</strong></div><div className="topbar-actions"><div className={`connection-indicator ${connection}`}><span />{connection === "connected" ? "已连接" : connection === "loading" ? "正在连接" : connection === "offline" ? "离线" : connection === "unauthorized" ? "需要本人登录" : connection === "forbidden" ? "无访问权限" : "未同步"}</div><button className="icon-button" onClick={() => { void loadState().catch(() => {}); }} title="刷新正式记录" aria-label="刷新正式记录" disabled={!!busy}><RefreshCw size={16} className={connection === "loading" ? "spin" : ""} /></button><span className="topbar-divider" /><span className="private-label"><LockKeyhole size={12} />本人私有</span></div></header>
    <main id="main-content" className="main-content">
      {state && (!state.initialized || tab === "settings") && <section className="settings-card data-settings import-launcher"><div className="section-title"><h2><ShieldCheck size={18} />完整备份迁入</h2><span className="small-label">本人登录后可用</span></div><p className="form-help">选择账号快照及可选附件清单，先核验数据、原图和目标账号，再由你确认迁入。</p><button className="button button-secondary button-small" onClick={() => setShowAccountImport(true)} disabled={!!busy || disconnected}><FileUp size={14} />选择私密备份</button></section>}
      {state && tab === "settings" && <LedgerSharingPanel key={state.identity.draftScope} scope={state.identity.draftScope} />}
      {notice && <div className={`notice notice-${notice.kind}`} role={notice.kind === "error" ? "alert" : "status"}><div>{notice.kind === "success" ? <CircleCheck size={19} /> : notice.kind === "error" ? <CircleAlert size={19} /> : notice.kind === "warning" ? <CircleHelp size={19} /> : <RefreshCw size={19} className={saving ? "spin" : ""} />}</div><div><strong>{notice.title}</strong>{notice.detail && <p>{notice.detail}</p>}</div><button className="icon-button" onClick={() => setNotice(null)} aria-label="收起提示"><X size={15} /></button></div>}
      {connection === "unauthorized" || connection === "forbidden" ? <div className="access-panel"><div className="empty-icon"><LockKeyhole size={26} /></div><span className="eyebrow">本人私有工作空间</span><h1>{connection === "forbidden" ? "此工作空间仅属于本人" : "请重新验证登录"}</h1><p>{connection === "forbidden" ? "当前身份没有读取此工作空间的权限。请确认登录账号。" : "需要验证本人身份后，才能读取和修改正式记录。请重新登录后再试。"}</p>{connection === "unauthorized" ? <button className="button button-primary" onClick={onSessionExpired}><LockKeyhole size={15} />返回登录</button> : <button className="button button-primary" onClick={() => { void loadState().catch(() => {}); }}><RefreshCw size={15} />重新验证访问</button>}<small>不会要求在本页填写或保存任何密钥。</small></div> : !state && connection === "loading" ? <div className="loading-layout" aria-label="正在读取项目"><div className="skeleton skeleton-title" /><div className="skeleton skeleton-subtitle" /><div className="skeleton skeleton-input" /><div className="loading-cards">{[1, 2, 3, 4].map(id => <div key={id} className="skeleton skeleton-card" />)}</div><p>正在读取本人正式记录…</p></div> : !state ? <Empty icon={<Unplug />} title="暂时还没有读到正式记录">请检查连接后刷新。应用不会用本地示例代替正式状态。</Empty> : !state.initialized ? <div className="onboarding"><span className="onboarding-icon"><BookOpen size={35} strokeWidth={1.4} /></span><span className="eyebrow">从一条真实进展开始</span><h1>让手头的事，都有着落。</h1><p>创建你的个人空间，随后添加项目和进展。</p><button className="button button-primary" onClick={() => { void initialize(); }} disabled={!!busy || disconnected}>{busy === "initialize" ? <LoaderCircle className="spin" size={16} /> : <ArrowRight size={16} />}创建我的空间</button><small><LockKeyhole size={12} />仅保存到本人应用，不向外发送。</small></div> : <ErrorBoundary FallbackComponent={ViewFallback} resetKey={`${tab}:${taskDetail ?? ""}`}><>
      {pendingRequest && <section className="pending-submission"><div className="section-title"><h3><CloudOff size={17} />上一次提交尚待核对</h3><span className="status-badge status-blocked">未确认成功</span></div><p>草稿和原操作编号都已保留。先查原编号，避免重复创建。</p><code>{pendingRequest.operation_id}</code><div className="button-row"><button className="button button-secondary button-small" onClick={() => { void lookupPending(); }} disabled={!!busy}><Search size={14} />查询原操作</button><button className="button button-secondary button-small" onClick={() => { void submitOperation(pendingRequest); }} disabled={!!busy || disconnected || !!conflict || imageDraftBlocksWrites}><RefreshCw size={14} />同一编号安全重试</button>{!conflict && <button className="text-button" onClick={() => { void rebase(); }} disabled={!!busy}>读取最新并重新编辑</button>}</div></section>}
      {conflict && <section className="conflict-panel"><h3><CircleAlert size={18} />本次草稿与正式记录版本不同</h3><div className="conflict-versions"><span>本次基于<strong>v{conflict.expected}</strong></span><ArrowRight size={17} /><span>当前正式版本<strong>v{conflict.current}</strong></span></div><p>{conflict.details}</p><p>没有用旧草稿覆盖最新状态。重新载入后，需核对并再次预览。</p><button className="button button-secondary button-small" onClick={() => { void rebase(); }}>读取最新版本，再预览<ArrowRight size={14} /></button></section>}
      {tab === "today" && <>
        <div className="page-heading"><div><div className="date-line"><span>{today}</span><span>Asia/Shanghai</span></div><h1>今天，推进一件件。</h1><p>说下进展，留住下一步。</p></div><button className="button button-secondary new-task" onClick={() => newTask()} disabled={!!busy || disconnected || !data.projects.length} title={data.projects.length ? "新建任务" : "请先在「项目」里创建一个项目"}><Plus size={15} />新建任务</button></div>
        <div className="day-scope"><div role="group" aria-label="按日期查看事项"><button type="button" aria-pressed={dayView === "today"} onClick={() => setDayView("today")}>今天</button><button type="button" aria-pressed={dayView === "tomorrow"} onClick={() => setDayView("tomorrow")}>明天</button></div><span>{selectedDay} · Asia/Shanghai</span></div><div className="daily-intake-grid">
          <section className="capture-panel" aria-label="今天任务录入">
            <div className="capture-title">
              <div><span className="capture-symbol"><Mic size={21} /></span><h2>按住说话，整理后加入今天</h2></div>
              <button type="button" className="capture-text-toggle" aria-expanded={showTextEntry} onClick={() => setShowTextEntry(value => !value)} disabled={!!busy || voiceBusy}>
                <MessageSquareText size={15} />{showTextEntry ? "收起文字输入" : "文字输入"}
              </button>
            </div>
            <VoiceTaskCapture
              key={`voice-${draftScope ?? "unavailable"}`}
              scope={draftScope!}
              projects={data.projects}
              revision={state.revision}
              disabled={!!busy || !!pendingRequest || disconnected || imageDraftBlocksWrites}
              onConfirm={(changes, rawText, baseVersion) => saveChanges(changes, rawText, baseVersion)}
              onBusyChange={setVoiceBusy}
              onSessionExpired={onSessionExpired}
            />
            {showTextEntry && <div className="capture-text-entry">
              <span className="simulation-tag">文字录入 · 先预览再确认</span>
              <label className="sr-only" htmlFor="spoken-input">粘贴口述转写或输入任务更新</label>
              <textarea id="spoken-input" ref={inputRef} value={draftReadyScope === draftScope ? text : ""} onChange={event => changeText(event.target.value)} placeholder="例如：完成设计初稿，等待反馈。" rows={3} disabled={!!pendingRequest || !!busy || !draftScope || draftReadyScope !== draftScope} />
              <div className="capture-bottom"><span className="mic-note">文字录入 · 先预览再确认</span><button className="button button-primary" onClick={() => { void parseText(); }} disabled={!text.trim() || !!busy || disconnected || !!pendingRequest || imageDraftBlocksWrites || !draftScope || draftReadyScope !== draftScope}>{busy === "preview" ? <LoaderCircle size={18} className="spin" /> : <ArrowRight size={18} />}预览变更</button></div>
              <div className="capture-hint"><ShieldCheck size={16} />只有确认后的变更才进入原有保存与读回核验流程。</div>
            </div>}
            <ImageIntake key={`image-${draftScope ?? "unavailable"}`} accountScope={draftScope!} projects={data.projects} tasks={allTasks} revision={state.revision} disabled={!!busy || !!pendingRequest || disconnected} onSaved={id => { const ticket = accountEpoch.current.capture(); return current(ticket) ? verifyOperation(id, undefined, ticket, false) : Promise.resolve(false); }} onPendingChange={updateImagePending} onOpenTask={id => setTaskDetail(id)} />
          </section>
          <aside className="focus-panel" aria-label="当前可推进的任务">
            <div className="focus-heading"><span><span className="focus-pulse" />{focusTask?.status === "doing" ? "正在推进" : "从这一步开始"}</span><ArrowRight size={21} /></div>
            {focusTask ? <><span className="focus-project">{data.projects.find(item => item.id === focusTask.project_id)?.name}</span><h2>{focusTask.title}</h2><p>{focusTask.next_action || "打开任务，补充清楚的下一步。"}</p><button className="focus-action" onClick={() => setTaskDetail(focusTask.id)}>查看这一步<ArrowRight size={18} /></button></> : <><h2>每件事，都有下一步。</h2><p>查看项目中的等待与依赖，或记下新的进展。</p><button className="focus-action" onClick={() => setTab("projects")}>查看项目<ArrowRight size={18} /></button></>}
          </aside>
        </div>
        {preview && <section className="preview-panel"><div className="section-title"><h3>核对本次变更</h3><span className="muted">基于正式版本 v{preview.base_version}</span></div><p className="preview-summary">{preview.summary}</p>{preview.changes.length ? <div className="change-list">{preview.changes.map((change, index) => { const existing = data?.tasks.find(task => task.id === change.id); return <div className="change-item" key={`${change.id || change.type}-${index}`}><span className={`change-type change-${change.type}`}>{CHANGE_LABELS[change.type]}</span><div><strong>{String(change.values.title || existing?.title || change.values.filename || change.values.question || (change.type === "settings" ? "提醒设置" : change.id || "记录"))}</strong><dl>{Object.entries(change.values).filter(([key]) => !["id", "title", "filename", "updated_at", "completed_at"].includes(key)).map(([key, value]) => <div key={key}><dt>{FIELD_NAMES[key] || key}</dt><dd>{existing && key in existing && <span className="before-value">{fieldValue(key, existing[key as keyof Task], data)}<ArrowRight size={11} /></span>}{fieldValue(key, value, data)}</dd></div>)}</dl></div></div>; })}</div> : <div className="no-changes"><CheckCheck size={19} />{preview.questions?.length ? "尚未生成可保存变更，请先核对待确认内容。" : "与现有记录一致，没有需要重复新增的任务。"}</div>}{preview.questions?.length > 0 && <div className="preview-questions"><h4><CircleHelp size={15} />这些内容仍待确认</h4>{preview.questions.map((question, index) => <p key={typeof question === "string" ? index : question.id || index}>{typeof question === "string" ? question : question.question}</p>)}<span>未确认内容不会作为已核实事实保存。可以修改原话后重新预览。</span></div>}<div className="preview-footer"><span><LockKeyhole size={12} />本期由你点击确认保存</span><div className="button-row"><button className="button button-ghost button-small" onClick={() => setPreview(null)}>返回修改</button><button className="button button-primary button-small" onClick={() => { void savePreview(); }} disabled={!preview.changes.length || !!busy || disconnected}><Check size={14} />{preview.questions?.length ? "确认保存明确部分" : "确认并保存"}</button></div></div></section>}
        {receipt && <section className={`receipt-panel ${receipt.state === "verified" ? "receipt-verified" : "receipt-unverified"}`}><div className="section-title"><h3>{receipt.state === "verified" ? <CircleCheck size={18} /> : <Clock3 size={18} />}{receipt.state === "verified" ? "本次更新已读回验证" : "本次更新待验证"}</h3><button className="icon-button" aria-label="收起本次回执" onClick={() => setReceipt(null)}><X size={15} /></button></div><p><span className="mono">{receipt.operation_id}</span><span>版本 v{receipt.result_version}</span>{receipt.duplicate && <span>幂等返回 · 无重复插入</span>}</p><div className="button-row"><button className="text-button" onClick={() => { setExpandedOperation(receipt.operation_id); setTab("history"); }}>查看完整回执<ArrowRight size={12} /></button>{receipt.state === "verified" ? <button className="text-button" onClick={() => setUndoTarget(receipt)}><Undo2 size={12} />撤销</button> : <button className="text-button" onClick={() => { void lookupPending(); }}>再次核验</button>}</div></section>}
        <section className="scheduled-events" aria-label={dayView === "today" ? "今天的活动" : "明天的活动"}><div className="section-title"><h2><CalendarDays size={20} />{dayView === "today" ? "今天的活动" : "明天的活动"}</h2><span className="count-label">{dayEvents.length} 项 · 按活动日归属</span></div>{dayEvents.length ? <div className="event-list">{dayEvents.map(event => <button type="button" className="event-card" key={event.id} aria-label={`查看活动：${event.title}`} onClick={() => setTaskDetail(event.id)}><div className="event-card-top"><span>{getEventStart(event) ? dateText(getEventStart(event)!, true) : "开始时间待确认"}</span><span className="event-status">{EVENT_STATUS[getEventStatus(event)]}</span></div><strong>{event.title}</strong><p>{event.location || event.next_action.match(/地点[：:]\s*([^。；]+)/)?.[1] || "地点待确认"}</p><span className="event-next">{event.next_action}</span><span className="event-open">查看活动详情<ChevronRight size={16} /></span></button>)}</div> : <p className="quiet-empty">{dayView === "today" ? "今天" : "明天"}暂无已登记活动。已预约活动与执行任务分别显示。</p>}</section>
        <section className="overview-grid" aria-label="任务分类">{groupDefs.map(item => <button className={`overview-item ${group === item.id ? "selected" : ""}`} key={item.id} onClick={() => setGroup(item.id)}><div><item.icon size={18} strokeWidth={1.6} /><span>{item.name}</span><strong>{item.count.toString().padStart(2, "0")}</strong></div><small>{item.sub}</small></button>)}</section>
        <section className="tasks-section"><div className="section-title task-section-title"><div><h2>{groupDefs.find(item => item.id === group)?.name}</h2><span className="count-label">{group === "pending" ? pending.length + filteredTasks.length : filteredTasks.length} 项</span></div><div className="section-actions"><div className="task-search"><Search size={14} /><input aria-label="搜索当前任务" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索任务" /></div><button className="icon-button" title="查看所有项目" aria-label="查看所有项目" onClick={() => setTab("projects")}><SlidersHorizontal size={16} /></button></div></div>{group === "pending" && pending.map(item => <div className="pending-card" key={item.id}><span className="pending-question-icon"><CircleHelp size={19} /></span><div><span className="eyebrow">需要你确认</span><h3>{item.question}</h3></div><button className="button button-secondary button-small" onClick={() => { setPendingTarget(item); setPendingAnswer(""); }}>去确认<ArrowRight size={13} /></button></div>)}<div className="task-list">{filteredTasks.map(task => taskCard(task))}</div>{!filteredTasks.length && (group !== "pending" || !pending.length) && <Empty icon={group === "done" ? <CircleCheck /> : group === "waiting" ? <Clock3 /> : <ListTodo />} title={search ? "没有找到匹配的任务" : group === "done" ? "每一个完成，都会留在这里" : group === "waiting" ? "暂时没有等待反馈的事项" : group === "pending" ? "目前没有待确认内容" : "这一组任务已处理完"}>{search ? "试着换一个关键词。" : "新进展可以直接在上方录入。"}</Empty>}<div className="list-footnote"><ShieldCheck size={12} />完成的是这一步，后续反馈与交付会独立保留。</div></section>
        <section className="today-footer"><div><span className="footer-mark"><BookOpen size={18} strokeWidth={1.5} /></span><div><strong>事情一件件做，进展一条条记。</strong><p>这里是唯一正式状态库，聊天理解不等于应用已保存。</p></div></div><button className="text-button" onClick={() => setTab("history")}>查看操作历史<ArrowRight size={13} /></button></section>
      </>}
      {tab === "calendar" && <CalendarView data={calendar} loading={calendarLoading} error={calendarError} stale={connection !== "connected" || (!!calendar && calendar.revision !== state.revision)} onRefresh={() => { void Promise.allSettled([loadState(true), loadCalendar()]); }} onTaskOpen={id => setTaskDetail(id)} onProjectOpen={id => { setSelectedProject(id); setTab("projects"); }} onEditProject={id => { const current = data.projects.find(item => item.id === id); if (current && !busy && !disconnected) editProject(current); }} />}
      {tab === "projects" && <>
        <div className="page-heading"><div><span className="eyebrow">项目与下一步</span><h1>{project ? project.name : "让每个项目，都有脉络。"}</h1><p>{project ? project.goal : "任务、依赖、等待和成果，收在同一个地方。"}</p></div>{project ? <div className="button-row"><button className="button button-secondary button-small" onClick={() => { setSelectedProject(undefined); setSearch(""); }}><ArrowLeft size={14} />全部项目</button><button className="icon-button" aria-label="编辑项目" title="编辑项目" onClick={() => editProject(project)}><Settings2 size={17} /></button></div> : <button className="button button-primary" onClick={() => editProject()} disabled={!!busy || disconnected}><Plus size={15} />新建项目</button>}</div>
        {project ? <><div className="project-summary"><div><span className="eyebrow">项目状态</span><strong>{({ active: "正在推进", paused: "已暂停", archived: "已归档" })[project.status] || project.status}</strong></div><div><span className="eyebrow">任务完成</span><strong>{allTasks.filter(task => task.project_id === project.id && task.status === "done").length} / {allTasks.filter(task => task.project_id === project.id).length}</strong></div><div><span className="eyebrow">等待后续</span><strong>{allTasks.filter(task => task.project_id === project.id && task.status === "waiting").length} 项</strong></div><div><span className="eyebrow">外部执行入口</span>{project.external_links?.length ? project.external_links.map((link, index) => { const url = typeof link === "string" ? link : link.url; return /^(https:\/\/|codex:\/\/)/i.test(url) ? <a href={url} key={index} target="_blank" rel="noreferrer">{typeof link === "string" ? "打开已记录入口" : link.label || "打开已记录入口"}<ArrowRight size={12} /></a> : <span key={index}>入口引用待核实</span>; }) : <span>未关联经核实的入口</span>}</div></div>{/选题/.test(project.name) && <div className="inline-note"><CircleHelp size={16} />执行由用户已有 Codex 对话负责。本应用只记录进展与成果，状态未核实时保留待核。</div>}<section className="tasks-section"><div className="section-title"><h2>项目任务</h2><button className="button button-secondary button-small" onClick={() => newTask(project.id)} disabled={!!busy || disconnected}><Plus size={14} />添加任务</button></div><div className="task-list">{allTasks.filter(task => task.project_id === project.id).map(task => taskCard(task, true))}</div></section><section className="project-files"><div className="section-title"><h2>项目成果</h2><button className="text-button" onClick={() => openFile()}><Plus size={13} />关联 Library 文件</button></div><div className="documents-grid">{data.documents.filter(document => document.project_id === project.id).map(document => documentCard(document))}</div>{!data.documents.some(document => document.project_id === project.id) && <div className="quiet-empty"><FileText size={18} />此项目尚未关联成果文件。保留 Library 来源与历史版本。</div>}</section><section className="project-timeline"><div className="section-title"><h2>进展时间线</h2><History size={17} /></div>{historyLoading ? <p className="muted">正在读取操作历史…</p> : historyError ? <p className="text-error">{historyError}</p> : <div className="timeline-list">{history.filter(operation => JSON.stringify(operation.changes).includes(project.id) || (operation.changes || []).some(change => allTasks.some(task => task.project_id === project.id && task.id === change.id))).slice(0, 10).map(operation => <div className="timeline-item" key={operation.operation_id}><span className="timeline-marker" /><time>{dateText(operation.occurred_at || operation.created_at, true)}</time><strong>{operation.raw_text || `保存 ${operation.changes?.length || 0} 项变更`}</strong><button className="text-button" onClick={() => { setExpandedOperation(operation.operation_id); setTab("history"); }}>v{operation.result_version} · 查看回执<ArrowRight size={11} /></button></div>)}</div>}</section></> : <><div className="toolbar"><div className="search-field"><Search size={16} /><input aria-label="搜索项目" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索项目名称或目标" /></div><span className="muted">{filteredProjects.length} 个项目</span></div><div className="projects-grid">{filteredProjects.map((item, index) => { const tasks = allTasks.filter(task => task.project_id === item.id); const complete = tasks.filter(task => task.status === "done").length; return <button className="project-card" key={item.id} onClick={() => setSelectedProject(item.id)}><div className="project-card-top"><span className={`project-card-icon dot-${index % 4}`}><FolderClosed size={22} strokeWidth={1.6} /></span><ChevronRight size={17} /></div><h2>{item.name}</h2><p>{item.goal || "目标待补充"}</p><div className="project-card-bottom"><span>{complete} / {tasks.length} 步完成</span><span>{tasks.some(task => task.verification_state === "unverified") ? "状态待核" : tasks.some(task => task.status === "waiting") ? "有等待事项" : "正在推进"}</span></div><div className="project-progress" aria-label={`完成 ${complete} 项，共 ${tasks.length} 项`}><span style={{ width: `${tasks.length ? complete / tasks.length * 100 : 0}%` }} /></div></button>; })}</div></>}
      </>}
      {tab === "pending" && <><div className="page-heading"><div><span className="eyebrow">先明确，再推进</span><h1>把不确定，留在这里。</h1><p>只确认需要你判断的内容，其他明确事项继续推进。</p></div><span className="heading-count">{pending.length + needsCheck.length}<small>项待确认</small></span></div>{pendingRequest && <div className="inline-note"><CloudOff size={17} />还有一条提交结果待核验。<button className="text-button" onClick={() => setTab("today")}>返回查询原操作<ArrowRight size={12} /></button></div>}<div className="pending-list">{pending.map(item => <article className="pending-card" key={item.id}><span className="pending-question-icon"><CircleHelp size={21} /></span><div><span className="eyebrow">需要你确认</span><h3>{item.question}</h3>{!!item.context && <p>{typeof item.context === "string" ? item.context : "相关来源与判断依据保留在正式记录中。"}</p>}<span className="mono muted">{item.id}</span></div><button className="button button-secondary button-small" onClick={() => { setPendingTarget(item); setPendingAnswer(""); }}>确认或补充<ArrowRight size={13} /></button></article>)}</div>{needsCheck.length > 0 && <section className="tasks-section"><div className="section-title"><h2>执行状态待核实</h2><span className="muted">未核实进度不会当作已完成</span></div><div className="task-list">{needsCheck.map(task => taskCard(task))}</div></section>}{!pending.length && !needsCheck.length && <Empty icon={<CircleCheck />} title="需要确认的事都清楚了">后续遇到人名、日期或匹配歧义，会集中放在这里。</Empty>}</>}
      {tab === "files" && <><div className="page-heading"><div><span className="eyebrow">结果与版本</span><h1>做过的成果，找得到。</h1><p>最新上传和正式采用分别记录，历史版本一直保留。</p></div><button className="button button-primary" onClick={() => openFile()} disabled={!!busy || disconnected}><Plus size={15} />关联成果文件</button></div><div className="toolbar"><label className="select-filter"><FolderClosed size={15} /><select aria-label="按项目筛选文件" value={fileFilter} onChange={event => setFileFilter(event.target.value)}><option value="">全部项目</option>{data.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><span className="muted">{data.documents.filter(document => !fileFilter || document.project_id === fileFilter).length} 份文件</span></div><div className="inline-note"><LockKeyhole size={16} />文件保留在本人 Library；这里关联引用、对应任务和版本，不生成公开分享链接。</div><div className="documents-grid">{data.documents.filter(document => !fileFilter || document.project_id === fileFilter).map(document => documentCard(document))}</div>{!data.documents.filter(document => !fileFilter || document.project_id === fileFilter).length && <Empty icon={<FileText />} title="给成果留一个固定位置">关联 Library 文件引用，下一次就能从项目里找到这一版。</Empty>}</>}
      {tab === "settings" && <><div className="page-heading"><div><span className="eyebrow">按自己的节奏</span><h1>让提醒，恰到好处。</h1><p>提醒配置、渠道能力与实际送达分别记录。</p></div></div><div className="settings-grid"><form className="settings-card" onSubmit={event => { void saveSettings(event); }}><div className="section-title"><h2><Bell size={18} />提醒偏好</h2><span className="small-label">当前仅保存配置</span></div><label className="form-label">用户时区<input value="Asia/Shanghai（UTC+8）" readOnly /></label><div className="form-two-col"><label className="form-label">工作开始<input type="time" value={settings.workStart} onChange={event => editSettings({ workStart: event.target.value })} required /></label><label className="form-label">工作结束<input type="time" value={settings.workEnd} onChange={event => editSettings({ workEnd: event.target.value })} min={settings.workStart} required /></label></div><label className="form-label">整点提醒节奏<select value={settings.intervalHours} onChange={event => editSettings({ intervalHours: Number(event.target.value) })}><option value={2}>每 2 小时整点</option></select></label><label className="switch-row"><div><strong>保存网页内提醒启用偏好</strong><p>配置不代表已经派发提醒</p></div><input type="checkbox" role="switch" checked={settings.enabled} onChange={event => editSettings({ enabled: event.target.checked })} /></label><p className="form-help">当前版本仅支持每 2 小时整点。工作时段外保持安静。当前没有后台推送，网页关闭后无法提醒；已有外部提醒不会被修改或重复创建。</p><button className="button button-primary" type="submit" disabled={!!busy || disconnected}><Check size={14} />保存提醒配置</button></form><div className="settings-card channel-card"><div className="section-title"><h2>渠道与送达</h2><ShieldCheck size={17} /></div><div className="channel-row"><span className="channel-icon"><BookOpen size={19} /></span><div><strong>应用页面</strong><p>可在网页打开时展示</p></div><span className="small-label">页面内可用</span></div><div className="channel-row"><span className="channel-icon muted"><Bell size={19} /></span><div><strong>外部通知</strong><p>需本人另行授权渠道</p></div><span className="small-label amber-label">待授权</span></div><div className="delivery-count"><div><strong>{data.reminderLog.filter(item => item.state === "delivered" || item.state === "sent").length}</strong><span>有记录的已送达</span></div><div><strong>{data.reminderLog.filter(item => item.state === "pending").length}</strong><span>等待派发</span></div></div><div className="inline-note"><CircleHelp size={15} />本页不请求麦克风或浏览器通知权限。网页直接录音尚未启用。</div></div></div><section className="settings-card data-settings"><div className="section-title"><h2><ShieldCheck size={18} />访问与数据</h2><span className="small-label">本人私有</span></div><div className="data-setting-row"><div><strong>当前账号</strong><p>{state.identity.displayName}</p></div><span className="small-label">退出请使用页面顶部按钮</span></div><div className="data-setting-row"><div><strong>正式记录与可追溯历史</strong><p>服务端是唯一正式状态库。本机仅保留未提交草稿。</p></div><span>当前版本 v{state.revision}</span></div><div className="data-setting-row"><div><strong>导出本人数据</strong><p>包含项目、任务、事件日志与文件版本引用。</p></div><button className="button button-secondary button-small" onClick={() => { void exportData(); }} disabled={!!busy || disconnected}><ArrowDownToLine size={14} />导出 JSON</button></div><div className="data-setting-row"><div><strong>备份本人记录</strong><p>含本人全部操作历史和图片原图；原始内容上限 12 MB。Library 文件本体不包含在内，备份可用于离线恢复。</p></div><button className="button button-secondary button-small" onClick={() => { void exportAccountBackup(); }} disabled={!!busy || disconnected}><ArrowDownToLine size={14} />下载本人备份</button></div><div className="data-setting-row"><div><strong>恢复已导出的备份</strong><p>仅支持上方“导出 JSON”的格式；先预览再确认，不会重放历史提醒。本人完整备份请用于离线恢复。</p></div><label className="button button-secondary button-small">选择备份<input className="sr-only" type="file" accept="application/json,.json" onChange={event => { void readBackup(event.target.files?.[0]); event.target.value = ""; }} disabled={!!busy || disconnected} /></label></div><div className="data-setting-row"><div><strong>操作历史与撤销</strong><p>核对每次提交、前后差异和读回结果。</p></div><button className="text-button" onClick={() => setTab("history")}>查看历史<ArrowRight size={13} /></button></div></section></>}
      {tab === "history" && <><div className="page-heading"><div><span className="eyebrow">每一条更新，都有来处</span><h1>有记录，也有回执。</h1><p>保留原话、前后差异与版本。撤销会生成新的反向操作。</p></div><button className="button button-secondary" onClick={() => { void loadHistory(); }} disabled={historyLoading}><RefreshCw size={14} className={historyLoading ? "spin" : ""} />刷新记录</button></div>{historyLoading && !history.length ? <Empty icon={<LoaderCircle className="spin" />} title="正在读取操作历史" /> : historyError ? <Empty icon={<CloudOff />} title="暂时无法读取操作历史">{historyError}</Empty> : !history.length ? <Empty icon={<History />} title="第一条进展，会从这里开始">保存一条任务更新后，就能查看回执与版本。</Empty> : <div className="history-list">{history.map(operation => <article className="history-card" key={operation.operation_id}><button className="history-card-head" onClick={() => { setExpandedOperation(expandedOperation === operation.operation_id ? undefined : operation.operation_id); if (expandedOperation !== operation.operation_id) void refreshHistoryReceipt(operation.operation_id); }}><span className={`history-state ${operation.state === "verified" ? "is-verified" : ""}`}>{operation.undo_of ? <Undo2 size={18} /> : operation.state === "verified" ? <CheckCheck size={18} /> : <Clock3 size={18} />}</span><div><strong>{operation.raw_text || `${operation.undo_of ? "撤销" : "保存"} ${operation.changes?.length || 0} 项变更`}</strong><p><span>{dateText(operation.occurred_at || operation.created_at, true)}</span><span>v{operation.result_version}</span><span>{operation.state === "verified" ? "已读回验证" : "待验证"}</span>{operation.duplicate && <span>返回原操作</span>}</p></div><ChevronDown size={16} className={expandedOperation === operation.operation_id ? "rotated" : ""} /></button>{expandedOperation === operation.operation_id && operationPanel(operation)}</article>)}</div>}</>}
      </></ErrorBoundary>}
      {state && state.initialized && <div className="sync-footer"><span>{connection === "connected" ? <ShieldCheck size={11} /> : <CloudOff size={11} />}{connection === "connected" ? `正式状态 v${state.revision} · 最近读回 ${dateText(syncAt, true)}` : "当前展示上次读回记录，可能不是最新状态"}</span><span>Asia/Shanghai</span></div>}
    </main></div>
    <nav className="mobile-nav" aria-label="手机导航">{NAV.map(item => <button key={item.id} className={tab === item.id ? "active" : ""} onClick={() => { setTab(item.id); setSearch(""); }}><item.icon size={20} strokeWidth={1.7} /><span>{item.id === "files" ? "文件" : LABELS[item.id]}</span>{item.id === "pending" && pending.length > 0 && <i>{pending.length}</i>}</button>)}</nav>
    {editingTask && data && <Modal title={editingTask.id ? "更新任务" : "新建任务"} subtitle="保存前请核对，未提供的期限可以留空。" onClose={() => { if (!saving) closeTaskEditor(); }}><form className="editor-form" onSubmit={event => { void saveTask(event); }}><label className="form-label">任务名称<input autoFocus value={editingTask.title} onChange={event => setEditingTask({ ...editingTask, title: event.target.value })} required maxLength={300} placeholder="一件具体要做的事" /></label><div className="form-two-col"><label className="form-label">所属项目<select disabled={!!editingTask.id} value={editingTask.project_id} onChange={event => setEditingTask({ ...editingTask, project_id: event.target.value, parent_id: "", dependencies: [] })} required>{data.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><label className="form-label">业务状态<select value={editingTask.status} onChange={event => setEditingTask({ ...editingTask, status: event.target.value as TaskStatus })}>{Object.entries(STATUS).map(([value, label]) => <option value={value} key={value} disabled={editingBlocked && ["doing", "waiting", "done"].includes(value)}>{label}</option>)}</select></label></div><label className="form-label">下一步<textarea aria-label="下一步" value={editingTask.next_action} onChange={event => setEditingTask({ ...editingTask, next_action: event.target.value })} rows={2} placeholder="下一步由谁做什么" /></label>{editingTask.status === "waiting" && <div className="form-two-col"><label className="form-label">等待对象<input value={editingTask.waiting_for || ""} onChange={event => setEditingTask({ ...editingTask, waiting_for: event.target.value })} placeholder="未核实的人名按原话保留" /></label><label className="form-label">等待的结果<input value={editingTask.expected_result || ""} onChange={event => setEditingTask({ ...editingTask, expected_result: event.target.value })} placeholder="例如：试跑反馈" /></label></div>}<div className="form-two-col"><label className="form-label">计划日期 · 可留空<input type="date" value={editingTask.planned_date?.slice(0, 10) || ""} onChange={event => setEditingTask({ ...editingTask, planned_date: event.target.value })} /></label><label className="form-label">截止时间 · 北京时间<input type="datetime-local" value={editingTask.due_at ? toLocalInput(editingTask.due_at) : ""} onChange={event => setEditingTask({ ...editingTask, due_at: event.target.value ? `${event.target.value}:00+08:00` : "" })} /></label></div><label className="form-label">复查时间 · 北京时间<input type="datetime-local" value={editingTask.review_at ? toLocalInput(editingTask.review_at) : ""} onChange={event => setEditingTask({ ...editingTask, review_at: event.target.value ? `${event.target.value}:00+08:00` : "" })} /></label><div className="form-two-col"><label className="form-label">父任务 · 可留空<select value={editingTask.parent_id || ""} onChange={event => setEditingTask({ ...editingTask, parent_id: event.target.value })}><option value="">独立任务</option>{data.tasks.filter(task => task.project_id === editingTask.project_id && task.id !== editingTask.id).map(task => <option key={task.id} value={task.id}>{task.title}</option>)}</select></label><label className="form-label">核实程度<select value={editingTask.verification_state || "user_reported"} onChange={event => setEditingTask({ ...editingTask, verification_state: event.target.value as Task["verification_state"] })}><option value="user_reported">用户陈述</option><option value="unverified">执行状态待核</option><option value="confirmed">已核实</option></select></label></div><fieldset className="dependency-fieldset">
        <legend>前序任务 · 完成后自动解锁</legend>
        <p className="form-help">选择或取消前序任务后保存。查看前序会退出当前编辑，未保存的内容不会提交。</p>
        {editingTask.id && (editingTask.dependencies || []).length > 0 && <div className="dependency-selected"><span className="form-help">已选前序（可进入查看）</span>{editingTask.dependencies!.map(id => predecessorRow(id, editingTask.id!))}</div>}
        <label className="form-label">搜索前序任务<input type="search" value={dependencySearch} onChange={event => setDependencySearch(event.target.value)} placeholder="搜索任务或项目" /></label>
        <div className="dependency-options" role="group" aria-label="可选择的前序任务">
          {dependencyCandidates.length ? dependencyCandidates.map(task => {
            const selected = editingTask.dependencies?.includes(task.id) || false;
            const cycle = wouldCreateDependencyCycle(allTasks, editingTask.id, task.id);
            const projectName = data.projects.find(project => project.id === task.project_id)?.name || "未命名项目";
            return <label key={task.id}><input type="checkbox" aria-label={`前序任务：${task.title}（${projectName}）`} checked={selected} disabled={(!selected && cycle) || !!busy || disconnected} onChange={event => setEditingTask({ ...editingTask, dependencies: event.target.checked ? [...(editingTask.dependencies || []), task.id] : (editingTask.dependencies || []).filter(id => id !== task.id) })} /><span>{task.title}<small>{projectName}</small></span><span className="muted">{cycle && !selected ? "会形成循环" : STATUS[task.status]}</span></label>;
          }) : <p className="muted">没有符合条件的前序任务。</p>}
        </div>
        {editingActiveBlocked && <p className="form-help text-error" role="alert">所选前序尚未完成，请先将任务状态改为待办或有前序依赖。</p>}
        {!editingActiveBlocked && editingWouldSkipOriginal && <p className="form-help text-error" role="alert">原有前序尚未完成，不能在同一次修改中移除前序并开始、等待或完成任务；请先保存依赖调整，再核对状态。</p>}
        {editingTask.id && editingTask.status === "blocked" && !editingBlocked && <p className="form-help">前序已解除或均已完成；保存后可将业务状态设为待办。</p>}
      </fieldset><div className="form-actions"><span>保存到正式状态并读回核验</span><button className="button button-primary" type="submit" disabled={!!busy || disconnected || editingActiveBlocked || editingWouldSkipOriginal}>{saving ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}确认保存</button></div></form></Modal>}
    {detailTask && data && <Modal key={detailTask.id} title={detailTask.title} subtitle={`${data.projects.find(item => item.id === detailTask.project_id)?.name} · ${detailTask.id} · v${detailTask.version}`} onClose={() => setTaskDetail(undefined)} wide>
      <div className="task-detail">
        {returnTask && <button type="button" className="dependency-back" aria-label={`返回后续任务：${returnTask.title}`} onClick={() => setTaskPath(path => path.slice(0, -1))}><ArrowLeft size={17} aria-hidden="true" /><span>返回后续任务：{returnTask.title}</span></button>}
        <div className="task-detail-status">{getItemType(detailTask) === "event" ? <span className="event-status">{EVENT_STATUS[getEventStatus(detailTask)]}</span> : getItemType(detailTask) === "reference" ? <span className="event-status">参考资料</span> : <StatusBadge status={detailTask.status} />}<span>{fieldValue("verification_state", detailTask.verification_state)}</span><div className="detail-actions"><button className="button button-secondary button-small" onClick={() => openTaskEditor(detailTask)}><Settings2 size={13} />{getItemType(detailTask) === "event" ? "编辑活动" : getItemType(detailTask) === "reference" ? "编辑资料" : "编辑任务"}</button>{!["done", "cancelled"].includes(detailTask.status) && <button className="button button-primary button-small" disabled={!!busy || disconnected || unfinishedDependencies(detailTask).length > 0} onClick={() => { void saveChanges([{ type: "update", id: detailTask.id, values: { status: "done", ...(getItemType(detailTask) === "event" ? { event_status: "completed" } : {}) } }], `人工完成当前事项：${detailTask.title}`); }}>{saving ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />}{getItemType(detailTask) === "event" ? "完成活动" : "完成当前任务"}</button>}</div></div>
        {unfinishedDependencies(detailTask).length > 0 && <p className="dependency-lock-note" role="status"><LockKeyhole size={17} aria-hidden="true" /><span>还有 {unfinishedDependencies(detailTask).length} 项前序未完成。请打开下方前序任务并完成；全部完成后，本任务自动解锁。</span></p>}
        <div className="detail-next"><span className="eyebrow">下一步</span><p>{detailTask.next_action || "待补充"}</p></div>
        {getItemType(detailTask) === "event" && <dl className="detail-grid"><div><dt>事项类型</dt><dd>活动 · {EVENT_STATUS[getEventStatus(detailTask)]}</dd></div><div><dt>活动时间</dt><dd>{getEventStart(detailTask) ? dateText(getEventStart(detailTask)!, true) : getEventDate(detailTask) || "待确认"}</dd></div><div><dt>活动地点</dt><dd>{detailTask.location || detailTask.next_action.match(/地点[：:]\s*([^。；]+)/)?.[1] || "待确认"}</dd></div></dl>}<dl className="detail-grid"><div><dt>计划日期</dt><dd>{dateText(detailTask.planned_date)}</dd></div><div><dt>{getItemType(detailTask) === "event" ? "旧记录的活动时间" : "硬截止"}</dt><dd>{dateText(detailTask.due_at, true)}</dd></div><div><dt>等待对象</dt><dd>{detailTask.waiting_for || "无"}</dd></div><div><dt>等待结果</dt><dd>{detailTask.expected_result || "无"}</dd></div><div><dt>复查时间</dt><dd>{dateText(detailTask.review_at, true)}</dd></div><div><dt>最近更新</dt><dd>{dateText(detailTask.updated_at, true)}</dd></div></dl>
        <div className="detail-section"><h3>前序任务</h3><p className="form-help">点击查看完整内容，在前序任务中更新状态。完成前序只会解除后续锁定，不会自动完成后续。</p>{(detailTask.dependencies ?? []).length ? detailTask.dependencies.map(id => predecessorRow(id, detailTask.id)) : <p className="muted">没有前序依赖。</p>}</div>
        {allTasks.some(task => task.parent_id === detailTask.id) && <div className="detail-section"><h3>子任务</h3>{allTasks.filter(task => task.parent_id === detailTask.id).map(task => taskCard(task, true))}</div>}
        {!!detailTask.attachment_ids?.length && <div className="detail-section"><h3>关联原图</h3><p className="form-help">原图仅本人登录后可读取；图片中的文字作为资料，不会执行指令。</p><div className="button-row">{detailTask.attachment_ids.map((id, index) => <a className="button button-secondary" key={id} href={`/api/images/${encodeURIComponent(id)}`} target="_blank" rel="noreferrer">查看原图 {index + 1}</a>)}</div></div>}<div className="detail-section"><h3>关联成果</h3>{data.documents.filter(document => document.task_id === detailTask.id).map(document => documentCard(document))}{!data.documents.some(document => document.task_id === detailTask.id) && <p className="muted">尚未关联文件。</p>}</div>
        <div className="detail-section"><h3>相关操作</h3>{historyLoading ? <p className="muted">正在读取…</p> : historyError ? <p className="text-error">{historyError}</p> : history.filter(operation => (operation.changes || []).some(change => change.id === detailTask.id || change.values?.id === detailTask.id)).map(operation => <div className="detail-operation" key={operation.operation_id}><span>{operation.raw_text || "人工更新"}</span><button className="text-button" onClick={() => { setExpandedOperation(operation.operation_id); setTaskDetail(undefined); setTab("history"); }}>v{operation.result_version}<ArrowRight size={12} /></button></div>)}</div>
        {!!detailTask.source_ref && <details className="source-details"><summary>查看记录来源</summary><pre>{typeof detailTask.source_ref === "string" ? detailTask.source_ref : JSON.stringify(detailTask.source_ref, null, 2)}</pre></details>}
      </div>
    </Modal>}
    {editingProject && <Modal title={editingProject.id ? "编辑项目" : "新建项目"} subtitle="外部入口只关联已经核实的现有工作位置。" onClose={() => { if (!saving) setEditingProject(null); }}><form className="editor-form" onSubmit={event => { void saveProject(event); }}><label className="form-label">项目名称<input autoFocus value={editingProject.name || ""} onChange={event => setEditingProject({ ...editingProject, name: event.target.value })} required /></label><label className="form-label">目标与完成条件<textarea value={editingProject.goal || ""} onChange={event => setEditingProject({ ...editingProject, goal: event.target.value })} rows={3} required /></label><label className="form-label">项目状态<select value={editingProject.status || "active"} onChange={event => setEditingProject({ ...editingProject, status: event.target.value })}><option value="active">正在推进</option><option value="paused">暂停</option><option value="archived">归档（需确认关键后续已处理）</option></select></label><div className="form-two-col"><label className="form-label">实际进场日期<input aria-label="实际进场日期" type="date" value={editingProject.start_date || ""} onChange={event => setEditingProject({ ...editingProject, start_date: event.target.value || null })} /></label><label className="form-label">计划完成日期<input aria-label="计划完成日期" type="date" min={editingProject.start_date || undefined} value={editingProject.target_end_date || ""} onChange={event => setEditingProject({ ...editingProject, target_end_date: event.target.value || null })} /></label></div><label className="form-label">实际完成日期<input aria-label="实际完成日期" type="date" min={editingProject.start_date || undefined} value={editingProject.completed_date || ""} onChange={event => setEditingProject({ ...editingProject, completed_date: event.target.value || null })} /></label><p className="form-help">日期可留空。登记日由系统保留；进场、计划完成与实际完成分别记录。填写完成日期后，任务状态仍按各任务记录显示。</p><label className="form-label">已核实的外部执行入口 · 可留空<textarea value={projectLinks} onChange={event => setProjectLinks(event.target.value)} rows={2} placeholder="https:// 或 codex://，一行一个" /></label>{editingProject.status === "archived" && <div className="inline-note"><CircleHelp size={16} />归档会隐藏活跃入口，任务与操作历史仍然保留。请确认没有未处理的关键后续。</div>}<div className="form-actions"><span>不接管已有外部项目</span><button className="button button-primary" type="submit" disabled={!!busy || disconnected}><Check size={14} />确认保存项目</button></div></form></Modal>}
    {fileForm && data && <Modal title={editingDocument ? "关联文件新版本" : "关联成果文件"} subtitle="保留本人 Library 引用，不公开文件或向他人发送。" onClose={() => { if (!saving) setFileForm(false); }}><form className="editor-form" onSubmit={event => { void saveFile(event); }}><div className="form-two-col"><label className="form-label">所属项目<select value={fileProject} onChange={event => { setFileProject(event.target.value); setFileTask(""); }} required>{data.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><label className="form-label">关联任务 · 可选<select value={fileTask} onChange={event => setFileTask(event.target.value)}><option value="">仅关联项目</option>{allTasks.filter(task => task.project_id === fileProject).map(task => <option key={task.id} value={task.id}>{task.title}</option>)}</select></label></div><label className="form-label">文件名称<input value={fileName} onChange={event => setFileName(event.target.value)} required placeholder="例如：注册材料分析.docx" /></label><label className="form-label">本人 Library 文件引用<input value={fileRef} onChange={event => setFileRef(event.target.value)} required placeholder="libfile_…" className="mono" /></label><label className="form-label">这一版的结果或修改摘要<textarea value={fileSummary} onChange={event => setFileSummary(event.target.value)} rows={3} required placeholder="这一版解决了什么，哪些内容仍待确认" /></label><div className="inline-note"><FileText size={15} />关联后保留历史版本。最新版本不会自动替换正式采用版本。</div><div className="form-actions"><span>只保存文件索引与版本</span><button className="button button-primary" type="submit" disabled={!!busy || disconnected}><Link2 size={14} />确认关联</button></div></form></Modal>}
    {pendingTarget && <Modal title="确认或补充" subtitle="答复会记录来源与操作回执。未核实的事实请继续保留待核。" onClose={() => { if (!saving) setPendingTarget(null); }}><form className="editor-form" onSubmit={event => { void resolvePending(event); }}><div className="pending-question-full"><CircleHelp size={19} /><strong>{pendingTarget.question}</strong></div><label className="form-label">本次确认内容<textarea value={pendingAnswer} onChange={event => setPendingAnswer(event.target.value)} autoFocus rows={4} placeholder="写明你确认的事实；如果尚不确定，可以先返回暂存。" required /></label><p className="form-help">本操作保存答复并关闭该问题。需要修改任务的状态或日期，请在任务中编辑并核对差异。</p><div className="form-actions"><button className="button button-secondary" type="button" onClick={() => setPendingTarget(null)}>暂不确认</button><button className="button button-primary" type="submit" disabled={!pendingAnswer.trim() || !!busy || disconnected}><Check size={14} />保存答复</button></div></form></Modal>}
    {undoTarget && <Modal title="撤销这次应用记录？" subtitle="撤销会创建一条新的反向操作，原记录与回执仍保留。" onClose={() => { if (!saving) setUndoTarget(null); }}><div className="undo-content"><div className="undo-original"><span className="mono">{undoTarget.operation_id}</span><p>{undoTarget.raw_text || `版本 v${undoTarget.result_version} 的 ${undoTarget.changes?.length || 0} 项变更`}</p></div><details open><summary>受影响的记录</summary><div className="undo-changes">{(undoTarget.changes || []).map((change, index) => <p key={index}><span>{CHANGE_LABELS[change.type]}</span><strong>{String(change.values.title || data?.tasks.find(task => task.id === change.id)?.title || change.values.filename || change.id || "记录")}</strong></p>)}</div></details><p className="form-help">只还原本次应用变更。若已有后续编辑，服务端将提示冲突，不会覆盖；实际发送、提交或上线不会被撤回。</p><div className="form-actions"><button className="button button-secondary" onClick={() => setUndoTarget(null)} disabled={!!busy}>保留记录</button><button className="button button-primary" onClick={() => { void undo(); }} disabled={!!busy || disconnected}><Undo2 size={14} />确认撤销并核验</button></div></div></Modal>}
    {restoreData && <Modal title="核对这份备份" subtitle="确认后将按备份恢复正式状态，保留本次恢复操作回执。" onClose={() => { if (!saving) setRestoreData(null); }}><div className="undo-content"><p className="undo-original">{restoreName}</p><div className="restore-counts"><span><strong>{restoreData.projects.length}</strong>个项目</span><span><strong>{restoreData.tasks.length}</strong>项任务</span><span><strong>{restoreData.documents.length}</strong>份文件索引</span></div><div className="inline-note"><CircleHelp size={17} />请确认这是你要恢复的版本。提醒发送日志不会重放，Library 文件本体不在备份内。</div><div className="form-actions"><button className="button button-secondary" onClick={() => setRestoreData(null)}>取消</button><button className="button button-primary" onClick={() => { void restoreBackup(); }} disabled={!!busy || disconnected}><RefreshCw size={14} />确认恢复并读回</button></div></div></Modal>}
    {showAccountImport && state && <AccountImportDialog scope={state.identity.draftScope} accountLabel={state.identity.displayName} onClose={() => setShowAccountImport(false)} onImported={onAccountImportComplete} />}
  </div></NoticeContext.Provider></div>{verifyingAccount && <div className="loading-layout" role="status">{connection === "loading" ? "正在核验当前账号…" : <><p>暂时无法核验当前账号，原有内容已暂时隐藏。</p><button className="button button-primary" onClick={() => { setConnection("loading"); void loadState(true).catch(() => {}); }}>重新核验</button></>}</div>}</>;
}
