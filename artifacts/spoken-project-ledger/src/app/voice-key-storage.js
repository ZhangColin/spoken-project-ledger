export const VOICE_SETTINGS_SESSION_KEY = "spoken-ledger.voice-provider-settings";

const MAX_MODEL_LENGTH = 200;

function validBaseUrl(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" &&
      !!url.hostname &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (!url.port || url.port === "443");
  } catch {
    return false;
  }
}

function validModel(value) {
  return typeof value === "string" &&
    !!value.trim() &&
    value.trim().length <= MAX_MODEL_LENGTH &&
    !/[\r\n]/.test(value);
}

function safeSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (
    !validBaseUrl(value.baseUrl) ||
    !validModel(value.model) ||
    !["compatible", "deepseek-asr"].includes(value.transcriptionMode) ||
    typeof value.separateTranscription !== "boolean" ||
    typeof value.shareTranscriptionKey !== "boolean" ||
    !value.separateTranscription && !value.shareTranscriptionKey ||
    typeof value.apiKeyConfigured !== "boolean" ||
    typeof value.transcriptionApiKeyConfigured !== "boolean" ||
    value.transcriptionMode === "compatible" && !validModel(value.transcriptionModel) ||
    value.separateTranscription && value.transcriptionMode === "compatible" &&
      value.transcriptionBaseUrl && !validBaseUrl(value.transcriptionBaseUrl)
  ) return null;
  return {
    baseUrl: value.baseUrl,
    model: value.model,
    transcriptionMode: value.transcriptionMode,
    transcriptionBaseUrl: value.transcriptionBaseUrl || "",
    transcriptionModel: value.transcriptionModel || "",
    separateTranscription: value.separateTranscription,
    shareTranscriptionKey: value.shareTranscriptionKey,
    apiKeyConfigured: value.apiKeyConfigured,
    transcriptionApiKeyConfigured: value.transcriptionApiKeyConfigured,
  };
}

function readRaw(storage) {
  try {
    const raw = storage.getItem(VOICE_SETTINGS_SESSION_KEY);
    if (!raw) return null;
    return safeSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function readVoiceSettings(storage) {
  return readRaw(storage);
}

export function saveVoiceSettings(storage, value) {
  const settings = safeSettings(value);
  if (!settings) return false;
  try {
    storage.setItem(VOICE_SETTINGS_SESSION_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

export function clearVoiceSettings(storage) {
  try {
    storage.removeItem(VOICE_SETTINGS_SESSION_KEY);
  } catch {
    // Server account settings remain authoritative.
  }
}

export function isVoiceSettingsValid(value) {
  return !!safeSettings(value);
}
