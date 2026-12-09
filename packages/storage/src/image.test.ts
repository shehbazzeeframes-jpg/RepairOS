import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { detectImageType, exifHasGps, heicSupported, ImageRejectedError, processImage } from './index';

/** 40×20 red/blue image (left half red) so orientation is visible. */
async function sample(format: 'jpeg' | 'png' | 'webp', opts: { gps?: boolean; orientation?: number; alpha?: boolean } = {}): Promise<Buffer> {
  const left = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#ff0000' } }).png().toBuffer();
  let img = sharp({ create: { width: 40, height: 20, channels: opts.alpha ? 4 : 3, background: opts.alpha ? { r: 0, g: 0, b: 255, alpha: 0.5 } : '#0000ff' } })
    .composite([{ input: left, left: 0, top: 0 }]);
  img = format === 'jpeg' ? img.jpeg() : format === 'png' ? img.png() : img.webp();
  if (opts.gps) {
    img = img.withExif({
      IFD0: { Make: 'SecretCam', Model: 'Phone 15', Copyright: 'Customer Name' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 2600/100', GPSLongitudeRef: 'W', GPSLongitude: '0/1 7/1 3900/100' },
    });
  }
  if (opts.orientation) img = img.withMetadata({ orientation: opts.orientation });
  return img.toBuffer();
}

describe('detectImageType (magic bytes)', () => {
  it('recognises JPEG, PNG, WebP, HEIC and AVIF headers', async () => {
    expect(detectImageType(await sample('jpeg'))).toBe('jpeg');
    expect(detectImageType(await sample('png'))).toBe('png');
    expect(detectImageType(await sample('webp'))).toBe('webp');
    const ftyp = (major: string, compat: string[]) => {
      const brands = Buffer.from([major, '\0\0\0\0', ...compat].join(''), 'latin1');
      const size = Buffer.alloc(4);
      size.writeUInt32BE(8 + brands.length);
      return Buffer.concat([size, Buffer.from('ftyp'), brands, Buffer.alloc(16)]);
    };
    expect(detectImageType(ftyp('heic', ['mif1', 'heic']))).toBe('heic');
    expect(detectImageType(ftyp('mif1', ['mif1', 'heic']))).toBe('heic');
    expect(detectImageType(ftyp('avif', ['mif1', 'avif']))).toBe('avif');
  });

  it('ignores names and declared types: a script, a PDF, a GIF and an SVG are not images', () => {
    expect(detectImageType(Buffer.from('<script>alert(1)</script>'))).toBeNull();
    expect(detectImageType(Buffer.from('%PDF-1.7\n'))).toBeNull();
    expect(detectImageType(Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'))).toBeNull();
    expect(detectImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(detectImageType(Buffer.alloc(0))).toBeNull();
  });
});

describe('processImage', () => {
  it('strips GPS and all other metadata from a JPEG with GPS EXIF', async () => {
    const input = await sample('jpeg', { gps: true });
    const inMeta = await sharp(input).metadata();
    expect(exifHasGps(inMeta.exif)).toBe(true);
    expect(input.includes(Buffer.from('SecretCam'))).toBe(true);

    const out = await processImage(input);
    expect(out.source).toMatchObject({ type: 'jpeg', hadExif: true, hadGps: true, width: 40, height: 20 });
    for (const v of [out.image, out.thumbnail]) {
      const meta = await sharp(v.data).metadata();
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(meta.icc).toBeUndefined();
      expect(exifHasGps(meta.exif)).toBe(false);
      expect(v.data.includes(Buffer.from('SecretCam'))).toBe(false);
      expect(v.data.includes(Buffer.from('Customer Name'))).toBe(false);
      expect(v.data.includes(Buffer.from('Exif\0\0', 'latin1'))).toBe(false);
    }
  });

  it('auto-rotates by EXIF orientation before stripping it', async () => {
    const input = await sample('jpeg', { orientation: 6 }); // 90° clockwise
    const out = await processImage(input, { format: 'jpeg' });
    expect(out.source.orientation).toBe(6);
    expect([out.image.width, out.image.height]).toEqual([20, 40]);
    const meta = await sharp(out.image.data).metadata();
    expect(meta.orientation).toBeUndefined();
    // The red half (originally left) is now on top.
    const { data, info } = await sharp(out.image.data).raw().toBuffer({ resolveWithObject: true });
    const px = (x: number, y: number) => Array.from(data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3));
    expect(px(10, 5)[0]).toBeGreaterThan(200);
    expect(px(10, 35)[2]).toBeGreaterThan(200);
  });

  it('re-encodes to WebP by default, JPEG on request (flattening transparency), and returns sizes and SHA-256', async () => {
    const png = await sample('png', { alpha: true });
    const webp = await processImage(png);
    expect(webp.image).toMatchObject({ format: 'webp', contentType: 'image/webp', ext: 'webp', width: 40, height: 20 });
    expect(webp.image.bytes).toBe(webp.image.data.length);
    expect(webp.image.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(webp.source.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(detectImageType(webp.image.data)).toBe('webp');

    const jpg = await processImage(png, { format: 'jpeg' });
    expect(jpg.image).toMatchObject({ format: 'jpeg', contentType: 'image/jpeg', ext: 'jpg' });
    expect(detectImageType(jpg.thumbnail.data)).toBe('jpeg');
    expect((await sharp(jpg.image.data).metadata()).hasAlpha).toBe(false);

    expect((await processImage(await sample('webp'))).source.type).toBe('webp');
  });

  it('downsizes to maxDimension and makes a thumbnail, never enlarging', async () => {
    const big = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#888' } }).jpeg().toBuffer();
    const out = await processImage(big, { maxDimension: 1600, thumbnailSize: 200 });
    expect([out.image.width, out.image.height]).toEqual([1600, 800]);
    expect([out.thumbnail.width, out.thumbnail.height]).toEqual([200, 100]);
    const small = await processImage(await sample('png'), { thumbnailSize: 320 });
    expect([small.thumbnail.width, small.thumbnail.height]).toEqual([40, 20]);
  });

  it.each([
    ['empty', Buffer.alloc(0), 'EMPTY'],
    ['a script renamed .jpg', Buffer.from('<script>alert(1)</script>'), 'UNSUPPORTED_TYPE'],
    ['a truncated JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]), 'CORRUPT'],
  ])('rejects %s', async (_label, buf, code) => {
    const err = await processImage(buf).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageRejectedError);
    expect((err as ImageRejectedError).code).toBe(code);
  });

  it('rejects oversized files and too many pixels (configurable)', async () => {
    const input = await sample('jpeg');
    await expect(processImage(input, { maxInputBytes: input.length - 1 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(processImage(input, { maxInputPixels: 799 })).rejects.toMatchObject({ code: 'TOO_MANY_PIXELS' });
  });

  it('HEIC: decoded when this sharp build supports it, otherwise rejected with HEIC_UNSUPPORTED', async () => {
    const heicHeader = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\0\0\0\0mif1heic', 'latin1'), Buffer.alloc(32)]);
    const err = (await processImage(heicHeader).catch((e: unknown) => e)) as ImageRejectedError;
    expect(err.code).toBe(heicSupported() ? 'CORRUPT' : 'HEIC_UNSUPPORTED');
  });
});
