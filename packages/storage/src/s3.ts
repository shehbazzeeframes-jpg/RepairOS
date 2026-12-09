import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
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

export interface S3StorageOptions {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** R2: `https://<account-id>.r2.cloudflarestorage.com`; omit for AWS S3. */
  endpoint?: string;
  /** R2: "auto". */
  region?: string;
  /** MinIO needs path-style URLs; R2 and AWS work with virtual-hosted style. */
  forcePathStyle?: boolean;
  /** Injected in tests (an object with `handle(request)`), so no real HTTP is made. */
  requestHandler?: S3ClientConfig['requestHandler'];
  now?: () => Date;
}

/** R2's S3 endpoint for an account id. */
export const r2Endpoint = (accountId: string): string => `https://${accountId}.r2.cloudflarestorage.com`;

function notFound(err: unknown): boolean {
  if (err instanceof S3ServiceException) return err.$metadata.httpStatusCode === 404 || err.name === 'NotFound' || err.name === 'NoSuchKey';
  return false;
}

function backend(err: unknown): StorageError {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return new StorageError(`S3 request failed (${msg})`, 'BACKEND');
}

/**
 * S3-compatible adapter (Cloudflare R2, AWS S3, MinIO) with the AWS SDK v3. The SDK is worth it here: SigV4
 * presigning and the S3 error model are fiddly to get right by hand.
 *
 * Upload URLs are presigned PUTs with Content-Type and the exact Content-Length as signed headers, so the bucket
 * refuses a different type or size. (Presigned POST policies with content-length-range are not supported by R2.)
 */
export class S3StorageProvider implements StorageProvider {
  readonly name = 's3' as const;
  readonly client: S3Client;

  constructor(private readonly options: S3StorageOptions) {
    for (const k of ['bucket', 'accessKeyId', 'secretAccessKey'] as const) if (!options[k]) throw new Error(`S3StorageProvider: ${k} is required`);
    this.client = new S3Client({
      region: options.region ?? 'auto',
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle ?? false,
      credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      requestHandler: options.requestHandler,
      // R2 does not support the newer default CRC32 request checksums on presigned PUTs.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private signingDate(): Date | undefined {
    return this.options.now?.();
  }

  async createUploadUrl(input: PresignedUploadInput): Promise<PresignedUpload> {
    assertSafeKey(input.key);
    checkUploadInput(input);
    const expiresIn = ttl(input.expiresInSeconds);
    const command = new PutObjectCommand({
      Bucket: this.options.bucket,
      Key: input.key,
      ContentType: input.contentType,
      ContentLength: input.contentLength,
    });
    const signingDate = this.signingDate() ?? new Date();
    const url = await getSignedUrl(this.client, command, {
      expiresIn,
      signingDate,
      signableHeaders: new Set(['content-type', 'content-length']),
    });
    return {
      url,
      method: 'PUT',
      headers: { 'Content-Type': input.contentType, 'Content-Length': String(input.contentLength) },
      key: input.key,
      expiresAt: new Date(signingDate.getTime() + expiresIn * 1000),
      enforced: { contentType: true, contentLength: true },
    };
  }

  async createDownloadUrl(input: PresignedDownloadInput): Promise<PresignedDownload> {
    assertSafeKey(input.key);
    const expiresIn = ttl(input.expiresInSeconds);
    const command = new GetObjectCommand({
      Bucket: this.options.bucket,
      Key: input.key,
      ...(input.downloadFileName ? { ResponseContentDisposition: `attachment; filename="${safeDownloadName(input.downloadFileName)}"` } : {}),
    });
    const signingDate = this.signingDate() ?? new Date();
    const url = await getSignedUrl(this.client, command, { expiresIn, signingDate });
    return { url, expiresAt: new Date(signingDate.getTime() + expiresIn * 1000) };
  }

  async head(key: string): Promise<ObjectHead | null> {
    assertSafeKey(key);
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: key }));
      return {
        key,
        size: res.ContentLength ?? 0,
        contentType: res.ContentType ?? null,
        lastModified: res.LastModified ?? null,
        etag: res.ETag ?? null,
      };
    } catch (err) {
      if (notFound(err)) return null;
      throw backend(err);
    }
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: key }));
    } catch (err) {
      if (notFound(err)) return;
      throw backend(err);
    }
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    assertSafeKey(key);
    try {
      await this.client.send(
        new PutObjectCommand({ Bucket: this.options.bucket, Key: key, Body: body, ContentType: contentType, ContentLength: body.length }),
      );
    } catch (err) {
      throw backend(err);
    }
  }

  async get(key: string, maxBytes?: number): Promise<Buffer | null> {
    assertSafeKey(key);
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: key }));
      if (maxBytes !== undefined && (res.ContentLength ?? 0) > maxBytes) {
        (res.Body as { destroy?: () => void } | undefined)?.destroy?.();
        throw new StorageError(`Object is larger than ${maxBytes} bytes`, 'TOO_LARGE');
      }
      if (!res.Body) return Buffer.alloc(0);
      const bytes = await res.Body.transformToByteArray();
      if (maxBytes !== undefined && bytes.length > maxBytes) throw new StorageError(`Object is larger than ${maxBytes} bytes`, 'TOO_LARGE');
      return Buffer.from(bytes);
    } catch (err) {
      if (err instanceof StorageError) throw err;
      if (notFound(err)) return null;
      throw backend(err);
    }
  }
}
