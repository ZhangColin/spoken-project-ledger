import { pool } from "@workspace/db";
import { AppError } from "./ledger-domain/model";
import { normalizeProviderBaseUrl, type TranscriptionMode } from "./voice-task-service";

const MAX_KEY_LENGTH = 4096;
const MAX_MODEL_LENGTH = 200;

export type VoiceProviderSettingsInput = {
  apiKey?: string;
  baseUrl: string;
  model: string;
  transcriptionMode: TranscriptionMode;
  transcriptionApiKey?: string;
  transcriptionBaseUrl?: string;
  transcriptionModel: string;
  separateTranscription: boolean;
  shareTranscriptionKey: boolean;
};

export type VoiceProviderSettings = {
  apiKey: string;
  baseUrl: string;
  model: string;
  transcriptionMode: TranscriptionMode;
  transcriptionApiKey: string;
  transcriptionBaseUrl: string;
  transcriptionModel: string;
  separateTranscription: boolean;
  shareTranscriptionKey: boolean;
};

export type VoiceProviderSettingsMetadata = Omit<
  VoiceProviderSettings,
  "apiKey" | "transcriptionApiKey"
> & {
  apiKeyConfigured: boolean;
  transcriptionApiKeyConfigured: boolean;
};

export type StoredVoiceProviderSettings = {
  ownerId: string;
  baseUrl: string;
  model: string;
  transcriptionMode: TranscriptionMode;
  transcriptionBaseUrl: string;
  transcriptionModel: string;
  separateTranscription: boolean;
  shareTranscriptionKey: boolean;
  encryptedApiKey: string;
  apiKeyNonce: string;
  apiKeyAuthTag: string;
  encryptedTranscriptionKey: string | null;
  transcriptionKeyNonce: string | null;
  transcriptionKeyAuthTag: string | null;
};

export type VoiceProviderSettingsRepository = {
  get(ownerId: string): Promise<StoredVoiceProviderSettings | null>;
  put(value: StoredVoiceProviderSettings): Promise<void>;
  delete(ownerId: string): Promise<void>;
};

function settingsError(): AppError {
  return new AppError(
    503,
    "VOICE_SETTINGS_UNAVAILABLE",
    "无法读取或保存账号配置；没有使用备用密钥。",
  );
}

function storageNotReadyError(): AppError {
  return new AppError(
    503,
    "VOICE_SETTINGS_STORAGE_NOT_READY",
    "账号配置存储尚未就绪；没有保存或返回密钥。",
  );
}

function repositoryError(error: unknown): AppError {
  if (error && typeof error === "object" && "code" in error && error.code === "42P01") {
    return storageNotReadyError();
  }
  return settingsError();
}

function plainStoredKey(value: string, nonce: string, authTag: string): string {
  // Keep the existing database columns for schema compatibility. Empty nonce
  // and auth-tag fields mark values saved directly by the current code. Older
  // encrypted rows are not interpreted as usable provider keys.
  return nonce || authTag ? "" : value;
}

function validKey(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_KEY_LENGTH &&
    value.trim() === value &&
    !/[\r\n]/.test(value);
}

function validModel(value: unknown, allowEmpty = false): value is string {
  return typeof value === "string" &&
    (allowEmpty || !!value.trim()) &&
    value.length <= MAX_MODEL_LENGTH &&
    !/[\r\n]/.test(value);
}

function validateInput(value: VoiceProviderSettingsInput): Pick<
  VoiceProviderSettings,
  | "baseUrl"
  | "model"
  | "transcriptionMode"
  | "transcriptionBaseUrl"
  | "transcriptionModel"
  | "separateTranscription"
  | "shareTranscriptionKey"
> {
  let baseUrl: string;
  let transcriptionBaseUrl = "";
  try {
    baseUrl = normalizeProviderBaseUrl(value.baseUrl);
    if (value.separateTranscription && value.transcriptionMode === "compatible" && value.transcriptionBaseUrl) {
      transcriptionBaseUrl = normalizeProviderBaseUrl(value.transcriptionBaseUrl);
    }
  } catch {
    throw new AppError(400, "VOICE_CONFIG_INVALID", "整理或转写 HTTPS 地址无效；配置未保存。");
  }
  if (
    !validModel(value.model) ||
    !["compatible", "deepseek-asr"].includes(value.transcriptionMode) ||
    typeof value.separateTranscription !== "boolean" ||
    typeof value.shareTranscriptionKey !== "boolean" ||
    !value.separateTranscription && !value.shareTranscriptionKey ||
    !validModel(value.transcriptionModel, value.transcriptionMode === "deepseek-asr")
  ) {
    throw new AppError(400, "VOICE_CONFIG_INVALID", "整理或转写模型配置无效；配置未保存。");
  }
  return {
    baseUrl,
    model: value.model.trim(),
    transcriptionMode: value.transcriptionMode,
    transcriptionBaseUrl,
    transcriptionModel: value.transcriptionMode === "compatible" ? value.transcriptionModel.trim() : "",
    separateTranscription: value.separateTranscription,
    shareTranscriptionKey: value.shareTranscriptionKey,
  };
}

function metadata(settings: VoiceProviderSettings): VoiceProviderSettingsMetadata {
  return {
    baseUrl: settings.baseUrl,
    model: settings.model,
    transcriptionMode: settings.transcriptionMode,
    transcriptionBaseUrl: settings.transcriptionBaseUrl,
    transcriptionModel: settings.transcriptionModel,
    separateTranscription: settings.separateTranscription,
    shareTranscriptionKey: settings.shareTranscriptionKey,
    apiKeyConfigured: true,
    transcriptionApiKeyConfigured: !!settings.transcriptionApiKey,
  };
}

function metadataFromRow(row: StoredVoiceProviderSettings): VoiceProviderSettingsMetadata {
  return {
    baseUrl: row.baseUrl,
    model: row.model,
    transcriptionMode: row.transcriptionMode,
    transcriptionBaseUrl: row.transcriptionBaseUrl,
    transcriptionModel: row.transcriptionModel,
    separateTranscription: row.separateTranscription,
    shareTranscriptionKey: row.shareTranscriptionKey,
    apiKeyConfigured: !!plainStoredKey(row.encryptedApiKey, row.apiKeyNonce, row.apiKeyAuthTag),
    transcriptionApiKeyConfigured: !!row.encryptedTranscriptionKey &&
      !!plainStoredKey(
        row.encryptedTranscriptionKey,
        row.transcriptionKeyNonce ?? "",
        row.transcriptionKeyAuthTag ?? "",
      ),
  };
}

function createDatabaseRepository(): VoiceProviderSettingsRepository {
  return {
    async get(ownerId) {
      const result = await pool.query<{
        owner_id: string;
        base_url: string;
        model: string;
        transcription_mode: TranscriptionMode;
        transcription_base_url: string;
        transcription_model: string;
        separate_transcription: boolean;
        share_transcription_key: boolean;
        encrypted_api_key: string;
        api_key_nonce: string;
        api_key_auth_tag: string;
        encrypted_transcription_key: string | null;
        transcription_key_nonce: string | null;
        transcription_key_auth_tag: string | null;
      }>(
        `SELECT owner_id, base_url, model, transcription_mode,
                transcription_base_url, transcription_model, separate_transcription, share_transcription_key,
                encrypted_api_key, api_key_nonce, api_key_auth_tag,
                encrypted_transcription_key, transcription_key_nonce, transcription_key_auth_tag
         FROM voice_provider_settings
         WHERE owner_id = $1`,
        [ownerId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        ownerId: row.owner_id,
        baseUrl: row.base_url,
        model: row.model,
        transcriptionMode: row.transcription_mode,
        transcriptionBaseUrl: row.transcription_base_url,
        transcriptionModel: row.transcription_model,
        separateTranscription: row.separate_transcription,
        shareTranscriptionKey: row.share_transcription_key,
        encryptedApiKey: row.encrypted_api_key,
        apiKeyNonce: row.api_key_nonce,
        apiKeyAuthTag: row.api_key_auth_tag,
        encryptedTranscriptionKey: row.encrypted_transcription_key,
        transcriptionKeyNonce: row.transcription_key_nonce,
        transcriptionKeyAuthTag: row.transcription_key_auth_tag,
      };
    },
    async put(value) {
      await pool.query(
        `INSERT INTO voice_provider_settings (
           owner_id, base_url, model, transcription_mode,
           transcription_base_url, transcription_model, separate_transcription, share_transcription_key,
           encrypted_api_key, api_key_nonce, api_key_auth_tag,
           encrypted_transcription_key, transcription_key_nonce, transcription_key_auth_tag,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
         ON CONFLICT (owner_id) DO UPDATE SET
           base_url = EXCLUDED.base_url,
           model = EXCLUDED.model,
           transcription_mode = EXCLUDED.transcription_mode,
           transcription_base_url = EXCLUDED.transcription_base_url,
           transcription_model = EXCLUDED.transcription_model,
           separate_transcription = EXCLUDED.separate_transcription,
           share_transcription_key = EXCLUDED.share_transcription_key,
           encrypted_api_key = EXCLUDED.encrypted_api_key,
           api_key_nonce = EXCLUDED.api_key_nonce,
           api_key_auth_tag = EXCLUDED.api_key_auth_tag,
           encrypted_transcription_key = EXCLUDED.encrypted_transcription_key,
           transcription_key_nonce = EXCLUDED.transcription_key_nonce,
           transcription_key_auth_tag = EXCLUDED.transcription_key_auth_tag,
           updated_at = NOW()`,
        [
          value.ownerId,
          value.baseUrl,
          value.model,
          value.transcriptionMode,
          value.transcriptionBaseUrl,
          value.transcriptionModel,
          value.separateTranscription,
          value.shareTranscriptionKey,
          value.encryptedApiKey,
          value.apiKeyNonce,
          value.apiKeyAuthTag,
          value.encryptedTranscriptionKey,
          value.transcriptionKeyNonce,
          value.transcriptionKeyAuthTag,
        ],
      );
    },
    async delete(ownerId) {
      await pool.query("DELETE FROM voice_provider_settings WHERE owner_id = $1", [ownerId]);
    },
  };
}

export function createVoiceProviderSettingsService(options: {
  repository?: VoiceProviderSettingsRepository;
} = {}) {
  const repository = options.repository ?? createDatabaseRepository();
  async function settingsFromRow(row: StoredVoiceProviderSettings): Promise<VoiceProviderSettings> {
    const apiKey = plainStoredKey(row.encryptedApiKey, row.apiKeyNonce, row.apiKeyAuthTag);
    const transcriptionApiKey = !row.shareTranscriptionKey && row.encryptedTranscriptionKey
      ? plainStoredKey(
          row.encryptedTranscriptionKey,
          row.transcriptionKeyNonce ?? "",
          row.transcriptionKeyAuthTag ?? "",
        )
      : "";
    if (!validKey(apiKey) || !row.shareTranscriptionKey && !validKey(transcriptionApiKey)) {
      throw settingsError();
    }
    return {
      apiKey,
      baseUrl: row.baseUrl,
      model: row.model,
      transcriptionMode: row.transcriptionMode,
      transcriptionApiKey,
      transcriptionBaseUrl: row.transcriptionBaseUrl,
      transcriptionModel: row.transcriptionModel,
      separateTranscription: row.separateTranscription,
      shareTranscriptionKey: row.shareTranscriptionKey,
    };
  }

  return {
    async load(ownerId: string): Promise<VoiceProviderSettings | null> {
      let row: StoredVoiceProviderSettings | null;
      try {
        row = await repository.get(ownerId);
      } catch (error) {
        throw repositoryError(error);
      }
      return row ? settingsFromRow(row) : null;
    },

    async getMetadata(ownerId: string): Promise<VoiceProviderSettingsMetadata | null> {
      let row: StoredVoiceProviderSettings | null;
      try {
        row = await repository.get(ownerId);
      } catch (error) {
        throw repositoryError(error);
      }
      if (!row) return null;
      return metadataFromRow(row);
    },

    async save(ownerId: string, input: VoiceProviderSettingsInput): Promise<VoiceProviderSettingsMetadata> {
      const normalized = validateInput(input);
      let previousRow: StoredVoiceProviderSettings | null;
      try {
        previousRow = await repository.get(ownerId);
      } catch (error) {
        throw repositoryError(error);
      }
      const previous = previousRow ? await settingsFromRow(previousRow).catch(() => null) : null;
      const apiKey = input.apiKey === undefined || input.apiKey === ""
        ? previous?.apiKey
        : input.apiKey;
      if (!validKey(apiKey)) {
        throw new AppError(409, "VOICE_CONFIG_REQUIRED", "请先填写整理 API 密钥；配置未保存。");
      }

      const transcriptionApiKey = !normalized.shareTranscriptionKey
        ? input.transcriptionApiKey === undefined || input.transcriptionApiKey === ""
          ? previous?.transcriptionApiKey || ""
          : input.transcriptionApiKey
        : "";
      if (!normalized.shareTranscriptionKey && !transcriptionApiKey) {
        throw new AppError(409, "VOICE_CONFIG_REQUIRED", "请填写单独的转写 API 密钥，或选择与整理共用密钥；配置未保存。");
      }
      if (transcriptionApiKey && !validKey(transcriptionApiKey)) {
        throw new AppError(400, "VOICE_CONFIG_INVALID", "转写 API 密钥格式无效；配置未保存。");
      }
      const settings: VoiceProviderSettings = {
        apiKey,
        ...normalized,
        transcriptionApiKey,
      };
      try {
        await repository.put({
          ownerId,
          ...normalized,
          ...{
            // Keep the existing schema columns but store the account's own
            // key values directly. Empty nonce/tag fields mark this format.
            encryptedApiKey: apiKey,
            apiKeyNonce: "",
            apiKeyAuthTag: "",
            encryptedTranscriptionKey: transcriptionApiKey || null,
            transcriptionKeyNonce: transcriptionApiKey ? "" : null,
            transcriptionKeyAuthTag: transcriptionApiKey ? "" : null,
          },
        });
      } catch (error) {
        throw repositoryError(error);
      }
      return metadata(settings);
    },

    async delete(ownerId: string): Promise<void> {
      try {
        await repository.delete(ownerId);
      } catch (error) {
        throw repositoryError(error);
      }
    },
  };
}

export const voiceProviderSettingsService = createVoiceProviderSettingsService();
