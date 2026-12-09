import {
  ApiError,
  ATTACHMENT_PATHS,
  Attachment,
  PHOTO_UPLOAD_PATH,
  STORAGE_PATHS,
  StagedUpload,
  UPLOAD_FILE_FIELD,
  type PhotoUploadFields,
  type StagedUploadFields,
} from '@repairos/contracts';
import type { ZodType, ZodTypeDef } from 'zod';
import { shopHeaderFor } from './api';
import { apiPath } from './sprint3-queries';
import { UPLOAD_ERROR_COPY, UploadError, type FileLike, type PresignedUpload, type UploadTransport } from './upload-queue';

/** Maps an upload response to the queue's error (retryable or final, story §3 errors). */
export function uploadErrorFor(status: number, bodyText: string): UploadError {
  let code = status === 0 ? 'NETWORK' : status >= 500 ? 'STORAGE_UNAVAILABLE' : 'UPLOAD_FAILED';
  let message = 'Upload failed';
  try {
    const parsed = ApiError.safeParse(JSON.parse(bodyText));
    if (parsed.success) {
      code = parsed.data.code;
      message = parsed.data.message;
    }
  } catch {
    // not JSON: keep the status-based code
  }
  if (status === 413) code = 'FILE_TOO_LARGE';
  const copy = UPLOAD_ERROR_COPY[code];
  return new UploadError(code, copy?.message ?? message, copy?.isRetryable ?? status >= 500);
}

/**
 * One multipart POST per file through the API (R3), with upload progress (XHR: fetch has none).
 * `fields` are the contract's text fields next to `file`.
 */
export function postMultipart<R>(
  url: string,
  file: Blob,
  fileName: string,
  fields: Record<string, string>,
  schema: ZodType<R, ZodTypeDef, unknown>,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<R> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append(UPLOAD_FILE_FIELD, file, fileName);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Accept', 'application/json');
    for (const [k, v] of Object.entries(shopHeaderFor(url))) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) return reject(uploadErrorFor(xhr.status, xhr.responseText));
      try {
        const parsed = schema.safeParse(JSON.parse(xhr.responseText));
        if (parsed.success) resolve(parsed.data);
        else reject(new UploadError('INVALID_RESPONSE', 'The server sent a response this app does not understand.', false));
      } catch {
        reject(new UploadError('INVALID_RESPONSE', 'The server sent a response this app does not understand.', false));
      }
    };
    xhr.onerror = () => reject(uploadErrorFor(0, ''));
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(form);
  });
}

/**
 * Adapts a multipart route to the queue's presign → put → commit transport: `presign` is local,
 * `put` posts the form (with progress) and keeps the parsed result, `commit` hands it back.
 */
export function multipartTransport<R>(
  url: string,
  fields: Record<string, string>,
  schema: ZodType<R, ZodTypeDef, unknown>,
): UploadTransport<R> {
  const results = new Map<string, R>();
  const names = new Map<string, string>();
  let n = 0;
  return {
    async presign(file: FileLike): Promise<PresignedUpload> {
      const uploadId = `local_${++n}`;
      names.set(uploadId, file.name || 'photo.jpg');
      return { uploadId, url, method: 'POST', headers: {} };
    },
    async put(target, body, onProgress, signal) {
      const r = await postMultipart(target.url, body, names.get(target.uploadId) ?? 'photo.jpg', fields, schema, onProgress, signal);
      results.set(target.uploadId, r);
    },
    async commit(target) {
      const r = results.get(target.uploadId);
      results.delete(target.uploadId);
      if (r === undefined) throw new UploadError('NETWORK', 'Upload failed', true);
      return r;
    },
  };
}

function photoFields(f: PhotoUploadFields = {}): Record<string, string> {
  const out: Record<string, string> = { visibility: f.visibility ?? 'INTERNAL' };
  if (f.caption) out.caption = f.caption;
  if (f.containsPersonalData !== undefined) out.containsPersonalData = String(f.containsPersonalData);
  return out;
}

/** Ticket Photos card: `POST /api/tickets/:id/attachments`. */
export function ticketPhotoTransport(ticketId: string): UploadTransport<Attachment> {
  return multipartTransport(apiPath(PHOTO_UPLOAD_PATH, { id: ticketId }), photoFields(), Attachment);
}

/** Check-in (before the ticket exists) and signatures inside other actions: staged uploads. */
export function stagedTransport(purpose: StagedUploadFields['purpose']): UploadTransport<StagedUpload> {
  return multipartTransport(STORAGE_PATHS.staged, { ...photoFields(), purpose }, StagedUpload);
}

/** A signature PNG from the pad → staged upload id (Collect, in-person decision, check-in). */
export function uploadStagedSignature(png: Blob, signal?: AbortSignal): Promise<StagedUpload> {
  return postMultipart(STORAGE_PATHS.staged, png, 'signature.png', { purpose: 'SIGNATURE', visibility: 'INTERNAL' }, StagedUpload, () => undefined, signal);
}

/** Intake signature after check-in: `POST /api/tickets/:id/signatures`. */
export function uploadIntakeSignature(
  ticketId: string,
  png: Blob,
  fields: { termsVersionId: string; signerName: string },
): Promise<Attachment> {
  return postMultipart(
    apiPath(ATTACHMENT_PATHS.signatures, { id: ticketId }),
    png,
    'signature.png',
    { context: 'INTAKE', ...fields },
    Attachment,
    () => undefined,
  );
}
