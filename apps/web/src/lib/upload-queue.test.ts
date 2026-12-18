import { describe, expect, it } from 'vitest';
import {
  createMockTransport,
  fitWithin,
  hasUnfinishedUploads,
  runUpload,
  uploadReducer,
  uploadSummary,
  validatePhotoFiles,
  type MockAttachment,
  type UploadAction,
  type UploadItem,
} from './upload-queue';
import { PHOTO_UPLOAD_BUDGET, shrinkToBudget } from './upload-queue';

const MB = 1024 * 1024;

function harness() {
  let state: UploadItem<MockAttachment>[] = [];
  const log: string[] = [];
  const dispatch = (a: UploadAction<MockAttachment>) => {
    state = uploadReducer(state, a);
    log.push(a.type);
  };
  return { get: () => state, dispatch, log };
}

const blob = new Blob(['x']);

describe('validatePhotoFiles', () => {
  it('accepts photos and rejects other types and big files with plain reasons', () => {
    const r = validatePhotoFiles(
      [
        { name: 'a.jpg', size: MB, type: 'image/jpeg' },
        { name: 'b.heic', size: MB, type: '' },
        { name: 'b2.webp', size: MB, type: '' },
        { name: 'c.pdf', size: MB, type: 'application/pdf' },
        { name: 'd.svg', size: 1, type: 'image/svg+xml' },
        { name: 'e.png', size: 16 * MB, type: 'image/png' },
      ],
      { alreadyOnTicket: 0 },
    );
    // HEIC is refused by the API (decision log): the web says so before uploading.
    expect(r.accepted.map((f) => f.name)).toEqual(['a.jpg', 'b2.webp']);
    expect(r.rejected).toEqual([
      { name: 'b.heic', reason: 'HEIC can’t be used: take it with the camera button' },
      { name: 'c.pdf', reason: 'Only photos (JPEG, PNG or WebP)' },
      { name: 'd.svg', reason: 'Only photos (JPEG, PNG or WebP)' },
      { name: 'e.png', reason: 'Larger than 15 MB' },
    ]);
  });

  it('keeps to 20 per ticket, counting photos already there', () => {
    const files = Array.from({ length: 4 }, (_, i) => ({
      name: `${i}.jpg`,
      size: 1,
      type: 'image/jpeg',
    }));
    const r = validatePhotoFiles(files, { alreadyOnTicket: 18 });
    expect(r.accepted).toHaveLength(2);
    expect(r.rejected.map((x) => x.reason)).toEqual([
      '20 photos per ticket',
      '20 photos per ticket',
    ]);
  });
});

describe('fitWithin', () => {
  it('downsizes the long edge to 2560 and never upscales', () => {
    expect(fitWithin(4032, 3024)).toEqual({ width: 2560, height: 1920, scaled: true });
    expect(fitWithin(3024, 4032)).toEqual({ width: 1920, height: 2560, scaled: true });
    expect(fitWithin(1200, 800)).toEqual({ width: 1200, height: 800, scaled: false });
  });
});

describe('uploadReducer', () => {
  it('only lets progress grow, and clamps it', () => {
    let s = uploadReducer<unknown>([], { type: 'add', items: [{ id: 'a', name: 'a', size: 1 }] });
    s = uploadReducer(s, { type: 'start', id: 'a' });
    s = uploadReducer(s, { type: 'progress', id: 'a', progress: 0.6 });
    s = uploadReducer(s, { type: 'progress', id: 'a', progress: 0.4 });
    expect(s[0]!.progress).toBe(0.6);
    s = uploadReducer(s, { type: 'progress', id: 'a', progress: 3 });
    expect(s[0]!.progress).toBe(1);
  });

  it('does not retry a file the server will never accept', () => {
    let s = uploadReducer<unknown>([], { type: 'add', items: [{ id: 'a', name: 'a', size: 1 }] });
    s = uploadReducer(s, { type: 'fail', id: 'a', error: 'nope', isRetryable: false });
    expect(uploadReducer(s, { type: 'retry', id: 'a' })[0]!.status).toBe('failed');
  });
});

describe('runUpload with the mock presigned transport', () => {
  it('goes presign → PUT with progress → processing → done', async () => {
    const h = harness();
    h.dispatch({ type: 'add', items: [{ id: 'p1', name: 'front.jpg', size: 10 }] });
    await runUpload(
      { id: 'p1', name: 'front.jpg', size: 10, type: 'image/jpeg' },
      blob,
      createMockTransport(),
      h.dispatch,
    );
    expect(h.get()[0]).toMatchObject({
      status: 'done',
      progress: 1,
      attempts: 1,
      result: { attachmentId: 'att_upl_1' },
    });
    expect(h.log).toEqual([
      'add',
      'start',
      'progress',
      'progress',
      'progress',
      'progress',
      'processing',
      'done',
    ]);
  });

  it('fails with Retry on a dropped connection, and the retry succeeds', async () => {
    const h = harness();
    const t = createMockTransport({ failFirstAttempt: (n) => n === 'back.jpg' });
    const item = { id: 'p2', name: 'back.jpg', size: 10, type: 'image/jpeg' };
    h.dispatch({ type: 'add', items: [item] });
    await runUpload(item, blob, t, h.dispatch);
    expect(h.get()[0]).toMatchObject({
      status: 'failed',
      isRetryable: true,
      error: 'Upload interrupted. Check the Wi-Fi and try again.',
    });
    expect(h.get()[0]!.progress).toBeGreaterThan(0);
    h.dispatch({ type: 'retry', id: 'p2' });
    expect(h.get()[0]).toMatchObject({ status: 'queued', progress: 0 });
    await runUpload(item, blob, t, h.dispatch);
    expect(h.get()[0]).toMatchObject({ status: 'done', attempts: 2 });
  });

  it('maps a server rejection to its copy, without Retry', async () => {
    const h = harness();
    const t = createMockTransport({ rejectAtCommit: () => 'UNSUPPORTED_FILE_TYPE' });
    const item = { id: 'p3', name: 'x.heic', size: 10, type: 'image/heic' };
    h.dispatch({ type: 'add', items: [item] });
    await runUpload(item, blob, t, h.dispatch);
    expect(h.get()[0]).toMatchObject({ status: 'failed', isRetryable: false });
    expect(h.get()[0]!.error).toContain('Take the photo again');
  });
});

describe('summary', () => {
  it('counts active, done and failed and knows when leaving would lose work', () => {
    const items: UploadItem[] = [
      { id: '1', name: '1', size: 1, status: 'done', progress: 1, attempts: 1 },
      { id: '2', name: '2', size: 1, status: 'uploading', progress: 0.3, attempts: 1 },
      { id: '3', name: '3', size: 1, status: 'failed', progress: 0.1, attempts: 1 },
    ];
    expect(uploadSummary(items)).toEqual({ total: 3, active: 1, done: 1, failed: 1 });
    expect(hasUnfinishedUploads(items)).toBe(true);
    expect(hasUnfinishedUploads([items[0]!, items[2]!])).toBe(false);
  });
});

describe('shrinkToBudget (photos stay under the 4 MB serverless request limit)', () => {
  /** Fake encoder: size grows with edge² and quality, like JPEG roughly does (a size-only stand-in for a Blob). */
  const encoder = (bytesAtFull: number, fullEdge = 2560) => {
    const calls: [number, number][] = [];
    const encode = async (edge: number, quality: number) => {
      calls.push([edge, quality]);
      return { size: Math.round(bytesAtFull * (edge / fullEdge) ** 2 * (quality / 0.85)) } as Blob;
    };
    return { encode, calls };
  };

  it('keeps full size and the best quality when that fits', async () => {
    const { encode, calls } = encoder(2_000_000);
    const out = await shrinkToBudget(encode);
    expect(out?.size).toBe(2_000_000);
    expect(calls).toEqual([[2560, 0.85]]);
  });

  it('lowers quality first, then the size, until it fits the budget', async () => {
    const { encode, calls } = encoder(9_000_000);
    const out = await shrinkToBudget(encode);
    expect(out!.size).toBeLessThanOrEqual(PHOTO_UPLOAD_BUDGET);
    expect(PHOTO_UPLOAD_BUDGET).toBeLessThan(4 * 1024 * 1024);
    expect(calls.slice(0, 3).map(([e]) => e)).toEqual([2560, 2560, 2560]);
    expect(calls.at(-1)![0]).toBeLessThan(2560);
  });

  it('returns the smallest attempt when nothing fits, and null when the browser cannot encode', async () => {
    const { encode } = encoder(500_000_000);
    const out = await shrinkToBudget(encode);
    expect(out!.size).toBeGreaterThan(PHOTO_UPLOAD_BUDGET);
    expect(await shrinkToBudget(async () => null)).toBeNull();
  });
});
