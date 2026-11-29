import {
  clearVoiceSettings,
  isVoiceSettingsValid,
  readVoiceSettings,
  saveVoiceSettings,
} from "./voice-key-storage.js";

function responseError(payload, status, fallback) {
  const message = payload && typeof payload === "object" && typeof payload.message === "string"
    ? payload.message
    : fallback;
  return Object.assign(new Error(message), { status });
}

async function readJson(response) {
  return response.json().catch(() => null);
}

function statusOf(error) {
  return error && typeof error === "object" && "status" in error &&
    typeof error.status === "number"
    ? error.status
    : undefined;
}

function clearSafely(storage) {
  try {
    clearVoiceSettings(storage);
  } catch {
    // Server state remains authoritative if browser storage is unavailable.
  }
}

export async function loadAccountVoiceSettings(fetcher, storage, scope) {
  const cached = readVoiceSettings(storage);
  try {
    const response = await fetcher("/api/voice/settings", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-Ledger-Account-Scope": scope },
    });
    const payload = await readJson(response);
    if (!response.ok) {
      throw responseError(payload, response.status, `无法读取账号配置（HTTP ${response.status}）。`);
    }
    if (!payload || typeof payload !== "object" || !("settings" in payload)) {
      throw new Error("服务端没有返回账号配置状态；读取未完成。");
    }
    if (payload.settings === null) {
      clearSafely(storage);
      return { settings: null, error: null, unauthorized: false };
    }
    if (!isVoiceSettingsValid(payload.settings)) {
      throw new Error("服务端账号配置格式无效；读取未完成。");
    }
    saveVoiceSettings(storage, payload.settings);
    return { settings: payload.settings, error: null, unauthorized: false };
  } catch (error) {
    if (statusOf(error) === 401) {
      clearSafely(storage);
      return {
        settings: null,
        error: "登录已失效，请重新登录后读取账号配置。",
        unauthorized: true,
      };
    }
    const detail = error instanceof Error ? error.message : "账号配置读取失败。";
    return {
      settings: cached,
      error: `${detail} 当前仅保留上次成功读取的状态；录音和配置操作已禁用。`,
      unauthorized: false,
    };
  }
}

export async function saveAccountVoiceSettings(fetcher, storage, scope, input) {
  const response = await fetcher("/api/voice/settings", {
    method: "PUT",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "X-Ledger-Account-Scope": scope,
      ...(input.apiKey ? { "X-Voice-API-Key": input.apiKey } : {}),
      ...(input.transcriptionApiKey
        ? { "X-Voice-Transcription-Key": input.transcriptionApiKey }
        : {}),
    },
    body: JSON.stringify(input.settings),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    throw responseError(payload, response.status, `账号配置保存失败（HTTP ${response.status}）。`);
  }
  if (!payload || typeof payload !== "object" || !isVoiceSettingsValid(payload.settings)) {
    throw new Error("服务未返回有效的账号配置状态；没有显示保存成功。");
  }
  saveVoiceSettings(storage, payload.settings);
  return payload.settings;
}
