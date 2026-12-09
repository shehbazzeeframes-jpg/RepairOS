import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { assertSafeKey } from './keys';
import {
  checkUploadInput,
  safeDownloadName,
  StorageError,
  ttl,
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

export type LocalOp = 'get' | 'put';

export interface VerifiedLocalRequest {
  op: LocalOp;
  key: string;
  /** put: the Content-Type the client must send. */
  contentType: string | null;
  /** put: the exact body size. */
  contentLength: number | null;
  /** get: attachment file name, or null for inline. */
  downloadFileName: string | null;
}

interface MetaFile {
  contentType: string;
  size: number;
  lastModified: string;
  etag: string;
}

type Query = URLSearchParams | Record<string, string | string[] | undefined>;
const q = (query: Query, key: string): string | null => {
  if (query instanceof URLSearchParams) return query.get(key);
  const v = query[key];
  return (Array.isArray(v) ? v[0] : v) ?? null;
};

/**
 * Dev/test adapter: files under `rootDir`, with S3-like signed, expiring URLs (HMAC-SHA256 over operation, key,
 * expiry and the upload conditions). The API serves them later through one route that calls `verifyRequest`
 * and then `readForDownload` / `writeUpload`. Content type and size of uploads are enforced on write.
 */
export class LocalDiskStorageProvider implements StorageProvider {
  readonly name = 'local' as const;
  private readonly root: string;
  private readonly base: string;
  private readonly now: () => Date;

  constructor(private readonly options: LocalDiskOptions) {
    if (!options.signingSecret || options.signingSecret.length < 32) throw new Error('LocalDiskStorageProvider: signingSecret must be at least 32 characters');
    this.root = resolve(options.rootDir);
    this.base = options.publicBaseUrl.replace(/\/$/, '');
    this.now = options.now ?? (() => new Date());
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

  private sign(parts: (string | number | null)[]): string {
    return createHmac('sha256', this.options.signingSecret)
      .update(['v1', ...parts.map((p) => (p === null ? '' : String(p)))].join('\n'))
      .digest('base64url');
  }

  private url(key: string, params: Record<string, string>): string {
    return `${this.base}/${key}?${new URLSearchParams(params).toString()}`;
  }

  async createUploadUrl(input: PresignedUploadInput): Promise<PresignedUpload> {
    this.pathFor(input.key);
    checkUploadInput(input);
    const exp = Math.floor(this.now().getTime() / 1000) + ttl(input.expiresInSeconds);
    const sig = this.sign(['put', input.key, exp, input.contentType, input.contentLength, null]);
    return {
      url: this.url(input.key, { op: 'put', exp: String(exp), ct: input.contentType, len: String(input.contentLength), sig }),
      method: 'PUT',
      headers: { 'Content-Type': input.contentType },
      key: input.key,
      expiresAt: new Date(exp * 1000),
      enforced: { contentType: true, contentLength: true },
    };
  }

  async createDownloadUrl(input: PresignedDownloadInput): Promise<PresignedDownload> {
    this.pathFor(input.key);
    const exp = Math.floor(this.now().getTime() / 1000) + ttl(input.expiresInSeconds);
    const name = input.downloadFileName ? safeDownloadName(input.downloadFileName) : null;
    const sig = this.sign(['get', input.key, exp, null, null, name]);
    const params: Record<string, string> = { op: 'get', exp: String(exp) };
    if (name) params.dl = name;
    params.sig = sig;
    return { url: this.url(input.key, params), expiresAt: new Date(exp * 1000) };
  }

  /**
   * Checks a request to the file route: `key` is the path after the base URL, `query` its query string, `method`
   * the HTTP method (GET/HEAD for downloads, PUT for uploads). Throws BAD_SIGNATURE / EXPIRED / INVALID_KEY.
   */
  verifyRequest(key: string, query: Query, method: string): VerifiedLocalRequest {
    this.pathFor(key);
    const op = q(query, 'op');
    const exp = Number(q(query, 'exp'));
    const sig = q(query, 'sig') ?? '';
    const m = method.toUpperCase();
    if ((op === 'get' && m !== 'GET' && m !== 'HEAD') || (op === 'put' && m !== 'PUT') || (op !== 'get' && op !== 'put')) {
      throw new StorageError('Method does not match the signed operation', 'BAD_SIGNATURE');
    }
    if (!Number.isInteger(exp)) throw new StorageError('Missing expiry', 'BAD_SIGNATURE');
    const ct = op === 'put' ? q(query, 'ct') : null;
    const len = op === 'put' ? Number(q(query, 'len')) : null;
    const dl = op === 'get' ? q(query, 'dl') : null;
    const expected = this.sign([op, key, exp, ct, len, dl]);
    const a = Buffer.from(expected);
    const b = Buffer.from(sig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new StorageError('Invalid signature', 'BAD_SIGNATURE');
    if (exp * 1000 < this.now().getTime()) throw new StorageError('URL expired', 'EXPIRED');
    return { op, key, contentType: ct, contentLength: len, downloadFileName: dl };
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
    const disposition = verified.downloadFileName ? `attachment; filename="${verified.downloadFileName}"` : 'inline';
    return { body, contentType: head.contentType ?? 'application/octet-stream', contentDisposition: disposition };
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
