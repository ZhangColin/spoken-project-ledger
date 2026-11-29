/**
 * export-attachments.ts — 在 Replit 项目中导出对象存储中的附件。
 *
 * 用法(Replit Shell):
 *   pnpm --filter @workspace/scripts run export-attachments
 *   # 复制到普通项目后，在项目目录安装依赖并运行：
 *   pnpm add @google-cloud/storage
 *   node ./scripts/export-attachments.ts
 *   # Node 版本未内置 TypeScript 支持时，再安装 tsx：
 *   pnpm add -D tsx
 *   pnpm exec tsx ./scripts/export-attachments.ts
 *
 * 依赖环境变量(旧项目已配置):
 *   PRIVATE_OBJECT_DIR            例: /replit-objstore-xxxx/.private
 *   PUBLIC_OBJECT_SEARCH_PATHS    例: /replit-objstore-xxxx/public
 *   ATTACHMENTS_EXPORT_DIR        可选，默认 ./attachments-export
 *   ATTACHMENTS_EXPORT_ARCHIVE    可选，默认 ./attachments-export.tar.gz
 *
 * 输出:
 *   ./attachments-export/manifest.json   清单(相对路径 + contentType + 自定义元数据)
 *   ./attachments-export/files/...       所有对象文件
 *   ./attachments-export.tar.gz          打包结果(下载这个文件)
 */
import { Storage } from "@google-cloud/storage";
import { createWriteStream, mkdirSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { pipeline } from "stream/promises";
import { execFileSync } from "child_process";
import { pathToFileURL } from "url";

interface ManifestEntry {
  group: string; // "private" 或 "public:<n>"
  relPath: string; // 相对于该组根目录的路径
  contentType?: string;
  customMetadata?: Record<string, string>;
}

export function parseObjectStoragePath(value: string): { bucket: string; prefix: string } {
  const input = value.trim();
  if (!input) throw new Error("对象存储路径不能为空。");

  let bucket: string;
  let objectPrefix: string;
  if (/^gs:\/\//i.test(input)) {
    const url = new URL(input);
    if (url.protocol !== "gs:" || !url.hostname || url.search || url.hash) {
      throw new Error(`对象存储路径无效：${input}`);
    }
    bucket = url.hostname;
    objectPrefix = url.pathname;
  } else {
    // Replit's PRIVATE_OBJECT_DIR and PUBLIC_OBJECT_SEARCH_PATHS use
    // /<bucket>/<prefix>; also accept the same form without the leading slash.
    const parts = input.replace(/^\/+/, "").split("/").filter(Boolean);
    bucket = parts[0] || "";
    objectPrefix = parts.slice(1).join("/");
  }

  if (!bucket || bucket === "." || bucket === "..") {
    throw new Error(`无法从对象存储路径识别 bucket：${input}`);
  }
  return { bucket, prefix: objectPrefix.replace(/^\/+|\/+$/g, "") };
}

export function resolveExportFilePath(filesRoot: string, group: string, relPath: string): string {
  const groupRoot = resolve(filesRoot, group.replace(/[^a-zA-Z0-9_-]/g, "_"));
  const localPath = resolve(groupRoot, ...relPath.split("/"));
  const withinGroup = relative(groupRoot, localPath);
  if (!withinGroup || withinGroup === ".." || withinGroup.startsWith(`..${sep}`) || isAbsolute(withinGroup)) {
    throw new Error("对象路径超出导出目录范围，已拒绝写入。");
  }
  return localPath;
}

function createStorage(): Storage {
  const sidecar = "http://127.0.0.1:1106";
  return new Storage({
    credentials: {
      audience: "replit",
      subject_token_type: "access_token",
      token_url: `${sidecar}/token`,
      type: "external_account",
      credential_source: {
        url: `${sidecar}/credential`,
        format: { type: "json", subject_token_field_name: "access_token" },
      },
      universe_domain: "googleapis.com",
    },
    projectId: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || "",
  });
}

export async function main() {
  const privateDir = process.env.PRIVATE_OBJECT_DIR || "";
  const publicPaths = (process.env.PUBLIC_OBJECT_SEARCH_PATHS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!privateDir && publicPaths.length === 0) {
    throw new Error("PRIVATE_OBJECT_DIR / PUBLIC_OBJECT_SEARCH_PATHS 均未设置");
  }

  const outRoot = resolve(process.env.ATTACHMENTS_EXPORT_DIR || "./attachments-export");
  const archivePath = resolve(process.env.ATTACHMENTS_EXPORT_ARCHIVE || "./attachments-export.tar.gz");
  const archiveRelative = relative(outRoot, archivePath);
  if (!archiveRelative || (archiveRelative !== ".." && !archiveRelative.startsWith(`..${sep}`) && !isAbsolute(archiveRelative))) {
    throw new Error("压缩包必须放在附件导出目录之外；请调整 ATTACHMENTS_EXPORT_ARCHIVE。");
  }
  const filesRoot = join(outRoot, "files");
  mkdirSync(filesRoot, { recursive: true });
  mkdirSync(dirname(archivePath), { recursive: true });
  const storage = createStorage();

  const groups: Array<{ name: string; path: string }> = [];
  if (privateDir) groups.push({ name: "private", path: privateDir });
  publicPaths.forEach((p, i) => groups.push({ name: `public:${i}`, path: p }));

  const manifest: ManifestEntry[] = [];
  let bytes = 0;

  for (const g of groups) {
    const { bucket, prefix } = parseObjectStoragePath(g.path);
    const cleanPrefix = prefix ? (prefix.endsWith("/") ? prefix : prefix + "/") : "";
    console.log(`[导出] 组 ${g.name}: bucket=${bucket} prefix=${cleanPrefix || "(根)"}`);
    const [files] = await storage.bucket(bucket).getFiles({ prefix: cleanPrefix });
    for (const f of files) {
      const relPath = f.name.slice(cleanPrefix.length);
      if (!relPath || relPath.endsWith("/")) continue; // 目录占位
      if (relPath === "pending" || relPath.startsWith("pending/")) {
        console.log(`  跳过隔离区文件: ${relPath}`);
        continue;
      }
      const [meta] = await f.getMetadata();
      const localPath = resolveExportFilePath(filesRoot, g.name, relPath);
      mkdirSync(dirname(localPath), { recursive: true });
      await pipeline(f.createReadStream(), createWriteStream(localPath));
      manifest.push({
        group: g.name,
        relPath,
        contentType: (meta.contentType as string) || undefined,
        customMetadata: (meta.metadata as Record<string, string>) || undefined,
      });
      bytes += Number(meta.size || 0);
      console.log(`  ✓ ${relPath} (${meta.size} bytes)`);
    }
  }

  writeFileSync(join(outRoot, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`\n共导出 ${manifest.length} 个文件, 约 ${(bytes / 1024 / 1024).toFixed(1)} MB`);

  execFileSync("tar", ["czf", archivePath, "-C", outRoot, "."], { stdio: "inherit" });
  console.log(`已打包: ${archivePath} — 在文件树中右键下载该文件`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "未知错误";
    console.error(`[附件导出失败] ${message}`);
    process.exitCode = 1;
  });
}
