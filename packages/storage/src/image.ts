import { createHash } from 'node:crypto';
import sharp, { type Metadata, type Sharp } from 'sharp';

/**
 * Device-photo pipeline: verify the real type from magic bytes, refuse other files and oversized ones, auto-rotate
 * by EXIF orientation, strip ALL metadata (EXIF incl. GPS, XMP, IPTC, ICC: pixels are converted to sRGB first),
 * re-encode, and make a thumbnail. Uploads are never served as uploaded: only the re-encoded output is stored.
 */

export type DetectedImageType = 'jpeg' | 'png' | 'webp' | 'heic' | 'avif';

/** Content types the API may presign uploads for (HEIC only where `heicSupported()`). */
export const ACCEPTED_UPLOAD_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'] as const;

export const DEFAULT_MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);

/** Type from the first bytes only; the Content-Type header and file name are never trusted. */
export function detectImageType(buf: Buffer): DetectedImageType | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.length >= 16 && buf.toString('latin1', 4, 8) === 'ftyp') {
    const boxSize = Math.min(buf.readUInt32BE(0), buf.length, 64);
    const brands = [buf.toString('latin1', 8, 12)];
    for (let i = 16; i + 4 <= boxSize; i += 4) brands.push(buf.toString('latin1', i, i + 4));
    if (brands.some((b) => HEIC_BRANDS.has(b))) return 'heic';
    if (brands.includes('avif') || brands.includes('avis')) return 'avif';
  }
  return null;
}

/**
 * Whether this sharp build can decode HEIC. The prebuilt sharp binaries ship libheif with AV1 only (HEVC is
 * patent-encumbered), so this is normally false; see README "HEIC". Browsers on iOS convert HEIC to JPEG when a
 * photo is picked through `<input type="file" accept="image/jpeg,image/png,image/webp">`.
 */
export function heicSupported(): boolean {
  const suffixes = (sharp.format.heif?.input as { fileSuffix?: string[] } | undefined)?.fileSuffix ?? [];
  return suffixes.includes('.heic');
}

export type ImageRejectionCode = 'EMPTY' | 'TOO_LARGE' | 'UNSUPPORTED_TYPE' | 'HEIC_UNSUPPORTED' | 'TOO_MANY_PIXELS' | 'CORRUPT';

export class ImageRejectedError extends Error {
  constructor(
    message: string,
    readonly code: ImageRejectionCode,
  ) {
    super(message);
    this.name = 'ImageRejectedError';
  }
}

export type OutputFormat = 'webp' | 'jpeg';

export interface ProcessImageOptions {
  /** Default 15 MB. */
  maxInputBytes?: number;
  /** Decompression-bomb guard. Default 50 megapixels. */
  maxInputPixels?: number;
  /** Longest side of the stored image. Default 2048. */
  maxDimension?: number;
  /** Longest side of the thumbnail. Default 320. */
  thumbnailSize?: number;
  /** Default webp. */
  format?: OutputFormat;
  /** Default 82. */
  quality?: number;
  /** Review M7: sharp's own per-pipeline time limit (`.timeout`). Default 10 s. */
  timeoutSeconds?: number;
}

export interface ImageVariant {
  data: Buffer;
  format: OutputFormat;
  contentType: 'image/webp' | 'image/jpeg';
  /** "webp" | "jpg", for the object key. */
  ext: 'webp' | 'jpg';
  width: number;
  height: number;
  bytes: number;
  /** Hex SHA-256 of `data`. */
  sha256: string;
}

export interface ProcessedImage {
  image: ImageVariant;
  thumbnail: ImageVariant;
  source: {
    type: DetectedImageType;
    width: number;
    height: number;
    bytes: number;
    sha256: string;
    /** EXIF orientation (1–8) applied before stripping; 1 when absent. */
    orientation: number;
    /** What the upload carried (all removed from the output). */
    hadExif: boolean;
    hadGps: boolean;
    hadIcc: boolean;
    hadXmp: boolean;
  };
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * True when an EXIF block (as returned by sharp's `metadata().exif`, starting with "Exif\0\0" or directly with the
 * TIFF header) has a GPS IFD pointer (tag 0x8825) in IFD0.
 */
export function exifHasGps(exif: Buffer | undefined): boolean {
  if (!exif || exif.length < 14) return false;
  const start = exif.toString('latin1', 0, 4) === 'Exif' ? 6 : 0;
  const order = exif.toString('latin1', start, start + 2);
  if (order !== 'II' && order !== 'MM') return false;
  const le = order === 'II';
  const u16 = (o: number) => (le ? exif.readUInt16LE(o) : exif.readUInt16BE(o));
  const u32 = (o: number) => (le ? exif.readUInt32LE(o) : exif.readUInt32BE(o));
  try {
    const ifd0 = start + u32(start + 4);
    const count = u16(ifd0);
    for (let i = 0; i < count; i++) {
      if (u16(ifd0 + 2 + i * 12) === 0x8825) return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function encode(pipeline: Sharp, format: OutputFormat, quality: number): Promise<ImageVariant> {
  const out =
    format === 'webp'
      ? pipeline.webp({ quality, effort: 4 })
      : pipeline.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
  const { data, info } = await out.toBuffer({ resolveWithObject: true });
  return {
    data,
    format,
    contentType: format === 'webp' ? 'image/webp' : 'image/jpeg',
    ext: format === 'webp' ? 'webp' : 'jpg',
    width: info.width,
    height: info.height,
    bytes: data.length,
    sha256: sha256(data),
  };
}

export async function processImage(input: Buffer, options: ProcessImageOptions = {}): Promise<ProcessedImage> {
  const maxBytes = options.maxInputBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const maxPixels = options.maxInputPixels ?? 50_000_000;
  const maxDim = options.maxDimension ?? 2048;
  const thumbSize = options.thumbnailSize ?? 320;
  const format = options.format ?? 'webp';
  const quality = options.quality ?? 82;
  const timeoutSeconds = options.timeoutSeconds ?? 10;

  if (input.length === 0) throw new ImageRejectedError('The file is empty', 'EMPTY');
  if (input.length > maxBytes) throw new ImageRejectedError(`The file is larger than ${maxBytes} bytes`, 'TOO_LARGE');
  const type = detectImageType(input);
  if (!type || type === 'avif') throw new ImageRejectedError('Only JPEG, PNG, WebP or HEIC photos are accepted', 'UNSUPPORTED_TYPE');
  if (type === 'heic' && !heicSupported()) {
    throw new ImageRejectedError('HEIC photos are not supported on this server; upload JPEG (iPhone: Settings → Camera → Formats → Most Compatible)', 'HEIC_UNSUPPORTED');
  }

  const open = () => sharp(input, { limitInputPixels: maxPixels, failOn: 'error', animated: false });
  let meta: Metadata;
  try {
    meta = await open().metadata();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/pixel limit/i.test(msg)) throw new ImageRejectedError('The image has too many pixels', 'TOO_MANY_PIXELS');
    throw new ImageRejectedError('The image could not be read', 'CORRUPT');
  }
  const expectedFormat = type === 'heic' ? 'heif' : type;
  if (meta.format !== expectedFormat || !meta.width || !meta.height) throw new ImageRejectedError('The image could not be read', 'CORRUPT');
  if (meta.width * meta.height > maxPixels) throw new ImageRejectedError('The image has too many pixels', 'TOO_MANY_PIXELS');

  let image: ImageVariant;
  let thumbnail: ImageVariant;
  try {
    // rotate() without arguments applies the EXIF orientation; sharp writes no metadata unless asked to
    // (no withMetadata/keepExif/keepIccProfile here), and toColourspace converts pixels before the ICC profile is dropped.
    image = await encode(
      open().rotate().resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true }).toColourspace('srgb').timeout({ seconds: timeoutSeconds }),
      format,
      quality,
    );
    thumbnail = await encode(
      sharp(image.data).resize({ width: thumbSize, height: thumbSize, fit: 'inside', withoutEnlargement: true }).timeout({ seconds: timeoutSeconds }),
      format,
      Math.min(quality, 75),
    );
  } catch (err) {
    if (err instanceof ImageRejectedError) throw err;
    throw new ImageRejectedError('The image could not be processed', 'CORRUPT');
  }

  // Defence in depth: refuse to return anything that still carries metadata.
  for (const v of [image, thumbnail]) {
    const m = await sharp(v.data).metadata();
    if (m.exif || m.xmp || m.iptc || m.icc) throw new Error('Image pipeline left metadata in the output');
  }

  return {
    image,
    thumbnail,
    source: {
      type,
      width: meta.width,
      height: meta.height,
      bytes: input.length,
      sha256: sha256(input),
      orientation: meta.orientation ?? 1,
      hadExif: Boolean(meta.exif),
      hadGps: exifHasGps(meta.exif),
      hadIcc: Boolean(meta.icc),
      hadXmp: Boolean(meta.xmp),
    },
  };
}
