import multer from "multer";
import { Router, type IRouter, type RequestHandler } from "express";
import { AppError } from "../lib/ledger-domain/model";
import {
  listProviderModels,
  organizeVoiceAudio,
  organizeVoiceTranscript,
  transcribeVoiceAudio,
} from "../lib/voice-task-service";
import {
  voiceProviderSettingsService,
  type VoiceProviderSettingsInput,
} from "../lib/voice-provider-settings-service";
import { readLedger, type LedgerRow } from "../lib/ledger-store";
import {
  ensureAccount,
  requireUser,
  verifyAccountScope,
  verifySameOrigin,
} from "../lib/auth";
import { isSafeProviderBaseUrl } from "../lib/provider-url-safety";

const allowedAudioTypes = new Set([
  "audio/webm",
  "audio/mp4",
  "audio/ogg",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
]);

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1, fields: 8 },
});

export type VoiceRouterDependencies = {
  ensureAccount(ownerId: string): Promise<void>;
  readLedger(ownerId: string): Promise<LedgerRow | null>;
  organizeVoiceAudio: typeof organizeVoiceAudio;
  organizeVoiceTranscript: typeof organizeVoiceTranscript;
  transcribeVoiceAudio: typeof transcribeVoiceAudio;
  listProviderModels: typeof listProviderModels;
  isSafeProviderBaseUrl(value: string): Promise<boolean>;
  voiceSettings: typeof voiceProviderSettingsService;
};

export function createVoiceRouter(
  overrides: Partial<VoiceRouterDependencies> = {},
): IRouter {
  const dependencies: VoiceRouterDependencies = {
    ensureAccount,
    readLedger,
    organizeVoiceAudio,
    organizeVoiceTranscript,
    transcribeVoiceAudio,
    listProviderModels,
    isSafeProviderBaseUrl,
    voiceSettings: voiceProviderSettingsService,
    ...overrides,
  };
  const router: IRouter = Router();

  const getUser: RequestHandler = async (req, res, next) => {
    const userId = requireUser(req, res);
    if (!userId) return;
    res.locals.userId = userId;
    try {
      await dependencies.ensureAccount(userId);
      next();
    } catch (error) {
      next(error);
    }
  };

  const scopedUser: RequestHandler = (req, res, next) => {
    if (!verifySameOrigin(req)) {
      res.status(403).json({ error: "ORIGIN_REJECTED", message: "请求来源无效。" });
      return;
    }
    if (!verifyAccountScope(req, res, res.locals.userId as string)) return;
    next();
  };

  router.get(
    "/voice/settings",
    getUser,
    scopedUser,
    async (_req, res, next): Promise<void> => {
      try {
        const settings = await dependencies.voiceSettings.getMetadata(res.locals.userId as string);
        res.setHeader("Cache-Control", "no-store");
        res.json({ settings });
      } catch (error) {
        next(error);
      }
    },
  );

  router.put(
    "/voice/settings",
    getUser,
    scopedUser,
    async (req, res, next): Promise<void> => {
      try {
        const body = req.body;
        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => ![
            "base_url",
            "model",
            "transcription_mode",
            "transcription_base_url",
            "transcription_model",
            "separate_transcription",
            "share_transcription_key",
          ].includes(key))
        ) {
          throw new AppError(400, "VOICE_CONFIG_INVALID", "语音配置格式无效；配置未保存。");
        }
        const apiKey = req.get("X-Voice-API-Key");
        const transcriptionApiKey = req.get("X-Voice-Transcription-Key");
        const input: VoiceProviderSettingsInput = {
          ...(apiKey ? { apiKey } : {}),
          baseUrl: body.base_url,
          model: body.model,
          transcriptionMode: body.transcription_mode,
          ...(transcriptionApiKey ? { transcriptionApiKey } : {}),
          transcriptionBaseUrl: body.transcription_base_url,
          transcriptionModel: body.transcription_model,
          separateTranscription: body.separate_transcription,
          shareTranscriptionKey: body.share_transcription_key,
        };
        const settings = await dependencies.voiceSettings.save(res.locals.userId as string, input);
        res.setHeader("Cache-Control", "no-store");
        res.json({ settings });
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/voice/settings",
    getUser,
    scopedUser,
    async (_req, res, next): Promise<void> => {
      try {
        await dependencies.voiceSettings.delete(res.locals.userId as string);
        res.setHeader("Cache-Control", "no-store");
        res.status(204).end();
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/voice/provider/models",
    getUser,
    scopedUser,
    async (req, res, next): Promise<void> => {
      try {
        const submittedApiKey = req.get("X-Voice-API-Key");
        const savedSettings = !submittedApiKey && req.body?.use_saved_key === true
          ? await dependencies.voiceSettings.load(res.locals.userId as string)
          : null;
        const apiKey = submittedApiKey || savedSettings?.apiKey;
        const baseUrl = req.body?.base_url;
        if (
          typeof apiKey !== "string" ||
          !apiKey.length ||
          apiKey.length > 4096 ||
          apiKey.trim() !== apiKey ||
          /[\r\n]/.test(apiKey)
        ) {
          throw new AppError(409, "VOICE_CONFIG_REQUIRED", "请先填写 API 密钥。");
        }
        if (typeof baseUrl !== "string" || baseUrl.length > 2048) {
          throw new AppError(400, "PROVIDER_URL_INVALID", "请填写接口基础地址。");
        }
        if (!await dependencies.isSafeProviderBaseUrl(baseUrl)) {
          throw new AppError(400, "PROVIDER_URL_UNSAFE", "该接口地址不可安全连接；请使用可公开访问的 HTTPS 服务地址。");
        }
        const models = await dependencies.listProviderModels({ apiKey, baseUrl });
        res.setHeader("Cache-Control", "no-store");
        res.json({ models });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/voice/transcribe",
    getUser,
    scopedUser,
    audioUpload.single("audio"),
    async (req, res, next): Promise<void> => {
      try {
        const file = req.file;
        const mimeType = file?.mimetype.split(";")[0]?.trim().toLowerCase();
        if (!file || !mimeType || !allowedAudioTypes.has(mimeType)) {
          throw new AppError(400, "VOICE_FORMAT_UNSUPPORTED", "请选择浏览器支持的音频录音。");
        }
        const settings = await dependencies.voiceSettings.load(res.locals.userId as string);
        if (!settings?.apiKey) {
          throw new AppError(409, "VOICE_CONFIG_REQUIRED", "请先保存账号级转写密钥；没有备用密钥。");
        }
        if (settings.transcriptionMode === "compatible" &&
            !await dependencies.isSafeProviderBaseUrl(settings.transcriptionBaseUrl || settings.baseUrl)) {
          throw new AppError(400, "PROVIDER_URL_UNSAFE", "转写接口地址不可安全连接；请检查已保存设置。");
        }
        const ledger = await dependencies.readLedger(res.locals.userId as string);
        if (!ledger) throw new AppError(409, "NOT_INITIALIZED", "请先创建个人空间。");
        const transcript = await dependencies.transcribeVoiceAudio({
          apiKey: settings.apiKey,
          baseUrl: settings.baseUrl,
          transcriptionMode: settings.transcriptionMode,
          transcriptionApiKey: settings.transcriptionApiKey,
          transcriptionBaseUrl: settings.transcriptionBaseUrl,
          transcriptionModel: settings.transcriptionModel,
          audio: file.buffer,
          mimeType,
        });
        if (transcript.length > 5000) {
          throw new AppError(422, "VOICE_TRANSCRIPT_TOO_LONG_TO_SAVE", "转写文本超过操作记录可保存长度；没有保存记录。");
        }
        res.setHeader("Cache-Control", "no-store");
        res.json({ transcript, base_version: ledger.revision });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/voice/organize-transcript",
    getUser,
    scopedUser,
    async (req, res, next): Promise<void> => {
      try {
        const transcript = req.body?.transcript;
        const projectId = req.body?.project_id;
        if (typeof transcript !== "string" || !transcript.trim() ||
            transcript.length > 12_000 || typeof projectId !== "string" ||
            !projectId.trim() || projectId.length > 100) {
          throw new AppError(400, "VOICE_FIELDS_INVALID", "转写文本或项目选择无效。");
        }
        const settings = await dependencies.voiceSettings.load(res.locals.userId as string);
        if (!settings?.apiKey) {
          throw new AppError(409, "VOICE_CONFIG_REQUIRED", "请先保存账号级整理密钥；没有备用密钥。");
        }
        if (!await dependencies.isSafeProviderBaseUrl(settings.baseUrl)) {
          throw new AppError(400, "PROVIDER_URL_UNSAFE", "整理接口地址不可安全连接；请检查已保存设置。");
        }
        const ledger = await dependencies.readLedger(res.locals.userId as string);
        if (!ledger) throw new AppError(409, "NOT_INITIALIZED", "请先创建个人空间。");
        const project = ledger.data.projects.find(
          (item) => item.id === projectId && item.status !== "archived",
        );
        if (!project) throw new AppError(400, "VOICE_PROJECT_INVALID", "所选项目不存在或已归档。");
        const organized = await dependencies.organizeVoiceTranscript({
          apiKey: settings.apiKey,
          baseUrl: settings.baseUrl,
          model: settings.model,
          transcript: transcript.trim(),
          projectId: project.id,
          ledger: ledger.data,
        });
        res.setHeader("Cache-Control", "no-store");
        res.json({ transcript: transcript.trim(), ...organized, base_version: ledger.revision });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/voice/organize",
    getUser,
    scopedUser,
    audioUpload.single("audio"),
    async (req, res, next): Promise<void> => {
      try {
        const file = req.file;
        const mimeType = file?.mimetype.split(";")[0]?.trim().toLowerCase();
        if (!file || !mimeType || !allowedAudioTypes.has(mimeType)) {
          throw new AppError(400, "VOICE_FORMAT_UNSUPPORTED", "请选择浏览器支持的音频录音。");
        }

        const submittedApiKey = req.get("X-Voice-API-Key");
        const savedSettings = submittedApiKey
          ? null
          : await dependencies.voiceSettings.load(res.locals.userId as string);
        const apiKey = submittedApiKey || savedSettings?.apiKey;
        if (
          typeof apiKey !== "string" ||
          !apiKey.length ||
          apiKey.length > 4096 ||
          apiKey.trim() !== apiKey ||
          /[\r\n]/.test(apiKey)
        ) {
          throw new AppError(
            409,
            "VOICE_CONFIG_REQUIRED",
            "请先在账号设置中保存 API 密钥；没有服务端备用密钥。",
          );
        }

        const baseUrl = savedSettings?.baseUrl ?? req.body?.base_url;
        const model = savedSettings?.model ?? req.body?.model;
        const transcriptionMode = savedSettings?.transcriptionMode ?? req.body?.transcription_mode;
        const transcriptionModel = savedSettings?.transcriptionModel ?? req.body?.transcription_model;
        const transcriptionBaseUrl = savedSettings?.transcriptionBaseUrl ?? req.body?.transcription_base_url;
        if (typeof baseUrl !== "string" || typeof model !== "string" ||
            (transcriptionMode !== "compatible" && transcriptionMode !== "deepseek-asr") ||
            typeof transcriptionModel !== "string" && transcriptionMode === "compatible" ||
            transcriptionBaseUrl !== undefined && typeof transcriptionBaseUrl !== "string") {
          throw new AppError(409, "VOICE_CONFIG_REQUIRED", "语音整理或转写配置不完整；没有备用服务。");
        }
        if (!await dependencies.isSafeProviderBaseUrl(baseUrl)) {
          throw new AppError(400, "PROVIDER_URL_UNSAFE", "整理接口地址不可安全连接；请使用可公开访问的 HTTPS 服务地址。");
        }
        if (
          transcriptionMode === "compatible" &&
          !await dependencies.isSafeProviderBaseUrl(transcriptionBaseUrl || baseUrl)
        ) {
          throw new AppError(400, "PROVIDER_URL_UNSAFE", "转写接口地址不可安全连接；请使用可公开访问的 HTTPS 服务地址。");
        }
        const submittedTranscriptionApiKey = req.get("X-Voice-Transcription-Key");
        const transcriptionApiKey = savedSettings
          ? savedSettings.transcriptionApiKey
          : submittedTranscriptionApiKey;
        if (
          transcriptionApiKey !== undefined &&
          transcriptionApiKey !== "" &&
          (transcriptionApiKey.length === 0 ||
            transcriptionApiKey.length > 4096 ||
            transcriptionApiKey.trim() !== transcriptionApiKey ||
            /[\r\n]/.test(transcriptionApiKey))
        ) {
          throw new AppError(409, "VOICE_CONFIG_REQUIRED", "转写 API 密钥格式无效。");
        }

        const projectId = req.body?.project_id;
        if (typeof projectId !== "string" || !projectId.trim() || projectId.length > 100) {
          throw new AppError(400, "VOICE_PROJECT_REQUIRED", "请先选择任务所属项目。");
        }

        const ownerId = res.locals.userId as string;
        const ledger = await dependencies.readLedger(ownerId);
        if (!ledger) {
          throw new AppError(409, "NOT_INITIALIZED", "请先创建个人空间。");
        }
        const project = ledger.data.projects.find(
          (item) => item.id === projectId && item.status !== "archived",
        );
        if (!project) {
          throw new AppError(400, "VOICE_PROJECT_INVALID", "所选项目不存在或已归档。");
        }

        const result = await dependencies.organizeVoiceAudio({
          apiKey,
          baseUrl,
          model,
          transcriptionMode,
          ...(transcriptionApiKey ? { transcriptionApiKey } : {}),
          ...(typeof transcriptionBaseUrl === "string" && transcriptionBaseUrl
            ? { transcriptionBaseUrl }
            : {}),
          ...(typeof transcriptionModel === "string" && transcriptionModel
            ? { transcriptionModel }
            : {}),
          audio: file.buffer,
          mimeType,
          projectId: project.id,
          ledger: ledger.data,
        });
        res.setHeader("Cache-Control", "no-store");
        res.json({ ...result, base_version: ledger.revision });
      } catch (error) {
        next(error);
      }
    },
  );

  router.use((
    error: unknown,
    _req: Parameters<RequestHandler>[0],
    res: Parameters<RequestHandler>[1],
    next: Parameters<RequestHandler>[2],
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === "LIMIT_FILE_SIZE";
      res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? "VOICE_TOO_LARGE" : "VOICE_UPLOAD_INVALID",
        message: tooLarge ? "录音最大支持 15 MB；DeepSeek 转写另限 8 MiB。" : "录音上传格式无效。",
      });
      return;
    }
    if (error instanceof AppError) {
      res.status(error.status).json({ error: error.code, message: error.message, ...error.details });
      return;
    }
    next(error);
  });

  return router;
}

export default createVoiceRouter();
