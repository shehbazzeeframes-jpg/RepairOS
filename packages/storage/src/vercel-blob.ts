import * as blob from '@vercel/blob';
import { assertSafeKey } from './keys';
import {
  StorageError,
  type ObjectHead,
  type PresignedDownload,
  type PresignedDownloadInput,
  type PresignedUpload,
  type StorageProvider,
} from './provider';
import { contentDispositionFor, type Query, SignedFileUrls, type SignedDownloadSource, type VerifiedLocalRequest } from './signed-url';

/** The few @vercel/blob calls the adapter makes (injected in tests). */
export interface VercelBlobClient {
  put: typeof blob.put;
  get: typeof blob.get;
  head: typeof blob.head;
  del: typeof blob.del;
}

export interface VercelBlobOptions {
  /** BLOB_READ_WRITE_TOKEN. Null: the SDK authenticates with Vercel OIDC (VERCEL_OIDC_TOKEN + BLOB_STORE_ID). */
  token: string | null;
  /** HMAC key of our signed download URLs (STORAGE_SIGNING_SECRET, 32+ characters). */
  signingSecret: string;
  /** API route that streams the files (`${APP_URL}/api/files/local`, through the web app's /api proxy). */
  publicBaseUrl: string;
  client?: VercelBlobClient;
  now?: () => Date;
}

const isNotFound = (err: unknown) => err instanceof blob.BlobNotFoundError;

/**
 * Private Vercel Blob store. Objects are written with `access: 'private'` and never get a public URL: the browser gets
 * one of our HMAC-signed, expiring URLs (same scheme as the local-disk adapter), and the API route checks the signature
 * and streams the object from Blob. Uploads go through the API (multipart, image pipeline), so there is no presigned
 * PUT. Keys are checked with `assertSafeKey`; the tenant prefix check stays in the API's FileStorageService.
 */
export class VercelBlobStorageProvider implements StorageProvider, SignedDownloadSource {
  readonly name = 'vercel-blob' as const;
  private readonly client: VercelBlobClient;
  private readonly urls: SignedFileUrls;

  constructor(private readonly options: VercelBlobOptions) {
    this.client = options.client ?? { put: blob.put, get: blob.get, head: blob.head, del: blob.del };
    this.urls = new SignedFileUrls({ signingSecret: options.signingSecret, publicBaseUrl: options.publicBaseUrl, now: options.now });
  }

  private get auth(): { token?: string } {
    return this.options.token ? { token: this.options.token } : {};
  }

  async createUploadUrl(): Promise<PresignedUpload> {
    throw new StorageError('Direct uploads are not supported with Vercel Blob: upload through the API', 'BACKEND');
  }

  async createDownloadUrl(input: PresignedDownloadInput): Promise<PresignedDownload> {
    assertSafeKey(input.key);
    return this.urls.createDownloadUrl(input);
  }

  verifyRequest(key: string, query: Query, method: string): VerifiedLocalRequest {
    return this.urls.verifyRequest(key, query, method);
  }

  async readForDownload(verified: VerifiedLocalRequest): Promise<{ body: Buffer; contentType: string; contentDisposition: string } | null> {
    if (verified.op !== 'get') throw new StorageError('Not a download URL', 'BAD_SIGNATURE');
    const r = await this.fetch(verified.key);
    if (!r) return null;
    return { body: r.body, contentType: r.contentType, contentDisposition: contentDispositionFor(verified) };
  }

  async head(key: string): Promise<ObjectHead | null> {
    assertSafeKey(key);
    try {
      const h = await this.client.head(key, this.auth);
      return { key, size: h.size, contentType: h.contentType ?? null, lastModified: h.uploadedAt ?? null, etag: null };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw backend(err);
    }
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    try {
      await this.client.del(key, this.auth);
    } catch (err) {
      if (isNotFound(err)) return;
      throw backend(err);
    }
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    assertSafeKey(key);
    try {
      await this.client.put(key, body, { ...this.auth, access: 'private', contentType, addRandomSuffix: false, allowOverwrite: true });
    } catch (err) {
      throw backend(err);
    }
  }

  async get(key: string, maxBytes?: number): Promise<Buffer | null> {
    assertSafeKey(key);
    return (await this.fetch(key, maxBytes))?.body ?? null;
  }

  private async fetch(key: string, maxBytes?: number): Promise<{ body: Buffer; contentType: string } | null> {
    assertSafeKey(key);
    let r: Awaited<ReturnType<typeof blob.get>>;
    try {
      r = await this.client.get(key, { ...this.auth, access: 'private', useCache: false });
    } catch (err) {
      if (isNotFound(err)) return null;
      throw backend(err);
    }
    if (!r || r.statusCode !== 200) return null;
    if (maxBytes !== undefined && r.blob.size > maxBytes) {
      await r.stream.cancel().catch(() => undefined);
      throw new StorageError(`Object is larger than ${maxBytes} bytes`, 'TOO_LARGE');
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = r.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new StorageError(`Object is larger than ${maxBytes} bytes`, 'TOO_LARGE');
      }
      chunks.push(value);
    }
    return { body: Buffer.concat(chunks), contentType: r.blob.contentType || 'application/octet-stream' };
  }
}

function backend(err: unknown): StorageError {
  return new StorageError(`Vercel Blob: ${err instanceof Error ? err.message : String(err)}`, 'BACKEND');
}
