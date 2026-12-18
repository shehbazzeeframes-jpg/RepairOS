import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertSafeKey } from './keys';
import {
  checkUploadInput,
  safeDownloadName,
  StorageError,
  ttl,
  type PresignedDownload,
  type PresignedDownloadInput,
  type PresignedUpload,
  type PresignedUploadInput,
} from './provider';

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

export type Query = URLSearchParams | Record<string, string | string[] | undefined>;
const q = (query: Query, key: string): string | null => {
  if (query instanceof URLSearchParams) return query.get(key);
  const v = query[key];
  return (Array.isArray(v) ? v[0] : v) ?? null;
};

export interface SignedFileUrlOptions {
  /** HMAC key (at least 32 characters). */
  signingSecret: string;
  /** Base URL of the API route that serves the files; signed URLs are `<base>/<key>?op=…&exp=…&sig=…`. */
  publicBaseUrl: string;
  now?: () => Date;
}

/**
 * S3-like signed, expiring URLs served by our own API route (HMAC-SHA256 over operation, key, expiry and the upload
 * conditions). Used by the local-disk adapter and by private Vercel Blob, whose objects have no public URL: the API
 * checks the signature, then streams the object.
 */
export class SignedFileUrls {
  private readonly base: string;
  private readonly now: () => Date;

  constructor(private readonly options: SignedFileUrlOptions) {
    if (!options.signingSecret || options.signingSecret.length < 32) throw new Error('Signed file URLs: signingSecret must be at least 32 characters');
    this.base = options.publicBaseUrl.replace(/\/$/, '');
    this.now = options.now ?? (() => new Date());
  }

  private sign(parts: (string | number | null)[]): string {
    return createHmac('sha256', this.options.signingSecret)
      .update(['v1', ...parts.map((p) => (p === null ? '' : String(p)))].join('\n'))
      .digest('base64url');
  }

  private url(key: string, params: Record<string, string>): string {
    return `${this.base}/${key}?${new URLSearchParams(params).toString()}`;
  }

  createUploadUrl(input: PresignedUploadInput): PresignedUpload {
    assertSafeKey(input.key);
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

  createDownloadUrl(input: PresignedDownloadInput): PresignedDownload {
    assertSafeKey(input.key);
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
    assertSafeKey(key);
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
}

/** A file served by the signed-URL route (local disk or private Vercel Blob). */
export interface SignedDownloadSource {
  verifyRequest(key: string, query: Query, method: string): VerifiedLocalRequest;
  readForDownload(verified: VerifiedLocalRequest): Promise<{ body: Buffer; contentType: string; contentDisposition: string } | null>;
}

export function contentDispositionFor(verified: VerifiedLocalRequest): string {
  return verified.downloadFileName ? `attachment; filename="${verified.downloadFileName}"` : 'inline';
}
