import { type CallHandler, type ExecutionContext, Inject, Injectable, type NestInterceptor, mixin, type Type } from '@nestjs/common';
import {
  IMAGE_DECODE_TIMEOUT_MS,
  IMAGE_MAX_MEGAPIXELS,
  LOGO_MAX_EDGE_PX,
  PHOTO_JPEG_QUALITY,
  PHOTO_MAX_EDGE_PX,
  PHOTO_THUMB_EDGE_PX,
  SIGNATURE_MAX_BYTES,
  SIGNATURE_MAX_HEIGHT_PX,
  SIGNATURE_MAX_WIDTH_PX,
  SIGNATURE_MIN_COVERAGE,
  UPLOAD_FILE_FIELD,
} from '@repairos/contracts';
import { detectImageType, ImageRejectedError, processImage } from '@repairos/storage';
import type { Request, Response } from 'express';
import multer from 'multer';
import { finalize } from 'rxjs';
import sharp from 'sharp';
import type { AuthedRequest } from '../auth/auth-context';
import { ApiException, apiError, validationFailed } from '../common/errors';
import { imageProcessing, SHARP_THREADS, UploadLimiter } from './upload-limits';

// Review M7: bounded libvips threads per pipeline (pipelines themselves are limited by `imageProcessing`).
sharp.concurrency(SHARP_THREADS);
/** sharp's own per-pipeline time limit (seconds), on top of the decode timeout race. */
const SHARP_TIMEOUT_SECONDS = Math.ceil(IMAGE_DECODE_TIMEOUT_MS / 1000);

/** One uploaded file, in memory (never written to disk as uploaded). */
export interface UploadedFileBuffer {
  buffer: Buffer;
  size: number;
  /** Sprint 7: the client's file name (imports keep it as `fileName`; never used as a path). */
  originalName?: string;
}

export type UploadRequest = Request & { file?: { buffer: Buffer; size: number; originalname?: string }; body: Record<string, unknown> };

/**
 * Multipart parsing for ONE `file` field (+ small text fields), in memory, with a byte limit: over it → 413
 * FILE_TOO_LARGE before the rest of the body is read. Runs after the guards (permission and X-Shop-Id checks), so a
 * stale tab fails before any bytes are processed or stored.
 *
 * Review M7: with `limitUser` (photos, signatures, staged uploads, logos) the per-user upload rate limit and the
 * per-user in-flight limit are checked BEFORE multer reads the body (429), and the in-flight slot is held until the
 * response is sent.
 */
export function UploadInterceptor(maxBytes: number, opts: { limitUser?: boolean; fieldSize?: number } = {}): Type<NestInterceptor> {
  const fieldSize = opts.fieldSize ?? 2000;
  const limitUser = opts.limitUser ?? true;
  @Injectable()
  class Interceptor implements NestInterceptor {
    constructor(@Inject(UploadLimiter) private readonly limiter: UploadLimiter) {}

    async intercept(ctx: ExecutionContext, next: CallHandler) {
      const req = ctx.switchToHttp().getRequest<Request>();
      const res = ctx.switchToHttp().getResponse<Response>();
      const userId = (req as AuthedRequest).auth?.user.id;
      const release = limitUser && userId ? await this.limiter.acquire(userId) : () => undefined;
      const parse = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1, fields: 12, fieldSize, parts: 16 } }).single(
        UPLOAD_FILE_FIELD,
      );
      try {
        await new Promise<void>((resolve, reject) => {
          parse(req, res, (err?: unknown) => {
            if (!err) return resolve();
            const code = (err as { code?: string }).code;
            if (code === 'LIMIT_FILE_SIZE') return reject(apiError('FILE_TOO_LARGE', { maxMb: String(Math.round(maxBytes / 1024 / 102.4) / 10) }));
            reject(validationFailed([{ path: [UPLOAD_FILE_FIELD], message: 'Send one file as multipart/form-data field "file"' }]));
          });
        });
      } catch (err) {
        release();
        throw err;
      }
      return next.handle().pipe(finalize(release));
    }
  }
  return mixin(Interceptor);
}

/** The parsed file, or 400 when none was sent. */
export function requireFile(req: UploadRequest): UploadedFileBuffer {
  const f = req.file;
  if (!f || f.size === 0) throw validationFailed([{ path: [UPLOAD_FILE_FIELD], message: 'Choose a file' }]);
  return { buffer: f.buffer, size: f.size, ...(f.originalname ? { originalName: f.originalname } : {}) };
}

/** Text fields of the multipart body (strings only). */
export function formFields(req: UploadRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.body ?? {})) if (typeof v === 'string') out[k] = v;
  return out;
}

/** `ImageRejectedError` → the contracts error code (PH4). */
export function imageError(err: unknown, maxBytes: number): never {
  if (err instanceof ImageRejectedError) {
    switch (err.code) {
      case 'UNSUPPORTED_TYPE':
        throw apiError('UNSUPPORTED_FILE_TYPE');
      case 'HEIC_UNSUPPORTED':
        throw apiError('HEIC_UNSUPPORTED');
      case 'TOO_LARGE':
        throw apiError('FILE_TOO_LARGE', { maxMb: String(Math.round(maxBytes / 1024 / 102.4) / 10) });
      default:
        throw apiError('IMAGE_UNREADABLE');
    }
  }
  if (err instanceof ApiException) throw err;
  throw apiError('IMAGE_UNREADABLE');
}

async function withDecodeTimeout<T>(work: Promise<T>, ms = IMAGE_DECODE_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(apiError('IMAGE_UNREADABLE')), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ProcessedFile {
  data: Buffer;
  contentType: 'image/jpeg' | 'image/png';
  ext: 'jpg' | 'png';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

export interface ProcessedPhoto {
  image: ProcessedFile;
  thumb: ProcessedFile;
}

const sha = async (b: Buffer) => (await import('node:crypto')).createHash('sha256').update(b).digest('hex');

/**
 * PH4.1–4.3 / B14: magic bytes (JPEG/PNG/WebP; HEIC → 415 HEIC_UNSUPPORTED), decode + re-encode as JPEG q82 ≤ 2560 px
 * (auto-rotated, ALL metadata incl. GPS stripped by `processImage`), 400 px thumbnail, ≤ 50 MP, decode ≤ 10 s.
 */
export async function processPhoto(input: Buffer, maxBytes: number): Promise<ProcessedPhoto> {
  return imageProcessing.run(() => processPhotoNow(input, maxBytes));
}

async function processPhotoNow(input: Buffer, maxBytes: number): Promise<ProcessedPhoto> {
  try {
    const p = await withDecodeTimeout(
      processImage(input, {
        maxInputBytes: maxBytes,
        maxInputPixels: IMAGE_MAX_MEGAPIXELS * 1_000_000,
        maxDimension: PHOTO_MAX_EDGE_PX,
        thumbnailSize: PHOTO_THUMB_EDGE_PX,
        format: 'jpeg',
        quality: PHOTO_JPEG_QUALITY,
        timeoutSeconds: SHARP_TIMEOUT_SECONDS,
      }),
    );
    const conv = (v: typeof p.image): ProcessedFile => ({
      data: v.data,
      contentType: 'image/jpeg',
      ext: 'jpg',
      width: v.width,
      height: v.height,
      bytes: v.bytes,
      sha256: v.sha256,
    });
    return { image: conv(p.image), thumb: conv(p.thumbnail) };
  } catch (err) {
    imageError(err, maxBytes);
  }
}

/**
 * SG1.6: a PNG only (sniffed), ≤ 200 KB, ≤ 1200×400, ink on ≥ 2% of the pad; re-encoded as PNG flattened on white
 * with no metadata. Blank or oversized → 400 VALIDATION_FAILED.
 */
export async function processSignature(input: Buffer): Promise<ProcessedFile> {
  return imageProcessing.run(() => processSignatureNow(input));
}

async function processSignatureNow(input: Buffer): Promise<ProcessedFile> {
  if (input.length > SIGNATURE_MAX_BYTES) throw apiError('FILE_TOO_LARGE', { maxMb: '0.2' });
  if (detectImageType(input) !== 'png') throw apiError('UNSUPPORTED_FILE_TYPE', undefined, 'A signature must be a PNG image.');
  try {
    const meta = await withDecodeTimeout(sharp(input, { limitInputPixels: SIGNATURE_MAX_WIDTH_PX * SIGNATURE_MAX_HEIGHT_PX * 4 }).metadata());
    if (!meta.width || !meta.height || meta.format !== 'png') throw apiError('IMAGE_UNREADABLE');
    if (meta.width > SIGNATURE_MAX_WIDTH_PX || meta.height > SIGNATURE_MAX_HEIGHT_PX) {
      throw validationFailed([{ path: ['file'], message: `Use a signature of at most ${SIGNATURE_MAX_WIDTH_PX}×${SIGNATURE_MAX_HEIGHT_PX} pixels` }]);
    }
    const flat = sharp(input).flatten({ background: '#ffffff' }).timeout({ seconds: SHARP_TIMEOUT_SECONDS });
    const { data: grey, info } = await flat.clone().greyscale().raw().toBuffer({ resolveWithObject: true });
    let ink = 0;
    for (let i = 0; i < grey.length; i += info.channels) if (grey[i]! < 160) ink++;
    if (ink / (info.width * info.height) < SIGNATURE_MIN_COVERAGE) {
      throw validationFailed([{ path: ['file'], message: 'The signature is empty. Ask the customer to sign again.' }]);
    }
    const out = await flat.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
    return { data: out.data, contentType: 'image/png', ext: 'png', width: out.info.width, height: out.info.height, bytes: out.data.length, sha256: await sha(out.data) };
  } catch (err) {
    if (err instanceof ApiException) throw err;
    throw apiError('IMAGE_UNREADABLE');
  }
}

/** PR4.1: PNG/JPEG/WebP ≤ 2 MB (never SVG), re-encoded PNG ≤ 1024 px with PH4 rules (metadata stripped). */
export async function processLogo(input: Buffer, maxBytes: number): Promise<ProcessedFile> {
  return imageProcessing.run(() => processLogoNow(input, maxBytes));
}

async function processLogoNow(input: Buffer, maxBytes: number): Promise<ProcessedFile> {
  if (input.length > maxBytes) throw apiError('FILE_TOO_LARGE', { maxMb: String(maxBytes / 1024 / 1024) });
  const type = detectImageType(input);
  if (type === 'heic') throw apiError('HEIC_UNSUPPORTED');
  if (type !== 'jpeg' && type !== 'png' && type !== 'webp') throw apiError('UNSUPPORTED_FILE_TYPE');
  try {
    const meta = await withDecodeTimeout(sharp(input, { limitInputPixels: IMAGE_MAX_MEGAPIXELS * 1_000_000, failOn: 'error' }).metadata());
    if (!meta.width || !meta.height) throw apiError('IMAGE_UNREADABLE');
    const out = await sharp(input, { limitInputPixels: IMAGE_MAX_MEGAPIXELS * 1_000_000 })
      .rotate()
      .resize({ width: LOGO_MAX_EDGE_PX, height: LOGO_MAX_EDGE_PX, fit: 'inside', withoutEnlargement: true })
      .toColourspace('srgb')
      .png({ compressionLevel: 9 })
      .timeout({ seconds: SHARP_TIMEOUT_SECONDS })
      .toBuffer({ resolveWithObject: true });
    return { data: out.data, contentType: 'image/png', ext: 'png', width: out.info.width, height: out.info.height, bytes: out.data.length, sha256: await sha(out.data) };
  } catch (err) {
    if (err instanceof ApiException) throw err;
    throw apiError('IMAGE_UNREADABLE');
  }
}
