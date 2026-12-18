/**
 * Object storage behind one interface (docs/ARCHITECTURE.md "File storage"): S3-compatible (Cloudflare R2, AWS S3,
 * MinIO) in production, local disk in development/test. Buckets are private; browsers only ever get short-lived
 * signed URLs.
 */

export interface PresignedUploadInput {
  /** Object key from `buildUploadKey` (never a user-supplied name). */
  key: string;
  /** The MIME type the client must send as Content-Type. */
  contentType: string;
  /** The exact size in bytes the client declared (checked against `maxBytes` before signing). */
  contentLength: number;
  /** Upper bound for this kind of upload; a declared size above it is refused. */
  maxBytes: number;
  /** URL lifetime; default 5 minutes. */
  expiresInSeconds?: number;
}

export interface PresignedUpload {
  url: string;
  method: 'PUT';
  /** Headers the client must send exactly (they are part of the signature). */
  headers: Record<string, string>;
  key: string;
  expiresAt: Date;
  /**
   * What the storage backend itself enforces. S3/R2 presigned PUT enforce Content-Type and the exact
   * Content-Length because both are signed headers; local disk enforces both on write. The API must still
   * `head` the object after upload and re-check it (and re-check the real type with the image pipeline).
   */
  enforced: { contentType: boolean; contentLength: boolean };
}

export interface PresignedDownloadInput {
  key: string;
  /** Default 5 minutes. */
  expiresInSeconds?: number;
  /** Sets Content-Disposition: attachment with this (sanitised) file name; inline when omitted. */
  downloadFileName?: string;
}

export interface PresignedDownload {
  url: string;
  expiresAt: Date;
}

export interface ObjectHead {
  key: string;
  size: number;
  contentType: string | null;
  lastModified: Date | null;
  etag: string | null;
}

export interface StorageProvider {
  readonly name: 's3' | 'local' | 'vercel-blob';
  createUploadUrl(input: PresignedUploadInput): Promise<PresignedUpload>;
  createDownloadUrl(input: PresignedDownloadInput): Promise<PresignedDownload>;
  /** Null when the object does not exist. */
  head(key: string): Promise<ObjectHead | null>;
  /** Idempotent: deleting a missing object succeeds. */
  delete(key: string): Promise<void>;
  /** Server-side write (processed images, thumbnails). */
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** Server-side read (the raw upload, for the image pipeline). Null when missing. Refuses objects over `maxBytes`. */
  get(key: string, maxBytes?: number): Promise<Buffer | null>;
}

export class StorageError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_KEY' | 'TOO_LARGE' | 'BAD_CONTENT_TYPE' | 'BAD_SIGNATURE' | 'EXPIRED' | 'NOT_FOUND' | 'BACKEND',
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

export const DEFAULT_URL_TTL_SECONDS = 300;
/** S3 SigV4 presigned URLs cannot live longer than 7 days. */
export const MAX_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

export function ttl(seconds: number | undefined): number {
  const s = seconds ?? DEFAULT_URL_TTL_SECONDS;
  if (!Number.isInteger(s) || s < 1 || s > MAX_URL_TTL_SECONDS) throw new StorageError(`URL lifetime must be 1..${MAX_URL_TTL_SECONDS} seconds`, 'BACKEND');
  return s;
}

/** Validates the declared upload against its limit; shared by both adapters. */
export function checkUploadInput(input: PresignedUploadInput): void {
  if (!Number.isInteger(input.contentLength) || input.contentLength < 1) throw new StorageError('contentLength must be a positive integer', 'TOO_LARGE');
  if (input.contentLength > input.maxBytes) throw new StorageError(`File is larger than ${input.maxBytes} bytes`, 'TOO_LARGE');
  if (!/^[a-z]+\/[a-z0-9.+-]+$/i.test(input.contentType)) throw new StorageError('Invalid content type', 'BAD_CONTENT_TYPE');
}

/** A file name safe for Content-Disposition: ASCII letters, digits, dot, dash, underscore; at most 100 chars. */
export function safeDownloadName(name: string): string {
  const cleaned = name
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '')
    .slice(0, 100);
  return cleaned || 'download';
}
