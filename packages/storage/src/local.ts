import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { assertSafeKey } from './keys';
import { contentDispositionFor, type Query, SignedFileUrls, type SignedDownloadSource, type VerifiedLocalRequest } from './signed-url';
import {
  StorageError,
  type ObjectHead,
  type PresignedDownload,
  type PresignedDownloadInput,
  type PresignedUpload,
  type PresignedUploadInput,
  type StorageProvider,
} from './provider';

export interface LocalDiskOptions {
  /** Absolute folder for the files (gitignored `<repo>/.storage` by default). */
  rootDir: string;
  /** HMAC key for signed URLs (at least 32 characters). */
  signingSecret: string;
  /**
   * Public base URL of the API route that serves these files, e.g. `http://localhost:4000/api/dev-files`.
   * Signed URLs are `<base>/<key>?op=…&exp=…&sig=…`.
   */
  publicBaseUrl: string;
  /** Injected in tests. */
  now?: () => Date;
}

interface MetaFile {
  contentType: string;
  size: number;
  lastModified: string;
  etag: string;
}

/**
 * Dev/test adapter: files under `rootDir`, with S3-like signed, expiring URLs (HMAC-SHA256 over operation, key,
 * expiry and the upload conditions). The API serves them later through one route that calls `verifyRequest`
 * and then `readForDownload` / `writeUpload`. Content type and size of uploads are enforced on write.
 */
export class LocalDiskStorageProvider implements StorageProvider, SignedDownloadSource {
  readonly name = 'local' as const;
  private readonly root: string;
  private readonly now: () => Date;
  private readonly urls: SignedFileUrls;

  constructor(private readonly options: LocalDiskOptions) {
    if (!options.signingSecret || options.signingSecret.length < 32) throw new Error('LocalDiskStorageProvider: signingSecret must be at least 32 characters');
    this.root = resolve(options.rootDir);
    this.now = options.now ?? (() => new Date());
    this.urls = new SignedFileUrls(options);
  }

  /** Absolute path for a key, guaranteed inside the root. */
  private pathFor(key: string): string {
    assertSafeKey(key);
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new StorageError('Invalid object key', 'INVALID_KEY');
    return p;
  }

  /** Metadata lives under `<root>/.meta/` (a dot segment can never be a key segment, so no collisions). */
  private metaPathFor(key: string): string {
    this.pathFor(key);
    return join(this.root, '.meta', `${key}.json`);
  }

  async createUploadUrl(input: PresignedUploadInput): Promise<PresignedUpload> {
    this.pathFor(input.key);
    return this.urls.createUploadUrl(input);
  }

  async createDownloadUrl(input: PresignedDownloadInput): Promise<PresignedDownload> {
    this.pathFor(input.key);
    return this.urls.createDownloadUrl(input);
  }

  /** See SignedFileUrls.verifyRequest (also refuses keys that would leave the root). */
  verifyRequest(key: string, query: Query, method: string): VerifiedLocalRequest {
    this.pathFor(key);
    return this.urls.verifyRequest(key, query, method);
  }

  /** Handles a verified PUT: enforces Content-Type and the exact size, then writes atomically. */
  async writeUpload(verified: VerifiedLocalRequest, body: Buffer, contentTypeHeader: string | undefined): Promise<ObjectHead> {
    if (verified.op !== 'put') throw new StorageError('Not an upload URL', 'BAD_SIGNATURE');
    const sent = (contentTypeHeader ?? '').split(';')[0]?.trim().toLowerCase();
    if (sent !== verified.contentType?.toLowerCase()) throw new StorageError('Content-Type does not match the signed upload', 'BAD_CONTENT_TYPE');
    if (body.length !== verified.contentLength) throw new StorageError('Body size does not match the signed upload', 'TOO_LARGE');
    await this.put(verified.key, body, verified.contentType as string);
    return (await this.head(verified.key)) as ObjectHead;
  }

  /** Handles a verified GET: the bytes plus headers to send. */
  async readForDownload(verified: VerifiedLocalRequest): Promise<{ body: Buffer; contentType: string; contentDisposition: string } | null> {
    if (verified.op !== 'get') throw new StorageError('Not a download URL', 'BAD_SIGNATURE');
    const head = await this.head(verified.key);
    const body = await this.get(verified.key);
    if (!head || !body) return null;
    return { body, contentType: head.contentType ?? 'application/octet-stream', contentDisposition: contentDispositionFor(verified) };
  }

  async head(key: string): Promise<ObjectHead | null> {
    const path = this.pathFor(key);
    try {
      const meta = JSON.parse(await readFile(this.metaPathFor(key), 'utf8')) as MetaFile;
      const st = await stat(path);
      return { key, size: st.size, contentType: meta.contentType, lastModified: new Date(meta.lastModified), etag: meta.etag };
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
    await rm(this.metaPathFor(key), { force: true });
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, path);
    const metaPath = this.metaPathFor(key);
    await mkdir(dirname(metaPath), { recursive: true });
    const meta: MetaFile = {
      contentType,
      size: body.length,
      lastModified: this.now().toISOString(),
      etag: createHash('sha256').update(body).digest('hex').slice(0, 32),
    };
    await writeFile(metaPath, JSON.stringify(meta), { mode: 0o600 });
  }

  async get(key: string, maxBytes?: number): Promise<Buffer | null> {
    const path = this.pathFor(key);
    try {
      if (maxBytes !== undefined && (await stat(path)).size > maxBytes) throw new StorageError(`Object is larger than ${maxBytes} bytes`, 'TOO_LARGE');
      return await readFile(path);
    } catch (err) {
      if (err instanceof StorageError) throw err;
      return null;
    }
  }
}
