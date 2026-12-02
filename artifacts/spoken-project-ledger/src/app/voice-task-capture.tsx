import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { AlertCircle, Check, LoaderCircle, Mic, Square } from "lucide-react";
import type { VoiceTaskSuggestion } from "@workspace/api-client-react";
import {
  isVoiceSettingsValid,
  readVoiceSettings,
  type VoiceSettings,
} from "./voice-key-storage.js";
import { loadAccountVoiceSettings } from "./voice-settings-client.js";
import VoiceProviderSettings from "./voice-provider-settings";
import { convertRecordingToDeepSeekWav, DEEPSEEK_ASR_MAX_BYTES } from "./voice-audio";
import {
  PressAndHoldGesture,
  confirmedVoiceTaskDate,
  defaultVoiceDraftDate,
  normalizeVoiceOrganizeResponse,
  shouldSubmitVoiceRecording,
  voiceCaptureBlockReason,
  voiceTaskDestination,
} from "./voice-capture-logic";
import { shanghaiDay } from "@/lib/schedule";
import "./voice-task-capture.css";
import "./voice-task-capture-hold.css";

type ProjectOption = { id: string; name: string; status: string };
type DraftTask = VoiceTaskSuggestion & { include: boolean; allow_duplicate: boolean; dateEdited: boolean };
type VoiceChange = { type: "create"; values: Record<string, unknown> };

type Props = {
  scope: string;
  projects: ProjectOption[];
  revision: number;
  disabled: boolean;
  onConfirm: (changes: VoiceChange[], rawText: string, baseVersion: number) => Promise<boolean>;
  onBusyChange: (busy: boolean) => void;
  onSessionExpired: () => void;
};

function apiError(payload: unknown, status: number): Error {
  const body = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  return new Error(typeof body.message === "string" ? body.message : `请求未完成（${status}）`);
}

async function readResponse<T>(response: Response): Promise<T> {
  const payload: unknown = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw apiError(payload, response.status);
  return payload as T;
}

function scopedHeaders(scope: string): HeadersInit {
  return { "X-Ledger-Account-Scope": scope };
}

function preferredAudioType(): string | undefined {
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return undefined;
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]
    .find((type) => MediaRecorder.isTypeSupported(type));
}

export default function VoiceTaskCapture({
  scope,
  projects,
  revision,
  disabled,
  onConfirm,
  onBusyChange,
  onSessionExpired,
}: Props) {
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings | null>(() => {
    if (typeof window === "undefined") return null;
    return readVoiceSettings(window.sessionStorage);
  });
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsLoadError, setSettingsLoadError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState("");
  const [recording, setRecording] = useState(false);
  const [pressStarting, setPressStarting] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [busy, setBusy] = useState<"permission" | "transcribe" | "organize" | "save" | "">("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [transcript, setTranscript] = useState("");
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  const [questions, setQuestions] = useState<string[]>([]);
  const [draftTasks, setDraftTasks] = useState<DraftTask[]>([]);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const pressGestureRef = useRef(new PressAndHoldGesture());
  const recordingModeRef = useRef<"hold" | "toggle" | null>(null);
  const recordingStartedAtRef = useRef<number | null>(null);
  const startInFlightRef = useRef(false);
  const startAttemptedRef = useRef(false);
  const maxRecordingSecondsRef = useRef(180);
  const pressStartingRef = useRef(false);
  const discardNextRecordingRef = useRef(false);
  const cancelMessageRef = useRef("录音已取消；未发送给服务商。");
  const mountedRef = useRef(true);
  const requestControllerRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

  const activeProjects = projects.filter((project) => project.status !== "archived");
  const todayDate = shanghaiDay();
  const selectedProjectId = activeProjects.some((project) => project.id === projectId)
    ? projectId
    : activeProjects.find((project) => project.id === "p-inbox")?.id ?? activeProjects[0]?.id ?? "";

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    setSettingsLoading(true);
    void loadAccountVoiceSettings(fetch, window.sessionStorage, scope).then((result) => {
      if (!active || !mountedRef.current) return;
      setVoiceSettings(result.settings);
      setSettingsLoadError(result.error);
      if (result.unauthorized) {
        onSessionExpired();
        return;
      }
      if (!result.error) setError("");
    }).finally(() => {
      if (active && mountedRef.current) setSettingsLoading(false);
    });
    return () => {
      active = false;
      mountedRef.current = false;
      if (timerRef.current) window.clearTimeout(timerRef.current);
      recordingModeRef.current = null;
      pressGestureRef.current.cancel();
      discardNextRecordingRef.current = true;
      requestControllerRef.current?.abort();
      recorderRef.current?.stop();
      streamRef.current?.getTracks().forEach((track) => track.stop());
    };
    // This component is keyed by authenticated account scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  useEffect(() => {
    onBusyChange(busy !== "" || recording);
  }, [busy, recording, onBusyChange]);

  useEffect(() => {
    const interruptCapture = () => {
      if (recordingModeRef.current || recording || startInFlightRef.current) {
        cancelRecording("录音已中断；没有发送未完成的录音。");
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") interruptCapture();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") interruptCapture();
    };
    window.addEventListener("blur", interruptCapture);
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("blur", interruptCapture);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("keydown", onKeyDown);
    };
    // Cancellation is intentionally bound to refs and state setters, not render-time values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!recording) return;
    const interval = window.setInterval(() => {
      setSeconds((current) => {
        if (current + 1 >= maxRecordingSecondsRef.current) {
          window.setTimeout(() => recorderRef.current?.stop(), 0);
          return maxRecordingSecondsRef.current;
        }
        return current + 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [recording]);

  function stopRecording() {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    pressStartingRef.current = false;
    setPressStarting(false);
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
  }

  function cancelRecording(message = "录音已取消；未发送给服务商。") {
    pressGestureRef.current.cancel();
    recordingModeRef.current = null;
    startAttemptedRef.current = false;
    pressStartingRef.current = false;
    setPressStarting(false);
    discardNextRecordingRef.current = true;
    cancelMessageRef.current = message;
    if (timerRef.current) window.clearTimeout(timerRef.current);
    const recorder = recorderRef.current;
    if (recorder?.state === "recording") {
      recorder.stop();
      return;
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    chunksRef.current = [];
    setRecording(false);
    setBusy("");
    setError(message);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      disabled ||
      busy ||
      recordingModeRef.current ||
      startInFlightRef.current
    ) return;
    event.preventDefault();
    if (!pressGestureRef.current.begin(event.pointerId, performance.now())) return;
    recordingModeRef.current = "hold";
    startAttemptedRef.current = false;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer events still work on browsers without pointer-capture support.
    }
    void startRecording("hold");
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    const result = pressGestureRef.current.end(event.pointerId, performance.now());
    if (result === "ignore") return;
    const didAttemptStart = startAttemptedRef.current;
    recordingModeRef.current = null;
    if (result === "too-short") {
      if (didAttemptStart) cancelRecording("按住时间太短，录音未发送。请按住更久再试。");
      else {
        pressStartingRef.current = false;
        setPressStarting(false);
      }
    } else if (didAttemptStart) {
      stopRecording();
    }
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Capture may already have been released by the browser.
    }
  }

  function handlePointerCancel(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!pressGestureRef.current.cancel(event.pointerId)) return;
    cancelRecording("录音已取消；没有发送未完成的录音。");
  }

  function handleLostPointerCapture(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!pressGestureRef.current.cancel(event.pointerId)) return;
    cancelRecording("录音已中断；没有发送未完成的录音。");
  }

  function handlePointerLeave(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.relatedTarget !== null || event.pointerType !== "mouse") return;
    if (!pressGestureRef.current.cancel(event.pointerId)) return;
    cancelRecording("指针离开窗口，录音已取消且未发送。");
  }

  function handleAccessibleClick(event: ReactMouseEvent<HTMLButtonElement>) {
    // Pointer clicks are handled by down/up. A detail of zero is keyboard or assistive input.
    if (recordingModeRef.current === "toggle" && startInFlightRef.current) {
      cancelRecording("录音已取消；没有发送未完成的录音。");
      return;
    }
    if (event.detail !== 0 || disabled || busy) return;
    if (recordingModeRef.current === "toggle" && recording) {
      recordingModeRef.current = null;
      stopRecording();
      return;
    }
    if (recordingModeRef.current || startInFlightRef.current) return;
    recordingModeRef.current = "toggle";
    startAttemptedRef.current = false;
    void startRecording("toggle");
  }

  async function transcribeRecording(blob: Blob, mimeType: string) {
    const settings = voiceSettings;
    const transcriptionKeyConfigured = settings?.separateTranscription
      ? settings.shareTranscriptionKey || settings.transcriptionApiKeyConfigured
      : true;
    if (!settings || !isVoiceSettingsValid(settings) ||
        !settings.apiKeyConfigured || !transcriptionKeyConfigured) {
      setError("请先在语音设置中保存整理和转写所需密钥；没有服务端备用密钥。");
      return;
    }
    if (!blob.size || blob.size > 15 * 1024 * 1024) {
      setError("录音为空或超过 15 MiB；没有发送给服务商。");
      return;
    }
    setBusy("transcribe");
    const controller = new AbortController();
    requestControllerRef.current = controller;
    setError("");
    setMessage("");
    setDraftTasks([]);
    setQuestions([]);
    setTranscript("");
    try {
      let audioToSend = blob;
      let mimeTypeToSend = mimeType;
      if (settings.transcriptionMode === "deepseek-asr") {
        audioToSend = await convertRecordingToDeepSeekWav(blob);
        mimeTypeToSend = "audio/wav";
        if (audioToSend.size > DEEPSEEK_ASR_MAX_BYTES) {
          throw new Error("DeepSeek 转写只接收不超过 8 MiB 的 WAV；没有发送到其他服务。");
        }
      }
      const form = new FormData();
      const extension = mimeTypeToSend === "audio/wav"
        ? "wav"
        : mimeTypeToSend.includes("mp4")
          ? "mp4"
          : mimeTypeToSend.includes("ogg")
            ? "ogg"
            : mimeTypeToSend.includes("mpeg")
              ? "mp3"
              : "webm";
      form.append("audio", audioToSend, `voice.${extension}`);
      const response = await fetch("/api/voice/transcribe", {
        method: "POST",
        headers: {
          ...scopedHeaders(scope),
        },
        credentials: "same-origin",
        signal: controller.signal,
        body: form,
      });
      const result = await readResponse<{ transcript: string; base_version: number }>(response);
      if (!mountedRef.current) return;
      setTranscript(result.transcript);
      setBaseVersion(result.base_version);
      setQuestions([]);
      setDraftTasks([]);
      setMessage("转写完成。保存原文不会新增待办；如需整理任务，可另行选择可选整理。");
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : "语音整理未完成；没有保存待办。");
    } finally {
      requestControllerRef.current = null;
      if (mountedRef.current) setBusy("");
    }
  }

  async function organizeTranscript() {
    if (!transcript || !selectedProjectId || busy || disabled) return;
    setBusy("organize");
    setError("");
    setMessage("");
    setDraftTasks([]);
    setQuestions([]);
    try {
      const response = await fetch("/api/voice/organize-transcript", {
        method: "POST",
        headers: {
          ...scopedHeaders(scope),
          "Content-Type": "application/json",
        },
        credentials: "same-origin",
        body: JSON.stringify({ transcript, project_id: selectedProjectId }),
      });
      const result = normalizeVoiceOrganizeResponse(
        await readResponse<unknown>(response),
        selectedProjectId,
      );
      if (!mountedRef.current) return;
      setBaseVersion(result.base_version);
      setQuestions(result.questions);
      setDraftTasks(result.tasks.map((task) => ({
        ...defaultVoiceDraftDate(task, shanghaiDay()),
        include: true,
        allow_duplicate: false,
      })));
      if (!result.tasks.length) setMessage("没有整理出明确的新待办；转写原文仍可单独保存。");
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : "整理未完成；没有保存待办。");
    } finally {
      if (mountedRef.current) setBusy("");
    }
  }

  async function saveTranscript() {
    if (!transcript || busy || disabled || baseVersion == null) return;
    setBusy("save");
    setError("");
    setMessage("");
    try {
      const saved = await onConfirm([], transcript, baseVersion);
      if (saved) {
        setDraftTasks([]);
        setQuestions([]);
        setTranscript("");
        setBaseVersion(null);
        setMessage("转写原文已保存到操作记录；没有新增待办。");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "转写原文未能保存。");
    } finally {
      setBusy("");
    }
  }

  async function startRecording(mode: "hold" | "toggle") {
    if (startInFlightRef.current || busy || disabled || settingsLoading || settingsLoadError) return;
    setError("");
    setMessage("");
    const settings = voiceSettings;
    const mediaSupported = !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
    const blocked = voiceCaptureBlockReason({
      hasValidKey: settings !== null && isVoiceSettingsValid(settings) &&
        settings.apiKeyConfigured &&
        (!settings.separateTranscription || settings.shareTranscriptionKey || settings.transcriptionApiKeyConfigured),
      mediaSupported,
    });
    if (blocked) {
      recordingModeRef.current = null;
      startAttemptedRef.current = false;
      const messages = {
        key: "请先保存有效的整理密钥、所需转写密钥、HTTPS 接口地址和模型；未配置时不会录音或请求服务。",
        media: "此浏览器不支持录音；可展开文字输入。",
      };
      setError(messages[blocked]);
      return;
    }
    startAttemptedRef.current = true;
    maxRecordingSecondsRef.current = settings?.transcriptionMode === "deepseek-asr" ? 120 : 180;
    startInFlightRef.current = true;
    discardNextRecordingRef.current = false;
    pressStartingRef.current = true;
    setPressStarting(true);
    setBusy("permission");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const gestureStillActive = mode !== "hold" || pressGestureRef.current.activePointerId !== null;
      if (!mountedRef.current || recordingModeRef.current !== mode || !gestureStillActive) {
        stream.getTracks().forEach((track) => track.stop());
        if (mountedRef.current && recordingModeRef.current === null && !discardNextRecordingRef.current) {
          setError("麦克风准备完成前已松开；录音未发送，请重新按住。");
        }
        startAttemptedRef.current = false;
        setBusy("");
        return;
      }
      streamRef.current = stream;
      chunksRef.current = [];
      const mimeType = preferredAudioType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        discardNextRecordingRef.current = true;
        cancelMessageRef.current = "录音失败；未发送录音。";
        setError("录音失败；未发送录音。");
        recordingModeRef.current = null;
        startAttemptedRef.current = false;
        stream.getTracks().forEach((track) => track.stop());
        setRecording(false);
        setBusy("");
      };
      recorder.onstop = () => {
        if (timerRef.current) window.clearTimeout(timerRef.current);
        const actualType = recorder.mimeType.split(";")[0] || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: actualType });
        const durationMs = recordingStartedAtRef.current === null
          ? 0
          : Math.max(0, performance.now() - recordingStartedAtRef.current);
        chunksRef.current = [];
        stream.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        recordingStartedAtRef.current = null;
        recordingModeRef.current = null;
        startAttemptedRef.current = false;
        const cancelled = discardNextRecordingRef.current;
        discardNextRecordingRef.current = false;
        if (!mountedRef.current) return;
        setRecording(false);
        if (cancelled) {
          setBusy("");
          setError(cancelMessageRef.current);
          return;
        }
        if (!shouldSubmitVoiceRecording({ durationMs, byteLength: blob.size, cancelled })) {
          setBusy("");
          setError("录音时间太短或没有录到声音；未发送。请按住更久再试。");
          return;
        }
        void transcribeRecording(blob, actualType);
      };
      setSeconds(0);
      recorder.start(500);
      recordingStartedAtRef.current = performance.now();
      setRecording(true);
      pressStartingRef.current = false;
      setPressStarting(false);
      setBusy("");
      timerRef.current = window.setTimeout(
        () => recorder.stop(),
        maxRecordingSecondsRef.current * 1000,
      );
    } catch {
      if (mountedRef.current) {
        setError("无法访问麦克风。请检查浏览器权限后重试。");
        setBusy("");
      }
      recordingModeRef.current = null;
      startAttemptedRef.current = false;
      pressStartingRef.current = false;
      setPressStarting(false);
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    } finally {
      startInFlightRef.current = false;
      if (recordingModeRef.current === null && pressStartingRef.current) {
        pressStartingRef.current = false;
        setPressStarting(false);
      }
    }
  }

  function updateTask(index: number, patch: Partial<DraftTask>) {
    setDraftTasks((current) => current.map((task, position) =>
      position === index ? { ...task, ...patch } : task,
    ));
  }

  async function confirmTasks() {
    if (busy || disabled || baseVersion == null) return;
    if (baseVersion !== revision) {
      setError("整理期间账本版本已变化。请重新录入和整理，避免按旧状态添加。");
      return;
    }
    const included = draftTasks.filter((task) => task.include);
    if (!included.length) {
      setError("请至少选择一条待办。");
      return;
    }
    if (included.some((task) => !task.title.trim() || !task.next_action.trim())) {
      setError("任务名称和下一步不能为空。");
      return;
    }
    if (included.some((task) => task.possible_duplicates.length && !task.allow_duplicate)) {
      setError("请先核对可能重复的待办；确需新增时勾选“仍然新增”。");
      return;
    }
    const confirmedToday = shanghaiDay();
    if (!confirmedToday && included.some((task) => !task.dateEdited)) {
      setError("暂时无法确定 Asia/Shanghai 今天的日期；请稍后重试。");
      return;
    }
    setBusy("save");
    setError("");
    const changes: VoiceChange[] = included.map((task) => ({
      type: "create",
      values: {
        // The project select stays editable after organizing, so the confirmed
        // destination must follow what the user sees now rather than the project
        // the organizer was told earlier.
        project_id: selectedProjectId || task.project_id,
        title: task.title.trim(),
        next_action: task.next_action.trim(),
        status: "todo",
        planned_date: confirmedVoiceTaskDate(task, confirmedToday),
        verification_state: "user_reported",
        source_ref: "本人确认的语音整理",
        // Without this the server cannot tell "confirmed duplicate" from "accidental
        // duplicate", so the acknowledgement checkbox had no effect at all.
        allow_duplicate: task.allow_duplicate === true,
      },
    }));
    try {
      const success = await onConfirm(
        changes,
        `语音转写：${transcript}\nAI整理建议，经本人确认新增 ${included.length} 条待办。`,
        baseVersion,
      );
      if (success) {
        setDraftTasks([]);
        setQuestions([]);
        setTranscript("");
        setBaseVersion(null);
        setMessage(`已新增 ${included.length} 条待办，并读回核验。`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "待办未能保存。");
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="voice-capture" aria-label="语音待办录入">
      <section className="voice-record-card">
        <label className="voice-project-select">
          <span>加入到项目</span>
          <select value={selectedProjectId} onChange={(event) => setProjectId(event.target.value)} disabled={recording || busy !== "" || pressStarting}>
            {activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        <div className="voice-record-actions">
        <button
            type="button"
            className={`voice-record-button voice-hold-button${recording ? " is-recording" : ""}`}
            onPointerDown={handlePointerDown}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onLostPointerCapture={handleLostPointerCapture}
            onPointerLeave={handlePointerLeave}
            onContextMenu={(event) => event.preventDefault()}
            onDragStart={(event) => event.preventDefault()}
            onClick={handleAccessibleClick}
            aria-label={recording ? "正在录音，松开停止并开始转写" : "按住说话，松开后开始转写"}
            aria-pressed={recording}
            disabled={disabled || settingsLoading || !!settingsLoadError || (busy !== "" && !pressStarting)}
          >
            {busy === "permission" ? <LoaderCircle size={18} className="spin" /> : recording ? <Square size={16} fill="currentColor" /> : <Mic size={19} />}
            {recording
              ? <>正在录音，松开停止 · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</>
              : busy === "permission"
                ? "等待麦克风权限…"
                : busy === "transcribe"
                  ? "正在转写…"
                  : busy === "organize"
                    ? "正在整理待办…"
                  : "按住说话"}
          </button>
          {recording && <button type="button" className="voice-cancel-button" onClick={() => cancelRecording()} aria-label="取消录音且不发送">取消</button>}
          <p className="voice-hold-help">手机：按住按钮说话，松开后转写并展示原文。键盘或辅助操作：点按开始，再点按停止；按 Esc 取消。</p>
          {voiceSettings?.transcriptionMode === "deepseek-asr" && <p className="voice-muted">DeepSeek 转写最多 120 秒，转换后的 WAV 不超过 8 MiB。</p>}
          {settingsLoading
            ? <p className="voice-muted" role="status">正在读取账号已保存的语音配置…</p>
            : settingsLoadError
              ? <p className="voice-error" role="alert">{settingsLoadError}</p>
              : !voiceSettings && <p className="voice-muted" role="status">请先保存账号级整理密钥、HTTPS 接口地址和模型；未配置前不会录音或调用 AI。</p>}
          {busy === "permission" && <p className="voice-muted">正在等待浏览器麦克风权限…</p>}
          {busy === "transcribe" && <p className="voice-muted">录音正在发送给已配置的转写服务；不会自动整理或保存待办。</p>}
          {busy === "organize" && <p className="voice-muted">正在把已显示的转写文本发送给已配置的整理服务；不会自动保存待办。</p>}
        </div>
      </section>

      <VoiceProviderSettings
        scope={scope}
        settings={voiceSettings}
        onSettingsChange={setVoiceSettings}
        disabled={busy !== "" || recording || pressStarting}
        loading={settingsLoading}
        loadError={settingsLoadError}
      />

      {error && <p className="voice-error" role="alert"><AlertCircle size={15} />{error}</p>}
      {message && <p className="voice-message" role="status">{message}</p>}

      {!!transcript && (
        <section className="voice-preview">
          <div className="voice-section-heading">
            <span>核对转写文本</span>
            <span className="voice-muted">账本版本 v{baseVersion}</span>
          </div>
          <textarea aria-label="语音转写原文" value={transcript} readOnly rows={3} />
          {draftTasks.length === 0 && (
            <div className="voice-confirm-row">
              <span>保存原文只写入操作记录，不新增待办。</span>
              <div className="voice-record-actions">
                <button type="button" className="voice-confirm-button" onClick={() => { void saveTranscript(); }} disabled={busy !== "" || disabled || baseVersion !== revision}>
                  {busy === "save" ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}保存转写到今日记录
                </button>
                <button type="button" className="voice-small-button" onClick={() => { void organizeTranscript(); }} disabled={busy !== "" || disabled || baseVersion !== revision}>
                  可选：整理成待办
                </button>
              </div>
            </div>
          )}
          {questions.length > 0 && <div className="voice-questions"><strong>仍需你判断</strong><ul>{questions.map((question, index) => <li key={`${index}-${question}`}>{question}</li>)}</ul></div>}
          {draftTasks.map((task, index) => (
            <article className="voice-task-draft" key={`${index}-${task.title}`}>
              <label className="voice-task-include">
                <input type="checkbox" checked={task.include} onChange={(event) => updateTask(index, { include: event.target.checked })} />
                <span>加入待办 {index + 1}</span>
              </label>
              <label>任务名称<input value={task.title} maxLength={300} onChange={(event) => updateTask(index, { title: event.target.value })} /></label>
              <label>下一步<input value={task.next_action} maxLength={1000} onChange={(event) => updateTask(index, { next_action: event.target.value })} /></label>
              <p className="voice-task-destination">
                {voiceTaskDestination(task, todayDate) === "today"
                  ? `确认后加入今日任务 · ${todayDate}`
                  : voiceTaskDestination(task, todayDate) === "planned"
                    ? `确认后安排在 ${task.planned_date}`
                    : "未设置日期；按现有规则显示在今天"}
              </p>
              <label>计划日期（默认今天，可改）<input type="date" value={task.dateEdited ? task.planned_date || "" : todayDate || task.planned_date || ""} onChange={(event) => updateTask(index, { planned_date: event.target.value || null, dateEdited: true })} /></label>
              {task.possible_duplicates.length > 0 && (
                <div className="voice-duplicate-warning">
                  <p>可能重复：{task.possible_duplicates.join("、")}</p>
                  <label><input type="checkbox" checked={task.allow_duplicate} onChange={(event) => updateTask(index, { allow_duplicate: event.target.checked })} />我已核对，仍然新增</label>
                </div>
              )}
            </article>
          ))}
          {draftTasks.length > 0 && (
            <div className="voice-confirm-row">
              <span>{draftTasks.filter((task) => task.include).length} 条待办待确认 · 尚未保存</span>
              <button type="button" className="voice-confirm-button" onClick={() => { void confirmTasks(); }} disabled={busy !== "" || disabled || baseVersion !== revision}>
                {busy === "save" ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}确认并加入今日任务
              </button>
            </div>
          )}
          {baseVersion !== null && baseVersion !== revision && <p className="voice-error" role="alert">账本已更新，请重新录入和整理后再确认。</p>}
        </section>
      )}
    </div>
  );
}
