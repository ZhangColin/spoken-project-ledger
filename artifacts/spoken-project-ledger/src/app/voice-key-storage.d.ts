export type VoiceTranscriptionMode = "compatible" | "deepseek-asr";
export type VoiceSettings = {
  baseUrl: string;
  model: string;
  transcriptionMode: VoiceTranscriptionMode;
  transcriptionBaseUrl: string;
  transcriptionModel: string;
  separateTranscription: boolean;
  shareTranscriptionKey: boolean;
  apiKeyConfigured: boolean;
  transcriptionApiKeyConfigured: boolean;
};
export type VoiceSettingsDraft = VoiceSettings & {
  apiKey?: string;
  transcriptionApiKey?: string;
};
export const VOICE_SETTINGS_SESSION_KEY: string;
export function readVoiceSettings(storage: Pick<Storage, "getItem">): VoiceSettings | null;
export function saveVoiceSettings(storage: Pick<Storage, "setItem">, value: VoiceSettingsDraft): boolean;
export function clearVoiceSettings(storage: Pick<Storage, "removeItem">): void;
export function isVoiceSettingsValid(value: unknown): value is VoiceSettings;
