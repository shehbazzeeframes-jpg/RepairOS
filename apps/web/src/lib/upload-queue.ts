/**
 * Photo upload queue (PH1, B14; spec sprint3 §5). Pure state + an upload runner over a transport, so
 * the dropzone, the check-in Photos strip and the ticket Photos card share one behaviour:
 * validate → (downsize) → presign → PUT with progress → commit → thumbnail; failures keep the file and
 * offer Retry; nothing here ever blocks creating a ticket.
 *
 * The transport is an interface: the real one posts multipart to the API (R3, lib/photo-transport); the
 * tests use `createMockTransport`.
 */

import {
  PHOTO_ACCEPT as CONTRACT_PHOTO_ACCEPT,
  PHOTO_MAX_EDGE_PX,
  PHOTO_MAX_INPUT_BYTES,
  PHOTO_UPLOAD_TARGET_BYTES,
  MAX_PHOTOS_PER_TICKET,
} from '@repairos/contracts';

/** JPEG, PNG, WebP (contracts). HEIC is refused by the API (decision log), so iOS converts on pick. */
export const PHOTO_ACCEPT = CONTRACT_PHOTO_ACCEPT;
const ACCEPTED_TYPES = new Set(PHOTO_ACCEPT.split(','));
const ACCEPTED_EXT = /\.(jpe?g|png|webp)$/i;
const HEIC = /\.(heic|heif)$/i;
export const PHOTO_MAX_BYTES = PHOTO_MAX_INPUT_BYTES;
export const PHOTOS_PER_TICKET = MAX_PHOTOS_PER_TICKET;
/** The browser downsizes to this long edge before upload (the server re-encodes anyway, PH4). */
export const PHOTO_MAX_EDGE = PHOTO_MAX_EDGE_PX;
export const UPLOAD_MAX_ATTEMPTS_AUTO = 1;

export type UploadStatus = 'queued' | 'uploading' | 'processing' | 'done' | 'failed';

export interface UploadItem<R = unknown> {
  id: string;
  name: string;
  size: number;
  status: UploadStatus;
  /** 0..1 of the PUT. */
  progress: number;
  attempts: number;
  error?: string;
  /** May the person retry (false for a file the server will never accept). */
  isRetryable?: boolean;
  /** Object URL of the local file, for the thumbnail while uploading. */
  previewUrl?: string;
  result?: R;
}

export type UploadAction<R = unknown> =
  | { type: 'add'; items: Pick<UploadItem<R>, 'id' | 'name' | 'size' | 'previewUrl'>[] }
  | { type: 'start'; id: string }
  | { type: 'progress'; id: string; progress: number }
  | { type: 'processing'; id: string }
  | { type: 'done'; id: string; result: R }
  | { type: 'fail'; id: string; error: string; isRetryable: boolean }
  | { type: 'retry'; id: string }
  | { type: 'remove'; id: string };

export function uploadReducer<R>(state: UploadItem<R>[], action: UploadAction<R>): UploadItem<R>[] {
  const patch = (id: string, f: (i: UploadItem<R>) => UploadItem<R>) =>
    state.map((i) => (i.id === id ? f(i) : i));
  switch (action.type) {
    case 'add':
      return [
        ...state,
        ...action.items.map((i) => ({ ...i, status: 'queued' as const, progress: 0, attempts: 0 })),
      ];
    case 'start':
      return patch(action.id, (i) => ({
        ...i,
        status: 'uploading',
        progress: 0,
        attempts: i.attempts + 1,
        error: undefined,
        isRetryable: undefined,
      }));
    case 'progress':
      return patch(action.id, (i) =>
        i.status === 'uploading'
          ? { ...i, progress: Math.max(i.progress, Math.min(1, Math.max(0, action.progress))) }
          : i,
      );
    case 'processing':
      return patch(action.id, (i) => ({ ...i, status: 'processing', progress: 1 }));
    case 'done':
      return patch(action.id, (i) => ({
        ...i,
        status: 'done',
        progress: 1,
        result: action.result,
      }));
    case 'fail':
      return patch(action.id, (i) => ({
        ...i,
        status: 'failed',
        error: action.error,
        isRetryable: action.isRetryable,
      }));
    case 'retry':
      return patch(action.id, (i) =>
        i.status === 'failed' && i.isRetryable !== false
          ? { ...i, status: 'queued', progress: 0, error: undefined }
          : i,
      );
    case 'remove':
      return state.filter((i) => i.id !== action.id);
  }
}

/** Counts for the summary line ("Uploading 2 of 5 · 1 failed"). */
export function uploadSummary(items: readonly UploadItem[]) {
  const by = (s: UploadStatus) => items.filter((i) => i.status === s).length;
  const active = by('queued') + by('uploading') + by('processing');
  return { total: items.length, active, done: by('done'), failed: by('failed') };
}

/** Leaving the page would lose these (PH1.3: "a warning asks to stay"). */
export function hasUnfinishedUploads(items: readonly UploadItem[]): boolean {
  return items.some((i) => i.status !== 'done' && i.status !== 'failed');
}

export interface FileLike {
  name: string;
  size: number;
  type: string;
}

export interface RejectedFile {
  name: string;
  reason: string;
}

/**
 * Client-side checks (the API checks again, PH4): type, size, and the 20-per-ticket limit counting
 * photos already on the ticket and uploads still in the queue.
 */
export function validatePhotoFiles<F extends FileLike>(
  files: readonly F[],
  opts: { alreadyOnTicket: number; limit?: number; maxBytes?: number },
): { accepted: F[]; rejected: RejectedFile[] } {
  const limit = opts.limit ?? PHOTOS_PER_TICKET;
  const maxBytes = opts.maxBytes ?? PHOTO_MAX_BYTES;
  let room = Math.max(0, limit - opts.alreadyOnTicket);
  const accepted: F[] = [];
  const rejected: RejectedFile[] = [];
  for (const f of files) {
    // iOS sometimes sends HEIC with an empty type: fall back to the extension.
    const type = f.type.toLowerCase();
    const typeOk = ACCEPTED_TYPES.has(type) || (!type && ACCEPTED_EXT.test(f.name));
    if (type === 'image/heic' || type === 'image/heif' || (!type && HEIC.test(f.name)))
      rejected.push({ name: f.name, reason: 'HEIC can’t be used: take it with the camera button' });
    else if (!typeOk) rejected.push({ name: f.name, reason: 'Only photos (JPEG, PNG or WebP)' });
    else if (f.size > maxBytes) rejected.push({ name: f.name, reason: 'Larger than 15 MB' });
    else if (room === 0) rejected.push({ name: f.name, reason: `${limit} photos per ticket` });
    else {
      accepted.push(f);
      room -= 1;
    }
  }
  return { accepted, rejected };
}

/** Scale (w, h) to fit `max` on the long edge, never upscaling. */
export function fitWithin(width: number, height: number, max = PHOTO_MAX_EDGE) {
  const long = Math.max(width, height);
  if (long <= max) return { width, height, scaled: false };
  const k = max / long;
  return { width: Math.round(width * k), height: Math.round(height * k), scaled: true };
}

/** Largest photo the browser sends (below the 4 MB request limit of serverless hosts). */
export const PHOTO_UPLOAD_BUDGET = PHOTO_UPLOAD_TARGET_BYTES;

/** JPEG qualities tried, best first, at each size. */
const SHRINK_QUALITIES = [0.85, 0.75, 0.65] as const;
/** Never shrink the long edge below this while trying to fit the budget. */
const SHRINK_MIN_EDGE = 1024;

/**
 * Re-encodes until the photo fits `budget` bytes: each quality at the full size first, then the long edge shrinks by
 * 20 % at a time (not below 1024 px). `encode(maxEdge, quality)` draws the decoded photo to fit `maxEdge` and returns
 * a JPEG (null if the browser could not encode). Returns the first result that fits, else the smallest one (the
 * server then answers 413 with a readable message).
 */
export async function shrinkToBudget(
  encode: (maxEdge: number, quality: number) => Promise<Blob | null>,
  opts: { maxEdge?: number; budget?: number } = {},
): Promise<Blob | null> {
  const budget = opts.budget ?? PHOTO_UPLOAD_BUDGET;
  let edge = opts.maxEdge ?? PHOTO_MAX_EDGE;
  let smallest: Blob | null = null;
  for (;;) {
    for (const quality of SHRINK_QUALITIES) {
      const out = await encode(edge, quality);
      if (!out) continue;
      if (out.size <= budget) return out;
      if (!smallest || out.size < smallest.size) smallest = out;
    }
    if (edge <= SHRINK_MIN_EDGE) return smallest;
    edge = Math.max(SHRINK_MIN_EDGE, Math.round(edge * 0.8));
  }
}

// ---------- Transport ----------

/**
 * Where the bytes go. R3 (decision log): MVP uploads are multipart POSTs THROUGH THE API, so
 * `presign` is local (no request) and `put` posts the form; a presigned PUT can drop in later.
 */
export interface PresignedUpload {
  uploadId: string;
  url: string;
  method: 'PUT' | 'POST';
  headers: Record<string, string>;
}

export class UploadError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly isRetryable: boolean,
  ) {
    super(message);
  }
}

export interface UploadTransport<R> {
  presign(file: FileLike, signal?: AbortSignal): Promise<PresignedUpload>;
  put(
    target: PresignedUpload,
    body: Blob,
    onProgress: (fraction: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  /** The API decodes, strips metadata, re-encodes, thumbnails and records the attachment (PH4). */
  commit(target: PresignedUpload, signal?: AbortSignal): Promise<R>;
}

/** Plain-language copy for the API's upload error codes (story §3 Errors). */
export const UPLOAD_ERROR_COPY: Record<string, { message: string; isRetryable: boolean }> = {
  UNSUPPORTED_FILE_TYPE: {
    message: 'This file isn’t a photo we can use. Take the photo again with the camera button.',
    isRetryable: false,
  },
  HEIC_UNSUPPORTED: {
    message: 'This photo format (HEIC) can’t be used. Take the photo again with the camera button.',
    isRetryable: false,
  },
  FILE_TOO_LARGE: { message: 'Larger than 15 MB.', isRetryable: false },
  IMAGE_UNREADABLE: { message: 'This photo can’t be read. Take it again.', isRetryable: false },
  ATTACHMENT_LIMIT_REACHED: { message: '20 photos per ticket.', isRetryable: false },
  STORAGE_UNAVAILABLE: { message: 'Photo storage isn’t responding. Try again.', isRetryable: true },
  RATE_LIMITED: { message: 'Too many uploads. Wait a minute and try again.', isRetryable: true },
  UPLOAD_EXPIRED: { message: 'This upload expired (24 hours). Add it again.', isRetryable: false },
  ACTIVE_SHOP_CHANGED: { message: 'You switched shop in another tab.', isRetryable: false },
  NETWORK: { message: 'Upload interrupted. Check the Wi-Fi and try again.', isRetryable: true },
};

export function describeUploadError(err: unknown): { message: string; isRetryable: boolean } {
  if (err instanceof UploadError) {
    return UPLOAD_ERROR_COPY[err.code] ?? { message: err.message, isRetryable: err.isRetryable };
  }
  return UPLOAD_ERROR_COPY.NETWORK!;
}

/** Runs one queued item to the end, dispatching every state change. Never throws. */
export async function runUpload<R>(
  item: Pick<UploadItem<R>, 'id' | 'name' | 'size'> & { type: string },
  body: Blob,
  transport: UploadTransport<R>,
  dispatch: (a: UploadAction<R>) => void,
  signal?: AbortSignal,
): Promise<void> {
  dispatch({ type: 'start', id: item.id });
  try {
    const target = await transport.presign(item, signal);
    await transport.put(
      target,
      body,
      (p) => dispatch({ type: 'progress', id: item.id, progress: p }),
      signal,
    );
    dispatch({ type: 'processing', id: item.id });
    const result = await transport.commit(target, signal);
    dispatch({ type: 'done', id: item.id, result });
  } catch (err) {
    if (signal?.aborted) return;
    const { message, isRetryable } = describeUploadError(err);
    dispatch({ type: 'fail', id: item.id, error: message, isRetryable });
  }
}

/** Browser PUT with upload progress (fetch has no upload progress). */
export function xhrPut(
  target: PresignedUpload,
  body: Blob,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(target.method, target.url);
    for (const [k, v] of Object.entries(target.headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(
            new UploadError(
              xhr.status === 503 ? 'STORAGE_UNAVAILABLE' : 'NETWORK',
              'Upload failed',
              true,
            ),
          );
    xhr.onerror = () => reject(new UploadError('NETWORK', 'Upload failed', true));
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(body);
  });
}

// ---------- Mock transport (tests) ----------

export interface MockTransportOptions {
  /** Progress steps per PUT. */
  steps?: number;
  /** Wait between steps (0 in tests). */
  stepMs?: number;
  /** Fail the PUT of matching files on their first attempt (retry then succeeds). */
  failFirstAttempt?: (name: string) => boolean;
  /** Reject at commit with this code for matching files. */
  rejectAtCommit?: (name: string) => string | null;
  wait?: (ms: number) => Promise<void>;
}

export interface MockAttachment {
  attachmentId: string;
  name: string;
}

export function createMockTransport(
  opts: MockTransportOptions = {},
): UploadTransport<MockAttachment> {
  const steps = opts.steps ?? 4;
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = new Map<string, number>();
  let n = 0;
  const names = new Map<string, string>();
  return {
    async presign(file) {
      const uploadId = `upl_${++n}`;
      names.set(uploadId, file.name);
      return {
        uploadId,
        url: `https://storage.invalid/tmp/${uploadId}`,
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
      };
    },
    async put(target, _body, onProgress, signal) {
      const name = names.get(target.uploadId) ?? '';
      const tries = (attempts.get(name) ?? 0) + 1;
      attempts.set(name, tries);
      for (let s = 1; s <= steps; s++) {
        if (signal?.aborted) throw new UploadError('NETWORK', 'Aborted', true);
        await wait(opts.stepMs ?? 0);
        if (tries === 1 && opts.failFirstAttempt?.(name) && s === Math.ceil(steps / 2)) {
          throw new UploadError('NETWORK', 'Connection reset', true);
        }
        onProgress(s / steps);
      }
    },
    async commit(target) {
      const name = names.get(target.uploadId) ?? '';
      const code = opts.rejectAtCommit?.(name);
      if (code) throw new UploadError(code, code, UPLOAD_ERROR_COPY[code]?.isRetryable ?? false);
      return { attachmentId: `att_${target.uploadId}`, name };
    },
  };
}
