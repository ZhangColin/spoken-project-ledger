import { useEffect, useState, type FormEvent } from "react";
import { Check, LoaderCircle, Trash2, Wifi } from "lucide-react";
import {
  clearVoiceSettings,
  type VoiceSettings,
  type VoiceSettingsDraft,
  type VoiceTranscriptionMode,
} from "./voice-key-storage.js";
import { saveAccountVoiceSettings } from "./voice-settings-client.js";
import "./voice-provider-settings.css";

type Props = {
  scope: string;
  settings: VoiceSettings | null;
  onSettingsChange: (settings: VoiceSettings | null) => void;
  disabled: boolean;
  loading: boolean;
  loadError?: string | null;
};

type ModelsResponse = { models?: unknown };

const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const DEEPSEEK_MODELS = ["deepseek-flash", "deepseek-v4-pro"];

export default function VoiceProviderSettings({ scope, settings, onSettingsChange, disabled, loading, loadError }: Props) {
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [transcriptionMode, setTranscriptionMode] = useState<VoiceTranscriptionMode>("compatible");
  const [separateTranscription, setSeparateTranscription] = useState(false);
  const [shareTranscriptionKey, setShareTranscriptionKey] = useState(true);
  const [transcriptionApiKey, setTranscriptionApiKey] = useState("");
  const [transcriptionBaseUrl, setTranscriptionBaseUrl] = useState("");
  const [transcriptionModel, setTranscriptionModel] = useState("whisper-1");
  const [models, setModels] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!settings) {
      setBaseUrl("");
      setModel("");
      setTranscriptionMode("compatible");
      setSeparateTranscription(false);
      setShareTranscriptionKey(true);
      setTranscriptionBaseUrl("");
      setTranscriptionModel("whisper-1");
      setApiKey("");
      setTranscriptionApiKey("");
      return;
    }
    setBaseUrl(settings.baseUrl);
    setModel(settings.model);
    setTranscriptionMode(settings.transcriptionMode);
    setSeparateTranscription(settings.separateTranscription);
    setShareTranscriptionKey(settings.shareTranscriptionKey);
    setTranscriptionBaseUrl(settings.transcriptionBaseUrl);
    setTranscriptionModel(settings.transcriptionModel || "whisper-1");
    setApiKey("");
    setTranscriptionApiKey("");
  }, [settings]);

  function applyDeepSeekPreset() {
    setBaseUrl(DEEPSEEK_BASE_URL);
    setModel("deepseek-flash");
    setModels(DEEPSEEK_MODELS);
    setTranscriptionMode("deepseek-asr");
    setSeparateTranscription(false);
    setShareTranscriptionKey(true);
    setTranscriptionApiKey("");
    setMessage("已填入 DeepSeek 兼容接口预设；请补充密钥并保存。转写将使用 DeepSeek 官方 ASR 路径。");
    setError("");
  }

  async function testConnection() {
    const key = apiKey.trim();
    if (!key && !settings?.apiKeyConfigured) {
      setError("请先填写 API 密钥，再测试模型列表接口。");
      setMessage("");
      return;
    }
    setTesting(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/voice/provider/models", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-Ledger-Account-Scope": scope,
          ...(key ? { "X-Voice-API-Key": key } : {}),
        },
        body: JSON.stringify({ base_url: baseUrl, use_saved_key: !key && !!settings?.apiKeyConfigured }),
      });
      const payload = await response.json().catch(() => null) as ModelsResponse | { message?: unknown } | null;
      if (!response.ok) {
        const reason = payload && "message" in payload && typeof payload.message === "string"
          ? payload.message
          : `模型接口请求失败（HTTP ${response.status}）。`;
        throw new Error(reason);
      }
      const list = payload && "models" in payload && Array.isArray(payload.models)
        ? payload.models.filter((value): value is string => typeof value === "string")
        : [];
      if (!list.length) throw new Error("连接成功，但服务没有返回可选择的模型；仍可手动输入模型名。");
      setModels(list);
      setMessage(`连接成功，已取得 ${list.length} 个模型。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "连接失败；请检查 HTTPS 地址、密钥和服务状态。");
    } finally {
      setTesting(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || loading || saving) return;
    setSaving(true);
    setError("");
    setMessage("");
    const draft: VoiceSettingsDraft = {
      apiKeyConfigured: settings?.apiKeyConfigured ?? false,
      transcriptionApiKeyConfigured: settings?.transcriptionApiKeyConfigured ?? false,
      baseUrl,
      model,
      transcriptionMode,
      separateTranscription,
      shareTranscriptionKey,
      transcriptionBaseUrl,
      transcriptionModel,
    };
    try {
      const saved = await saveAccountVoiceSettings(fetch, window.sessionStorage, scope, {
        apiKey: apiKey.trim(),
        transcriptionApiKey: transcriptionApiKey.trim(),
        settings: {
          base_url: draft.baseUrl,
          model: draft.model,
          transcription_mode: draft.transcriptionMode,
          transcription_base_url: draft.transcriptionBaseUrl,
          transcription_model: draft.transcriptionModel,
          separate_transcription: draft.separateTranscription,
          share_transcription_key: draft.shareTranscriptionKey,
        },
      });
      onSettingsChange(saved);
      setApiKey("");
      setTranscriptionApiKey("");
      setMessage("配置已保存到当前登录账号；刷新或在其他设备登录后可恢复，密钥不会回填到输入框。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "浏览器无法保存语音配置。");
    } finally {
      setSaving(false);
    }
  }

  async function clear() {
    if (disabled || loading || saving) return;
    try {
      setSaving(true);
      const response = await fetch("/api/voice/settings", {
        method: "DELETE",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "X-Ledger-Account-Scope": scope },
      });
      if (!response.ok) throw new Error("账号配置未能删除；请检查连接后重试。");
      clearVoiceSettings(window.sessionStorage);
      onSettingsChange(null);
      setApiKey("");
      setBaseUrl("");
      setModel("");
      setTranscriptionMode("compatible");
      setSeparateTranscription(false);
      setShareTranscriptionKey(true);
      setTranscriptionApiKey("");
      setTranscriptionBaseUrl("");
      setTranscriptionModel("whisper-1");
      setModels([]);
      setError("");
      setMessage("已删除当前账号保存的整理与转写配置。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "账号配置未能删除；请检查连接后重试。");
      setMessage("");
    } finally {
      setSaving(false);
    }
  }

  const formDisabled = disabled || loading;
  const apiKeyPlaceholder = settings?.apiKeyConfigured ? "留空则保留账号已保存的密钥" : "粘贴服务商 API 密钥";
  return (
    <section className="voice-key-card voice-provider-card" aria-label="语音服务 BYOK 设置">
      <div className="voice-section-heading">
        <span><Wifi size={16} />语音整理与转写服务</span>
        {settings?.apiKeyConfigured && <span className="voice-key-status">账号密钥已保存</span>}
      </div>
      <p className="voice-provider-intro">
        可填写任意 OpenAI 兼容服务。设置绑定当前登录账号；密钥以明文保存在账号配置中，完整密钥不会回传或回填输入框。测试连通只临时中转，不会保存未提交配置，也没有备用密钥。
      </p>
      {settings && !settings.apiKeyConfigured && (
        <p className="voice-provider-note" role="status">当前账号没有可用的已保存整理密钥；请重新输入并保存后再录音。</p>
      )}
      <form className="voice-provider-form" onSubmit={save}>
        <label>
          整理 API 密钥
          <input
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={apiKeyPlaceholder}
            autoComplete="new-password"
            maxLength={4096}
            disabled={formDisabled || saving || testing}
          />
        </label>
        <label>
          OpenAI 兼容接口基础地址（HTTPS）
          <input
            type="url"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="例如 https://api.deepseek.com"
            maxLength={2048}
            autoComplete="url"
            disabled={formDisabled || saving || testing}
          />
        </label>
        <label>
          整理模型（可手动输入）
          <input
            type="text"
            list="voice-provider-model-list"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder="输入模型名，或先测试接口加载列表"
            maxLength={200}
            disabled={formDisabled || saving || testing}
          />
          <datalist id="voice-provider-model-list">
            {models.map((modelName) => <option key={modelName} value={modelName} />)}
          </datalist>
        </label>
        <div className="voice-provider-actions">
          <button type="button" className="voice-small-button" onClick={() => { void testConnection(); }} disabled={formDisabled || testing || saving || !baseUrl.trim()}>
            {testing ? <LoaderCircle size={14} className="spin" /> : <Wifi size={14} />}
            测试连通并获取模型
          </button>
          <button type="button" className="voice-small-button" onClick={applyDeepSeekPreset} disabled={formDisabled || testing || saving}>
            使用 DeepSeek 预设
          </button>
          <button type="submit" className="voice-small-button voice-provider-save" disabled={formDisabled || saving || testing}>
            {saving ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}
            保存并应用
          </button>
          {settings && (
            <button type="button" className="voice-small-button voice-danger-button" onClick={() => { void clear(); }} disabled={disabled || loading || saving || testing}>
              <Trash2 size={14} />清除
            </button>
          )}
        </div>

        <fieldset className="voice-transcription-settings" disabled={formDisabled || saving || testing}>
          <legend>语音转写（与整理分开）</legend>
          <label>
            转写接口
            <select value={transcriptionMode} onChange={(event) => setTranscriptionMode(event.target.value as VoiceTranscriptionMode)}>
              <option value="compatible">OpenAI 兼容音频转写接口</option>
              <option value="deepseek-asr">DeepSeek 官方 ASR</option>
            </select>
          </label>
          <label className="voice-share-transcription">
            <input type="checkbox" checked={separateTranscription} onChange={(event) => {
              setSeparateTranscription(event.target.checked);
              if (!event.target.checked) {
                setShareTranscriptionKey(true);
                setTranscriptionApiKey("");
              }
            }} />
            <span>单独配置转写接口</span>
          </label>
          {separateTranscription && (
            <>
              <label className="voice-share-transcription">
                <input type="checkbox" checked={shareTranscriptionKey} onChange={(event) => {
                  setShareTranscriptionKey(event.target.checked);
                  if (event.target.checked) setTranscriptionApiKey("");
                }} />
                <span>转写与整理共用 API 密钥</span>
              </label>
              {!shareTranscriptionKey && <label>
                  单独转写 API 密钥
                  <input
                    type="password"
                    value={transcriptionApiKey}
                    onChange={(event) => setTranscriptionApiKey(event.target.value)}
                    placeholder={settings?.transcriptionApiKeyConfigured ? "留空则保留账号已保存的转写密钥" : "请输入独立转写密钥"}
                    autoComplete="new-password"
                    maxLength={4096}
                  />
                </label>}
              {transcriptionMode === "compatible" && (
                <label>
                  转写兼容接口基础地址
                  <input
                    type="url"
                    value={transcriptionBaseUrl}
                    onChange={(event) => setTranscriptionBaseUrl(event.target.value)}
                    placeholder="留空使用整理接口地址"
                    maxLength={2048}
                    autoComplete="url"
                    disabled={!separateTranscription}
                  />
                </label>
              )}
            </>
          )}
          {transcriptionMode === "compatible" && (
            <label>
              转写模型
              <input
                type="text"
                value={transcriptionModel}
                onChange={(event) => setTranscriptionModel(event.target.value)}
                placeholder="填写服务商支持的音频转写模型"
                maxLength={200}
              />
            </label>
          )}
          {transcriptionMode === "deepseek-asr"
            ? <p className="voice-provider-note">使用 DeepSeek 官方 POST /v1/tools/asr，不是 OpenAI 音频接口。浏览器会将录音转为 PCM16 WAV；限制为 120 秒、8 MiB。格式或服务不可用时会明确失败，不会改发 OpenAI。</p>
            : <p className="voice-provider-note">转写通过所选 OpenAI 兼容服务的 /audio/transcriptions 接口；模型名可自行填写。未配置可用转写模型时会失败关闭，不会使用服务端密钥。</p>}
        </fieldset>
      </form>
      {loadError && <p className="voice-error" role="alert">{loadError}</p>}
      {error && <p className="voice-error" role="alert">{error}</p>}
      {message && <p className="voice-message" role="status">{message}</p>}
    </section>
  );
}
