import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import multer from "multer";
import { Router, type IRouter, type RequestHandler } from "express";
import { pool } from "@workspace/db";
import {
  AppError,
  type Submit,
} from "../lib/ledger-domain/model";
import { buildIntakePreview, type IntakePreviewInput } from "../lib/ledger-domain/intake";
import type { IntakeImage } from "../lib/ledger-domain/intake-types";
import { ObjectPermission } from "../lib/objectAcl";
import { ObjectNotFoundError, ObjectStorageService } from "../lib/objectStorage";
import {
  commitOperation,
  findOperation,
  readLedger,
  type VerifiedImage,
} from "../lib/ledger-store";
import {
  ensureAccount,
  getAccountScope,
  requireUser,
  verifyAccountScope,
  verifySameOrigin,
} from "../lib/auth";
import { isSafeProviderBaseUrl } from "../lib/provider-url-safety";
import { recognizeIntakeImage } from "../lib/image-recognition-service";
import { voiceProviderSettingsService } from "../lib/voice-provider-settings-service";

const objectStorage = new ObjectStorageService();
const MAX_IMAGE_BYTES = 1_500_000;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const imageRecognitionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 4 },
});

type IntakeRouterDependencies = {
  ensureAccount: typeof ensureAccount;
  readLedger: typeof readLedger;
  voiceSettings: typeof voiceProviderSettingsService;
  isSafeProviderBaseUrl: typeof isSafeProviderBaseUrl;
  recognizeImage: typeof recognizeIntakeImage;
};

export function createIntakeRouter(overrides: Partial<IntakeRouterDependencies> = {}): IRouter {
  const dependencies: IntakeRouterDependencies = {
    ensureAccount,
    readLedger,
    voiceSettings: voiceProviderSettingsService,
    isSafeProviderBaseUrl,
    recognizeImage: recognizeIntakeImage,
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

const asyncRoute = (handler: RequestHandler): RequestHandler => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

router.get(
  "/intake/capabilities",
  getUser,
  asyncRoute(async (_req, res) => {
    const userId = res.locals.userId as string;
    const settings = await dependencies.voiceSettings.getMetadata(userId);
    const configured = !!settings?.apiKeyConfigured &&
      !!settings.model.trim() &&
      !!settings.baseUrl.trim();
    let provider = "none";
    if (configured && settings) {
      try {
        provider = new URL(settings.baseUrl).hostname;
      } catch {
        provider = "已保存服务";
      }
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      vision: {
        configured: !!settings?.apiKeyConfigured,
        enabled: configured,
        provider,
        model: settings?.model || "",
        pricing_text: "费用按服务商价格计算。",
        retention_text: "图片内容由所选服务商处理；只有确认保存事项时，原图才上传到本人私有存储。",
        max_daily_requests: null,
      },
      max_image_bytes: MAX_IMAGE_BYTES,
      allowed_types: IMAGE_TYPES,
      storage_text: "图片先保存在本人浏览器草稿；确认保存时上传到私有存储，并与本人的事项关联。",
      draft_scope: getAccountScope(userId),
    });
  }),
);

router.post(
  "/intake/preview",
  getUser,
  scopedUser,
  asyncRoute(async (req, res) => {
    const ledger = await dependencies.readLedger(res.locals.userId as string);
    if (!ledger) throw new AppError(409, "NOT_INITIALIZED", "请先创建个人空间。");
    const body = req.body as Record<string, unknown>;
    const input = parseJsonField<IntakePreviewInput>(body.draft_json, "draft_json");
    const imageValue = typeof body.image_meta_json === "string" && body.image_meta_json
      ? parseJsonField<IntakeImage>(body.image_meta_json, "image_meta_json")
      : null;
    const userId = res.locals.userId as string;
    const image = imageValue ? validateImageMeta(imageValue, getAccountScope(userId)) : null;
    res.json(
      buildIntakePreview(
        ledger.data,
        ledger.revision,
        input,
        image,
        new Date().toISOString(),
      ),
    );
  }),
);

router.post(
  "/intake/commit",
  getUser,
  scopedUser,
  asyncRoute(async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const request = parseJsonField<Submit>(body.payload_json, "payload_json");
    // A bare `null` payload used to reach findOperation() and surface as a 500.
    if (!request || typeof request !== "object" || typeof request.operation_id !== "string") {
      throw new AppError(400, "INVALID_INTAKE", "提交内容格式无效。");
    }
    const upload = typeof body.upload_json === "string"
      ? parseJsonField<StoredImageUpload | null>(body.upload_json, "upload_json")
      : null;
    if (upload !== null && (typeof upload !== "object" || typeof upload.objectPath !== "string" || !upload.image)) {
      throw new AppError(400, "INVALID_INTAKE", "图片上传信息格式无效。");
    }
    const userId = res.locals.userId as string;

    // An uncertain retry may arrive after the original transaction committed
    // and removed its one-time upload ticket. Check the operation first.
    if (await findOperation(userId, request.operation_id)) {
      const receipt = await commitOperation(userId, request);
      res.json(receipt);
      return;
    }

    let verifiedImage: VerifiedImage | undefined;
    if (upload) {
      const image = validateImageMeta(upload.image, getAccountScope(userId));
      const result = await pool.query<{
        file_name: string;
        byte_size: number;
        mime_type: string;
      }>(
        `SELECT file_name, byte_size, mime_type FROM pending_uploads
         WHERE owner_id = $1 AND object_path = $2`,
        [userId, upload.objectPath],
      );
      const ticket = result.rows[0];
      if (!ticket) throw new AppError(403, "UPLOAD_NOT_OWNED", "图片上传记录不属于当前账号或已过期。");
      if (
        ticket.byte_size !== image.byte_size ||
        ticket.mime_type !== image.mime_type ||
        image.byte_size > MAX_IMAGE_BYTES
      ) {
        throw new AppError(400, "UPLOAD_METADATA", "图片大小或类型与上传记录不匹配。");
      }
      const objectFile = await objectStorage.getObjectEntityFile(upload.objectPath);
      const [metadata] = await objectFile.getMetadata();
      const actualSize = Number(metadata.size);
      const actualType = metadata.contentType;
      if (actualSize !== image.byte_size || actualType !== image.mime_type) {
        throw new AppError(400, "UPLOAD_CONTENT", "上传后的图片与预览信息不匹配。");
      }
      const [bytes] = await objectFile.download();
      const actualHash = createHash("sha256").update(bytes).digest("hex");
      if (actualHash !== image.sha256 || !hasImageSignature(bytes, image.mime_type)) {
        throw new AppError(400, "UPLOAD_HASH", "原图校验失败；没有保存事项。");
      }
      // Move the verified bytes to an immutable key before anything is recorded.
      // The presigned PUT the browser used targets the original key, which is
      // deleted, so a later replay of that URL cannot replace stored bytes. The
      // owner ACL is applied to the copy only, never to the writable upload key.
      const finalPath = await objectStorage.finalizeVerifiedUpload(upload.objectPath, userId);
      verifiedImage = {
        id: image.id,
        sha256: image.sha256,
        mimeType: image.mime_type,
        byteSize: image.byte_size,
        objectPath: finalPath,
        ticketPath: upload.objectPath,
      };
    }

    let receipt: Record<string, unknown>;
    try {
      receipt = await commitOperation(userId, request, verifiedImage);
    } catch (error) {
      // Nothing was recorded: drop the verified copy so a rejected commit cannot
      // leave an orphan object behind. The ticket row expires via the TTL sweep.
      if (verifiedImage) {
        await objectStorage.deletePendingUploadObject(verifiedImage.objectPath).catch(() => undefined);
      }
      throw error;
    }
    res.status(receipt.duplicate ? 200 : 201).json(receipt);
  }),
);

router.post(
  "/intake/recognize",
  getUser,
  scopedUser,
  imageRecognitionUpload.single("image"),
  async (req, res, next): Promise<void> => {
    try {
      const file = req.file;
      const mimeType = file?.mimetype.split(";")[0]?.trim().toLowerCase();
      const note = req.body?.note;
      if (!file || !mimeType || !IMAGE_TYPES.includes(mimeType) ||
          !hasImageSignature(file.buffer, mimeType)) {
        throw new AppError(400, "VISION_IMAGE_INVALID", "请选择有效的 PNG、JPEG 或 WEBP 图片。");
      }
      if (typeof note !== "string" || note.length > 2_000) {
        throw new AppError(400, "VISION_NOTE_INVALID", "图片补充说明无效或过长。");
      }
      const userId = res.locals.userId as string;
      const settings = await dependencies.voiceSettings.load(userId);
      if (!settings?.apiKey) {
        throw new AppError(409, "VOICE_CONFIG_REQUIRED", "请先保存账号级整理密钥；没有服务端备用密钥。");
      }
      if (!settings.model.trim()) {
        throw new AppError(409, "VOICE_CONFIG_REQUIRED", "请先保存整理模型；没有切换模型。");
      }
      if (!await dependencies.isSafeProviderBaseUrl(settings.baseUrl)) {
        throw new AppError(400, "PROVIDER_URL_UNSAFE", "当前账号保存的接口地址不可安全连接；没有改用其他服务。");
      }

      const result = await dependencies.recognizeImage({
        apiKey: settings.apiKey,
        baseUrl: settings.baseUrl,
        model: settings.model,
        mimeType,
        image: file.buffer,
        note,
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  "/intake/codex-result",
  getUser,
  scopedUser,
  (_req, res) => {
    res.status(503).json({
      error: "LOCAL_BRIDGE_UNAVAILABLE",
      message: "本机 Codex 桥接在当前自托管版本中不可用；请改用语音或文字录入。",
    });
  },
);

router.get(
  "/images/:imageId",
  getUser,
  asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const result = await pool.query<{ object_path: string }>(
      "SELECT object_path FROM images WHERE owner_id = $1 AND id = $2",
      [userId, req.params.imageId],
    );
    const row = result.rows[0];
    if (!row) throw new AppError(404, "IMAGE_NOT_FOUND", "没有找到属于当前账号的图片。");
    const objectFile = await objectStorage.getObjectEntityFile(row.object_path);
    const allowed = await objectStorage.canAccessObjectEntity({
      userId,
      objectFile,
      requestedPermission: ObjectPermission.READ,
    });
    if (!allowed) throw new AppError(403, "IMAGE_ACCESS", "无权读取此图片。");
    const response = await objectStorage.downloadObject(objectFile, 0);
    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", "inline");
    if (!response.body) {
      res.end();
      return;
    }
    const stream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
    // pipe() does not forward source errors: without an "error" listener an S3 read
    // failure would be an uncaught event and take down the single API process.
    stream.on("error", () => { res.destroy(); });
    res.on("close", () => { stream.destroy(); });
    stream.pipe(res);
  }),
);

router.use((error: unknown, _req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1], next: Parameters<RequestHandler>[2]) => {
  if (res.headersSent) return next(error);
  if (error instanceof AppError) {
    res.status(error.status).json({ error: error.code, message: error.message, ...error.details });
    return;
  }
  if (error instanceof ObjectNotFoundError) {
    res.status(404).json({ error: "OBJECT_NOT_FOUND", message: "图片文件不存在。" });
    return;
  }
  if (error instanceof multer.MulterError) {
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    res.status(tooLarge ? 413 : 400).json({
      error: tooLarge ? "VISION_IMAGE_TOO_LARGE" : "VISION_UPLOAD_LIMIT",
      message: tooLarge
        ? `图片超过 ${Math.round(MAX_IMAGE_BYTES / 1000)}KB 上限，请压缩后再试。`
        : "图片上传字段过多或类型不符合要求。",
    });
    return;
  }
  res.status(500).json({ error: "INTERNAL_ERROR", message: "图片录入请求暂时无法完成。" });
});

  return router;
}

type StoredImageUpload = { objectPath: string; image: IntakeImage };

function parseJsonField<T>(value: unknown, name: string): T {
  if (typeof value !== "string" || value.length > 1_000_000) {
    throw new AppError(400, "INVALID_INTAKE", `${name} 格式无效。`);
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new AppError(400, "INVALID_INTAKE", `${name} 不是有效 JSON。`);
  }
}

function validateImageMeta(value: IntakeImage, scope: string): IntakeImage {
  if (
    !value ||
    typeof value.id !== "string" ||
    typeof value.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(value.sha256) ||
    value.id !== `img_${createHash("sha256").update(`${scope}:${value.sha256}`).digest("hex")}` ||
    !IMAGE_TYPES.includes(value.mime_type) ||
    !Number.isInteger(value.byte_size) ||
    value.byte_size < 1 ||
    value.byte_size > MAX_IMAGE_BYTES ||
    typeof value.uploaded_at !== "string" ||
    !Number.isFinite(Date.parse(value.uploaded_at))
  ) {
    throw new AppError(400, "INVALID_IMAGE_META", "图片预览元数据无效。");
  }
  return value;
}

function hasImageSignature(bytes: Buffer, mimeType: string): boolean {
  if (mimeType === "image/png") {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return (
    mimeType === "image/webp" &&
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  );
}

export default createIntakeRouter();
