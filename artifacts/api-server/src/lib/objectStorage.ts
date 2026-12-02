import { createHash, randomUUID } from 'crypto';
import { Readable } from 'stream';
import { Client as MinioClient, CopyDestinationOptions, CopySourceOptions } from 'minio';

import {
  canAccessObject,
  getObjectAclPolicy,
  ObjectAclPolicy,
  ObjectPermission,
  setObjectAclPolicy,
  type StoredObjectMetadata,
} from './objectAcl';

const PRIVATE_IMAGE_PATH = /^\/objects\/account-imports\/[0-9a-f-]{36}\/img_[a-f0-9]{64}$/;
// Images saved through the normal intake flow keep the presigned key they were
// uploaded to (`<PRIVATE_OBJECT_DIR>/uploads/<uuid>`); once committed they are
// copied to `<uuid>/verified` so the still-valid presigned PUT cannot overwrite
// what the ledger points at. Both shapes are legitimate stored-image paths.
const INTAKE_IMAGE_PATH = /^\/objects\/uploads\/[0-9a-f-]{36}(\/[A-Za-z0-9_-]{1,32})?$/;
// Only the bare presigned key may be finalised; a nested path is already final.
const PENDING_UPLOAD_PATH = /^\/objects\/uploads\/[0-9a-f-]{36}$/;
const PRIVATE_ACCOUNT_FILE_PATH = /^\/objects\/account-files\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
const PRIVATE_ACCOUNT_FILE_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/pdf',
  'text/html',
  'text/markdown',
  'text/x-markdown',
  'text/plain',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

// ---------------------------------------------------------------------------
// MinIO / S3-compatible storage backend (replaces the Replit GCS sidecar).
//
// Configuration (all read lazily so tests can import this module without env):
//   STORAGE_ENDPOINT         internal endpoint the API talks to, e.g. http://minio:9000
//   STORAGE_PUBLIC_ENDPOINT  browser-reachable base used when signing upload URLs;
//                            defaults to STORAGE_ENDPOINT (local dev). In production
//                            this is https://<domain> and nginx routes /<bucket>/ to MinIO.
//   STORAGE_ACCESS_KEY / STORAGE_SECRET_KEY
//   STORAGE_REGION           optional, defaults to us-east-1 (kept explicit so
//                            presigning never needs a region lookup round-trip)
//
// Bucket layout is unchanged from Replit: PRIVATE_OBJECT_DIR and
// PUBLIC_OBJECT_SEARCH_PATHS keep the /<bucket>/<prefix> form, database rows keep
// /objects/... paths.
// ---------------------------------------------------------------------------

interface StorageSettings {
  endpoint: URL;
  publicEndpoint: URL;
  accessKey: string;
  secretKey: string;
  region: string;
}

let cachedSettings: StorageSettings | null = null;
let cachedInternalClient: MinioClient | null = null;
let cachedSigningClient: MinioClient | null = null;

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is not set. Object storage requires STORAGE_ENDPOINT, ` +
      'STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY (MinIO).');
  }
  return value;
}

function parseEndpoint(name: string, raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be an http(s) URL, got: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must be an http(s) URL, got: ${raw}`);
  }
  return url;
}

function storageSettings(): StorageSettings {
  if (cachedSettings) return cachedSettings;
  const endpoint = parseEndpoint('STORAGE_ENDPOINT', requiredEnv('STORAGE_ENDPOINT'));
  const publicEndpoint = parseEndpoint(
    'STORAGE_PUBLIC_ENDPOINT',
    process.env.STORAGE_PUBLIC_ENDPOINT?.trim() || endpoint.toString(),
  );
  cachedSettings = {
    endpoint,
    publicEndpoint,
    accessKey: requiredEnv('STORAGE_ACCESS_KEY'),
    secretKey: requiredEnv('STORAGE_SECRET_KEY'),
    region: process.env.STORAGE_REGION?.trim() || 'us-east-1',
  };
  return cachedSettings;
}

function minioClientFor(endpoint: URL): MinioClient {
  const settings = storageSettings();
  return new MinioClient({
    endPoint: endpoint.hostname,
    port: endpoint.port ? Number(endpoint.port) : endpoint.protocol === 'https:' ? 443 : 80,
    useSSL: endpoint.protocol === 'https:',
    accessKey: settings.accessKey,
    secretKey: settings.secretKey,
    region: settings.region,
    pathStyle: true,
  });
}

function internalClient(): MinioClient {
  if (!cachedInternalClient) cachedInternalClient = minioClientFor(storageSettings().endpoint);
  return cachedInternalClient;
}

// Presigned URLs must carry the host the browser will actually reach; the
// signature covers that host, so signing goes through a client configured with
// the public endpoint while object operations use the internal one.
function signingClient(): MinioClient {
  if (!cachedSigningClient) cachedSigningClient = minioClientFor(storageSettings().publicEndpoint);
  return cachedSigningClient;
}

const CUSTOM_METADATA_PREFIX = 'x-amz-meta-';

// Standard HTTP/S3 headers that statObject mixes into metaData alongside the
// user metadata (whose x-amz-meta- prefix the SDK has already stripped).
const STANDARD_METADATA_HEADERS = new Set([
  'content-type', 'cache-control', 'content-encoding', 'content-disposition',
  'content-length', 'content-md5', 'content-language', 'expires', 'etag',
  'last-modified',
]);

export class StoredFile {
  constructor(
    private readonly client: MinioClient,
    readonly bucket: string,
    readonly name: string,
  ) {}

  async exists(): Promise<[boolean]> {
    try {
      await this.client.statObject(this.bucket, this.name);
      return [true];
    } catch (error) {
      if (isNotFound(error)) return [false];
      throw error;
    }
  }

  async getMetadata(): Promise<[StoredObjectMetadata]> {
    const stat = await this.client.statObject(this.bucket, this.name);
    const headers = (stat.metaData ?? {}) as Record<string, string>;
    const custom: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase();
      if (lower.startsWith(CUSTOM_METADATA_PREFIX)) {
        custom[lower.slice(CUSTOM_METADATA_PREFIX.length)] = value;
      } else if (!STANDARD_METADATA_HEADERS.has(lower) && !lower.startsWith('x-amz-')) {
        custom[lower] = value;
      }
    }
    return [{
      contentType: headers['content-type'],
      size: stat.size,
      cacheControl: headers['cache-control'],
      metadata: custom,
    }];
  }

  // Replaces custom metadata via an in-place server-side copy. Content-Type and
  // Cache-Control survive because S3 drops them unless re-sent on REPLACE.
  async setMetadata(update: { metadata: Record<string, string> }): Promise<void> {
    const [current] = await this.getMetadata();
    const userMetadata: Record<string, string> = { ...current.metadata };
    for (const [key, value] of Object.entries(update.metadata)) {
      userMetadata[key.toLowerCase()] = value;
    }
    const headers: Record<string, string> = {};
    if (current.contentType) headers['Content-Type'] = current.contentType;
    if (current.cacheControl) headers['Cache-Control'] = current.cacheControl;
    const source = new CopySourceOptions({ Bucket: this.bucket, Object: this.name });
    const destination = new CopyDestinationOptions({
      Bucket: this.bucket,
      Object: this.name,
      UserMetadata: userMetadata,
      MetadataDirective: 'REPLACE',
      Headers: headers,
    });
    await this.client.copyObject(source, destination);
  }

  async save(
    bytes: Buffer,
    options: { metadata: { contentType: string; cacheControl?: string } },
  ): Promise<void> {
    const metadata: Record<string, string> = { 'Content-Type': options.metadata.contentType };
    if (options.metadata.cacheControl) metadata['Cache-Control'] = options.metadata.cacheControl;
    await this.client.putObject(this.bucket, this.name, bytes, bytes.length, metadata);
  }

  async delete(_options?: { ignoreNotFound?: boolean }): Promise<void> {
    // S3 deletes are idempotent; removing a missing key is not an error.
    await this.client.removeObject(this.bucket, this.name);
  }

  async download(): Promise<[Buffer]> {
    const stream = await this.client.getObject(this.bucket, this.name);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return [Buffer.concat(chunks)];
  }

  async createReadStream(): Promise<Readable> {
    return this.client.getObject(this.bucket, this.name);
  }
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: string; message?: string };
  return candidate.code === 'NoSuchKey' || candidate.code === 'NotFound' ||
    candidate.code === 'NoSuchObject' || candidate.message === 'Not Found';
}

export class ObjectNotFoundError extends Error {
  constructor() {
    super('Object not found');
    this.name = 'ObjectNotFoundError';
    Object.setPrototypeOf(this, ObjectNotFoundError.prototype);
  }
}

export class ObjectStorageService {
  constructor() {}

  private file(bucketName: string, objectName: string): StoredFile {
    return new StoredFile(internalClient(), bucketName, objectName);
  }

  async writePrivateObject(
    objectPath: string,
    bytes: Buffer,
    mimeType: string,
    ownerId: string,
  ): Promise<void> {
    if (
      !PRIVATE_IMAGE_PATH.test(objectPath) ||
      !ownerId ||
      !["image/png", "image/jpeg", "image/webp"].includes(mimeType)
    ) {
      throw new Error("Invalid private import object.");
    }
    const privateDir = this.getPrivateObjectDir().replace(/\/$/, "");
    const { bucketName, objectName } = parseObjectPath(`${privateDir}${objectPath.slice("/objects".length)}`);
    const file = this.file(bucketName, objectName);
    await file.save(bytes, {
      metadata: {
        contentType: mimeType,
        cacheControl: "private, no-store",
      },
    });
    try {
      await setObjectAclPolicy(file, { owner: ownerId, visibility: "private" });
    } catch (error) {
      await file.delete({ ignoreNotFound: true }).catch(() => undefined);
      throw error;
    }
  }

  async deletePrivateObject(objectPath: string): Promise<void> {
    if (!PRIVATE_IMAGE_PATH.test(objectPath) && !PRIVATE_ACCOUNT_FILE_PATH.test(objectPath)) {
      throw new Error("Invalid private import object path.");
    }
    const privateDir = this.getPrivateObjectDir().replace(/\/$/, "");
    const { bucketName, objectName } = parseObjectPath(`${privateDir}${objectPath.slice("/objects".length)}`);
    await this.file(bucketName, objectName).delete({ ignoreNotFound: true });
  }

  // Drops the object behind an abandoned presigned upload ticket. Unknown shapes
  // are ignored so a purge can never delete something it did not issue.
  async deletePendingUploadObject(objectPath: string): Promise<void> {
    if (!INTAKE_IMAGE_PATH.test(objectPath)) return;
    const privateDir = this.getPrivateObjectDir().replace(/\/$/, "");
    const { bucketName, objectName } = parseObjectPath(`${privateDir}${objectPath.slice("/objects".length)}`);
    await this.file(bucketName, objectName).delete({ ignoreNotFound: true });
  }

  // Moves a verified upload to an immutable key and tags it with the owner ACL.
  // The presigned PUT the browser used points at the original key, so after this
  // the stored bytes can no longer be replaced. The ACL is applied only to the
  // copy, so a failed commit cannot leave a writable, ACL-tagged object behind.
  async finalizeVerifiedUpload(uploadPath: string, ownerId: string): Promise<string> {
    if (!PENDING_UPLOAD_PATH.test(uploadPath) || !ownerId) {
      throw new Error("Invalid pending upload path.");
    }
    const finalPath = `${uploadPath}/verified`;
    const privateDir = this.getPrivateObjectDir().replace(/\/$/, "");
    const toObject = (path: string) => parseObjectPath(`${privateDir}${path.slice("/objects".length)}`);
    const source = toObject(uploadPath);
    const target = toObject(finalPath);
    const client = internalClient();
    await client.copyObject(
      new CopySourceOptions({ Bucket: source.bucketName, Object: source.objectName }),
      new CopyDestinationOptions({
        Bucket: target.bucketName,
        Object: target.objectName,
        MetadataDirective: "COPY",
      }),
    );
    const finalFile = this.file(target.bucketName, target.objectName);
    try {
      await setObjectAclPolicy(finalFile, { owner: ownerId, visibility: "private" });
    } catch (error) {
      await finalFile.delete({ ignoreNotFound: true }).catch(() => undefined);
      throw error;
    }
    await this.file(source.bucketName, source.objectName).delete({ ignoreNotFound: true }).catch(() => undefined);
    return finalPath;
  }

  async verifyPrivateObject(
    objectPath: string,
    expectedBytes: Buffer,
    expectedMime: string,
    ownerId: string,
    // Import staging always writes account-imports keys; only the backup export
    // needs to also accept the intake upload key shape.
    allowIntakeUpload = false,
  ): Promise<boolean> {
    const allowedPath = PRIVATE_IMAGE_PATH.test(objectPath) ||
      (allowIntakeUpload && INTAKE_IMAGE_PATH.test(objectPath));
    if (!allowedPath) return false;
    const file = await this.getObjectEntityFile(objectPath);
    const [metadata] = await file.getMetadata();
    const policy = await getObjectAclPolicy(file);
    const [bytes] = await file.download();
    return (
      metadata.contentType === expectedMime &&
      Number(metadata.size) === expectedBytes.length &&
      createHash("sha256").update(bytes).digest("hex") === createHash("sha256").update(expectedBytes).digest("hex") &&
      !!policy &&
      policy.visibility === "private" &&
      policy.owner === ownerId
    );
  }

  async writePrivateAccountFile(
    objectPath: string,
    bytes: Buffer,
    mimeType: string,
    ownerId: string,
  ): Promise<void> {
    if (!PRIVATE_ACCOUNT_FILE_PATH.test(objectPath) || !ownerId || !PRIVATE_ACCOUNT_FILE_MIMES.has(mimeType)) {
      throw new Error('Invalid private account file.');
    }
    const privateDir = this.getPrivateObjectDir().replace(/\/$/, '');
    const { bucketName, objectName } = parseObjectPath(`${privateDir}${objectPath.slice('/objects'.length)}`);
    const file = this.file(bucketName, objectName);
    await file.save(bytes, {
      metadata: { contentType: mimeType, cacheControl: 'private, no-store' },
    });
    try {
      await setObjectAclPolicy(file, { owner: ownerId, visibility: 'private' });
    } catch (error) {
      await file.delete({ ignoreNotFound: true }).catch(() => undefined);
      throw error;
    }
  }

  async verifyPrivateAccountFile(
    objectPath: string,
    expectedBytes: Buffer,
    expectedMime: string,
    ownerId: string,
  ): Promise<boolean> {
    if (!PRIVATE_ACCOUNT_FILE_PATH.test(objectPath) || !PRIVATE_ACCOUNT_FILE_MIMES.has(expectedMime)) return false;
    const file = await this.getObjectEntityFile(objectPath);
    const [metadata] = await file.getMetadata();
    const policy = await getObjectAclPolicy(file);
    const [bytes] = await file.download();
    return metadata.contentType === expectedMime &&
      Number(metadata.size) === expectedBytes.length &&
      createHash('sha256').update(bytes).digest('hex') === createHash('sha256').update(expectedBytes).digest('hex') &&
      !!policy && policy.visibility === 'private' && policy.owner === ownerId;
  }

  async getOwnedPrivateAccountFile(objectPath: string, ownerId: string): Promise<{ file: StoredFile; metadata: Record<string, unknown> }> {
    if (!PRIVATE_ACCOUNT_FILE_PATH.test(objectPath) || !ownerId) throw new ObjectNotFoundError();
    const file = await this.getObjectEntityFile(objectPath);
    const [metadata] = await file.getMetadata();
    const policy = await getObjectAclPolicy(file);
    if (!policy || policy.visibility !== 'private' || policy.owner !== ownerId) throw new ObjectNotFoundError();
    return { file, metadata: metadata as unknown as Record<string, unknown> };
  }

  getPublicObjectSearchPaths(): Array<string> {
    const pathsStr = process.env.PUBLIC_OBJECT_SEARCH_PATHS || '';
    const paths = Array.from(
      new Set(
        pathsStr
          .split(',')
          .map((path) => path.trim())
          .filter((path) => path.length > 0),
      ),
    );
    if (paths.length === 0) {
      throw new Error(
        'PUBLIC_OBJECT_SEARCH_PATHS not set. Point it at the public prefix in ' +
          'MinIO (/<bucket>/<prefix>, comma-separated).',
      );
    }
    return paths;
  }

  getPrivateObjectDir(): string {
    const dir = process.env.PRIVATE_OBJECT_DIR || '';
    if (!dir) {
      throw new Error(
        'PRIVATE_OBJECT_DIR not set. Point it at the private prefix in MinIO ' +
          '(/<bucket>/<prefix>).',
      );
    }
    return dir;
  }

  async searchPublicObject(filePath: string): Promise<StoredFile | null> {
    for (const searchPath of this.getPublicObjectSearchPaths()) {
      const fullPath = `${searchPath}/${filePath}`;

      const { bucketName, objectName } = parseObjectPath(fullPath);
      const file = this.file(bucketName, objectName);

      const [exists] = await file.exists();
      if (exists) {
        return file;
      }
    }

    return null;
  }

  async downloadObject(
    file: StoredFile,
    cacheTtlSec: number = 3600,
  ): Promise<Response> {
    const [metadata] = await file.getMetadata();
    const aclPolicy = await getObjectAclPolicy(file);
    const isPublic = aclPolicy?.visibility === 'public';

    const nodeStream = await file.createReadStream();
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;

    const headers: Record<string, string> = {
      'Content-Type': metadata.contentType || 'application/octet-stream',
      'Cache-Control': `${isPublic ? 'public' : 'private'}, max-age=${cacheTtlSec}`,
    };
    if (metadata.size) {
      headers['Content-Length'] = String(metadata.size);
    }

    return new Response(webStream, { headers });
  }

  async getObjectEntityUploadURL(): Promise<string> {
    const privateObjectDir = this.getPrivateObjectDir();
    if (!privateObjectDir) {
      throw new Error(
        'PRIVATE_OBJECT_DIR not set. Point it at the private prefix in MinIO ' +
          '(/<bucket>/<prefix>).',
      );
    }

    const objectId = randomUUID();
    const fullPath = `${privateObjectDir}/uploads/${objectId}`;

    const { bucketName, objectName } = parseObjectPath(fullPath);

    return signingClient().presignedPutObject(bucketName, objectName, 900);
  }

  async getObjectEntityFile(objectPath: string): Promise<StoredFile> {
    if (!objectPath.startsWith('/objects/')) {
      throw new ObjectNotFoundError();
    }

    const parts = objectPath.slice(1).split('/');
    if (parts.length < 2) {
      throw new ObjectNotFoundError();
    }

    const entityId = parts.slice(1).join('/');
    let entityDir = this.getPrivateObjectDir();
    if (!entityDir.endsWith('/')) {
      entityDir = `${entityDir}/`;
    }
    const objectEntityPath = `${entityDir}${entityId}`;
    const { bucketName, objectName } = parseObjectPath(objectEntityPath);
    const objectFile = this.file(bucketName, objectName);
    const [exists] = await objectFile.exists();
    if (!exists) {
      throw new ObjectNotFoundError();
    }
    return objectFile;
  }

  normalizeObjectEntityPath(rawPath: string): string {
    const publicBase = storageSettings().publicEndpoint.toString().replace(/\/$/, '');
    if (!rawPath.startsWith(`${publicBase}/`)) {
      return rawPath;
    }

    const url = new URL(rawPath);
    const pathParts = url.pathname.replace(/^\/+/, '').split('/');
    if (pathParts.length < 2) {
      return url.pathname;
    }
    // Path-style S3 URL: /<bucket>/<object key>
    const objectKey = pathParts.slice(1).join('/');

    const { objectName: privatePrefix } = parseObjectPath(this.getPrivateObjectDir());
    const prefixWithSlash = privatePrefix ? `${privatePrefix}/` : '';
    if (!objectKey.startsWith(prefixWithSlash)) {
      return url.pathname;
    }

    const entityId = objectKey.slice(prefixWithSlash.length);
    return `/objects/${entityId}`;
  }

  async trySetObjectEntityAclPolicy(
    rawPath: string,
    aclPolicy: ObjectAclPolicy,
  ): Promise<string> {
    const normalizedPath = this.normalizeObjectEntityPath(rawPath);
    if (!normalizedPath.startsWith('/')) {
      return normalizedPath;
    }

    const objectFile = await this.getObjectEntityFile(normalizedPath);
    await setObjectAclPolicy(objectFile, aclPolicy);
    return normalizedPath;
  }

  async canAccessObjectEntity({
    userId,
    objectFile,
    requestedPermission,
  }: {
    userId?: string;
    objectFile: StoredFile;
    requestedPermission?: ObjectPermission;
  }): Promise<boolean> {
    return canAccessObject({
      userId,
      objectFile,
      requestedPermission: requestedPermission ?? ObjectPermission.READ,
    });
  }
}

function parseObjectPath(path: string): {
  bucketName: string;
  objectName: string;
} {
  if (!path.startsWith('/')) {
    path = `/${path}`;
  }
  const pathParts = path.split('/');
  if (pathParts.length < 3) {
    throw new Error('Invalid path: must contain at least a bucket name');
  }

  const bucketName = pathParts[1];
  const objectName = pathParts.slice(2).join('/');

  return {
    bucketName,
    objectName,
  };
}
