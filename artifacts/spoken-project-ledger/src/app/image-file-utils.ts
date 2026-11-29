export type CanonicalImageMime = "image/png" | "image/jpeg" | "image/webp";
export type SelectedImageFormat =
  | { mimeType: CanonicalImageMime; convertHeic: false }
  | { mimeType: "image/heic"; convertHeic: true };

const MAX_HEIC_SOURCE_BYTES = 30 * 1024 * 1024;
export const MAX_IMAGE_SOURCE_BYTES = MAX_HEIC_SOURCE_BYTES;
const SUPPORTED_IMAGE_MESSAGE =
  "无法识别此图片格式。请使用 PNG、JPEG、WEBP 或 HEIC/HEIF；不支持的图片请先导出为 JPEG 或 PNG。";

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

export async function classifySelectedImage(file: File): Promise<SelectedImageFormat> {
  if (!file.size) throw new Error("图片文件为空，请另选图片。");
  if (file.size > MAX_IMAGE_SOURCE_BYTES) {
    throw new Error("图片原文件超过 30 MiB，无法在本机处理；请缩小图片或导出为 JPEG/PNG。");
  }

  const bytes = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const name = file.name.toLowerCase();
  const reportedMime = file.type.split(";")[0]?.trim().toLowerCase() || "";
  const extensionMime = /\.(png)$/.test(name)
    ? "image/png"
    : /\.(jpe?g)$/.test(name)
      ? "image/jpeg"
      : /\.(webp)$/.test(name)
        ? "image/webp"
        : null;

  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).every((byte, index) =>
      byte === [137, 80, 78, 71, 13, 10, 26, 10][index])
  ) {
    return { mimeType: "image/png", convertHeic: false };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", convertHeic: false };
  }
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 12) === "WEBP"
  ) {
    return { mimeType: "image/webp", convertHeic: false };
  }

  const isHeifName = /\.(heic|heif)$/.test(name);
  const isHeifMime = reportedMime === "image/heic" ||
    reportedMime === "image/heif" ||
    reportedMime === "image/heic-sequence" ||
    reportedMime === "image/heif-sequence";
  if (
    bytes.length >= 20 &&
    ascii(bytes, 4, 8) === "ftyp"
  ) {
    const brands = [
      ascii(bytes, 8, 12),
      ...Array.from({ length: Math.floor((bytes.length - 16) / 4) }, (_, index) =>
        ascii(bytes, 16 + index * 4, 20 + index * 4)),
    ];
    const heicBrands = new Set(["heic", "heix", "hevc", "hevx", "heis", "hevm"]);
    const heifContainer = brands.some((brand) => brand === "mif1" || brand === "msf1");
    if (brands.some((brand) => heicBrands.has(brand)) || (heifContainer && (isHeifName || isHeifMime))) {
      if (file.size > MAX_HEIC_SOURCE_BYTES) {
        throw new Error("HEIC/HEIF 原图超过 30 MiB，无法在本机安全转换；请缩小图片或导出为 JPEG/PNG。");
      }
      return { mimeType: "image/heic", convertHeic: true };
    }
  }

  if (extensionMime && (!reportedMime || reportedMime === "application/octet-stream")) {
    throw new Error(`${SUPPORTED_IMAGE_MESSAGE} 文件扩展名与图片内容不匹配。`);
  }
  throw new Error(SUPPORTED_IMAGE_MESSAGE);
}

type DecodedImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose: () => void;
};

async function decodeLocalImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, dispose: () => bitmap.close() };
    } catch {
      // Use the browser image decoder as a fallback for Safari implementations.
    }
  }

  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("image decode failed"));
      image.src = url;
    });
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("image dimensions missing");
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      dispose: () => URL.revokeObjectURL(url),
    };
  } catch {
    URL.revokeObjectURL(url);
    throw new Error("此浏览器无法在本机解码图片；请导出为 JPEG 或 PNG 后重试。原文件没有上传。");
  }
}

function canvasJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => blob ? resolve(blob) : reject(new Error("JPEG encode failed")),
      "image/jpeg",
      quality,
    );
  });
}

export async function convertImageToJpeg(file: File, maxBytes: number): Promise<File> {
  let decoded: DecodedImage;
  try {
    decoded = await decodeLocalImage(file);
  } catch {
    throw new Error("此浏览器无法在本机解码或压缩图片；请导出为较小的 JPEG 或 PNG 后重试。原文件没有上传。");
  }

  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas unavailable");
    let scale = Math.min(1, 2560 / Math.max(decoded.width, decoded.height));
    for (let attempt = 0; attempt < 14; attempt += 1) {
      canvas.width = Math.max(1, Math.round(decoded.width * scale));
      canvas.height = Math.max(1, Math.round(decoded.height * scale));
      context.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
      const quality = Math.max(0.5, 0.88 - attempt * 0.035);
      const jpeg = await canvasJpegBlob(canvas, quality);
      if (jpeg.size <= maxBytes) {
        const name = file.name.replace(/\.[^.]*$/, ".jpg") || "image.jpg";
        return new File([jpeg], name, {
          type: "image/jpeg",
          lastModified: file.lastModified,
        });
      }
      scale *= 0.82;
    }
  } catch {
    throw new Error("图片无法在本机转换为 JPEG；请导出为较小的 JPEG 或 PNG 后重试。原文件没有上传。");
  } finally {
    decoded.dispose();
  }

  throw new Error("转换后的 JPEG 仍超过可接受大小；请缩小图片或导出为 JPEG/PNG 后重试。原文件没有上传。");
}
