/**
 * import-attachments.ts — 把 Replit 导出的附件（manifest.json + files/）灌入 MinIO。
 *
 * 打包为 dist/import-attachments.mjs（见 build.mjs），服务器上在 api 容器内执行：
 *   node dist/import-attachments.mjs /tmp/attachments-export
 * 本地开发也可直接跑源码：
 *   npx tsx scripts/import-attachments.ts ../../scripts/attachments-export
 *
 * 环境变量（api 容器已注入；本地跑时从仓库根 .env 读）：
 *   STORAGE_ENDPOINT / STORAGE_ACCESS_KEY / STORAGE_SECRET_KEY / STORAGE_REGION
 *   PRIVATE_OBJECT_DIR / PUBLIC_OBJECT_SEARCH_PATHS（/<bucket>/<prefix> 形式）
 *
 * 行为：
 *   - manifest 每条记录按组映射到 <bucket>/<prefix>/<relPath>，保留 contentType；
 *   - 旧 GCS 自定义元数据 "custom:aclPolicy" 映射为 S3 元数据键 "acl-policy"
 *     （S3 键不允许冒号），与运行时 objectAcl.ts 读取的键一致；
 *   - 桶不存在时自动创建；幂等：重复执行覆盖同名对象；
 *   - 结束后逐个 statObject 校验存在性与字节数。
 */
import { Client as MinioClient } from "minio";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface ManifestEntry {
  group: string; // "private" 或 "public:<n>"
  relPath: string;
  contentType?: string;
  customMetadata?: Record<string, string>;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

function parseObjectStoragePath(value: string): { bucket: string; prefix: string } {
  const parts = value.trim().replace(/^\/+/, "").split("/").filter(Boolean);
  const bucket = parts[0] || "";
  if (!bucket || bucket === "." || bucket === "..") {
    throw new Error(`无法从对象存储路径识别 bucket：${value}`);
  }
  return { bucket, prefix: parts.slice(1).join("/") };
}

function createClient(): MinioClient {
  const endpoint = new URL(requiredEnv("STORAGE_ENDPOINT"));
  return new MinioClient({
    endPoint: endpoint.hostname,
    port: endpoint.port ? Number(endpoint.port) : endpoint.protocol === "https:" ? 443 : 80,
    useSSL: endpoint.protocol === "https:",
    accessKey: requiredEnv("STORAGE_ACCESS_KEY"),
    secretKey: requiredEnv("STORAGE_SECRET_KEY"),
    region: process.env.STORAGE_REGION?.trim() || "us-east-1",
    pathStyle: true,
  });
}

function groupRoots(): Map<string, string> {
  const roots = new Map<string, string>();
  const privateDir = process.env.PRIVATE_OBJECT_DIR?.trim();
  if (privateDir) roots.set("private", privateDir);
  (process.env.PUBLIC_OBJECT_SEARCH_PATHS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((p, i) => roots.set(`public:${i}`, p));
  return roots;
}

function toS3Metadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
  // minio SDK 的 putObject 会给非标准 header 键自动加 x-amz-meta- 前缀，这里传无前缀键。
  // 旧 GCS 键 "custom:aclPolicy" 必须映射为运行时 objectAcl.ts 读取的 "acl-policy"。
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(customMetadata ?? {})) {
    const mapped = key === "custom:aclPolicy"
      ? "acl-policy"
      : key.startsWith("custom:")
        ? key.slice("custom:".length).toLowerCase()
        : key.toLowerCase();
    metadata[mapped] = value;
  }
  return metadata;
}

export async function main() {
  const exportDir = resolve(process.argv[2] || "./attachments-export");
  const manifestPath = join(exportDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`找不到清单 ${manifestPath}（用法：import-attachments [导出目录]）`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ManifestEntry[];
  const roots = groupRoots();
  if (roots.size === 0) {
    throw new Error("PRIVATE_OBJECT_DIR / PUBLIC_OBJECT_SEARCH_PATHS 均未设置");
  }
  const client = createClient();

  // 幂等建桶：导入是部署中第一个写对象存储的入口，桶由这里负责创建
  const buckets = new Set<string>();
  for (const root of roots.values()) buckets.add(parseObjectStoragePath(root).bucket);
  for (const bucket of buckets) {
    if (!(await client.bucketExists(bucket))) {
      await client.makeBucket(bucket);
      console.log(`[建桶] ${bucket}`);
    }
  }

  let bytes = 0;
  const imported: Array<{ bucket: string; key: string; size: number }> = [];
  for (const entry of manifest) {
    const root = roots.get(entry.group);
    if (!root) throw new Error(`清单里的组 ${entry.group} 没有对应的环境变量配置`);
    const { bucket, prefix } = parseObjectStoragePath(root);
    const key = prefix ? `${prefix}/${entry.relPath}` : entry.relPath;
    const localPath = join(exportDir, "files", entry.group.replace(/[^a-zA-Z0-9_-]/g, "_"), ...entry.relPath.split("/"));
    const data = readFileSync(localPath);
    await client.putObject(bucket, key, data, data.length, {
      "Content-Type": entry.contentType || "application/octet-stream",
      ...toS3Metadata(entry.customMetadata),
    });
    bytes += data.length;
    imported.push({ bucket, key, size: data.length });
    console.log(`  ✓ ${entry.group}/${entry.relPath} → ${bucket}/${key} (${data.length} bytes)`);
  }

  let verified = 0;
  for (const item of imported) {
    const stat = await client.statObject(item.bucket, item.key);
    if (Number(stat.size) !== item.size) {
      throw new Error(`校验失败：${item.bucket}/${item.key} 大小 ${stat.size} ≠ ${item.size}`);
    }
    verified += 1;
  }
  console.log(`\n导入完成：${verified}/${manifest.length} 个对象校验通过，共 ${(bytes / 1024 / 1024).toFixed(1)} MB`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "未知错误";
  console.error(`[附件导入失败] ${message}`);
  process.exitCode = 1;
});
