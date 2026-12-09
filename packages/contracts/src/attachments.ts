import { z } from 'zod';
import { IdParam, IsoDateTime, UserRef } from './common';

/**
 * Photos, signatures and the shop logo (Sprint 3 story §3, §4 PR4, §5, §7 SEC4; decisions B14–B17, B36).
 *
 * Upload flow (two steps, same for every purpose):
 * 1. `POST /api/uploads` → an `uploadId` and a short-lived `uploadUrl` (PUT). The bytes go to a private `tmp/` key
 *    (R2 presigned PUT in production; the API's own HMAC-signed route with the local adapter). Nothing is visible yet.
 * 2. Confirm with the purpose's endpoint (`POST /api/tickets/:id/attachments`, a signature field, `POST /api/shop/logo`):
 *    the API sniffs MAGIC BYTES (never the extension/Content-Type), decodes and re-encodes with the
 *    `@repairos/storage` image pipeline (integrations engineer; not in contracts): auto-rotate, strip ALL metadata (EXIF/GPS/XMP; ICC → sRGB), JPEG q82 ≤ 2560 px + 400 px thumbnail
 *    (signatures/logo PNG), then writes `shops/{shopId}/att/{attachmentId}/{full|thumb}.{jpg|png}` and deletes the
 *    tmp object. The original upload is never stored. Unconfirmed tmp objects are purged after 24 h.
 * Files are served only via 5-minute signed URLs issued after the tenant/permission check (`Content-Disposition:
 * inline`, `X-Content-Type-Options: nosniff`). SVG is never accepted. Keys and URLs never carry names, ticket numbers
 * or shopId-derived data beyond the random ids.
 */

export const AttachmentKind = z.enum(['PHOTO', 'SIGNATURE', 'LOGO']);
export type AttachmentKind = z.infer<typeof AttachmentKind>;

/** Photos are INTERNAL by default (B15); signatures are always INTERNAL. */
export const AttachmentVisibility = z.enum(['INTERNAL', 'CUSTOMER']);
export type AttachmentVisibility = z.infer<typeof AttachmentVisibility>;
export const ATTACHMENT_VISIBILITY_LABELS: Record<AttachmentVisibility, string> = { INTERNAL: 'Internal', CUSTOMER: 'Shown to customer' };

export const SignatureContext = z.enum(['INTAKE', 'PICKUP', 'QUOTE']);
export type SignatureContext = z.infer<typeof SignatureContext>;
export const SIGNATURE_CONTEXT_LABELS: Record<SignatureContext, string> = { INTAKE: 'Intake', PICKUP: 'Pickup', QUOTE: 'Quote approval' };

// ---------- Limits (B14, B16, PH4, SG1.6, PR4.1) ----------

export const MAX_PHOTOS_PER_TICKET = 20;
export const PHOTO_MAX_INPUT_BYTES = 15 * 1024 * 1024;
export const PHOTO_MAX_EDGE_PX = 2560;
export const PHOTO_THUMB_EDGE_PX = 400;
export const PHOTO_JPEG_QUALITY = 82;
/** Decompression-bomb guard: larger → 422 IMAGE_UNREADABLE. */
export const IMAGE_MAX_MEGAPIXELS = 50;
export const IMAGE_DECODE_TIMEOUT_MS = 10_000;
export const SIGNATURE_MAX_BYTES = 200 * 1024;
export const SIGNATURE_MAX_WIDTH_PX = 1200;
export const SIGNATURE_MAX_HEIGHT_PX = 400;
/** The pad must contain ink covering ≥ 2% of its area (rejects accidental taps). */
export const SIGNATURE_MIN_COVERAGE = 0.02;
export const LOGO_MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const LOGO_MAX_EDGE_PX = 1024;
/** Signed file URLs. */
export const SIGNED_URL_TTL_SECONDS = 300;
/** Upload (PUT) URLs. */
export const UPLOAD_URL_TTL_SECONDS = 900;
/** Unconfirmed uploads (tmp/ objects) are purged after this. Confirming later → 410 UPLOAD_EXPIRED. */
export const UPLOAD_TMP_TTL_HOURS = 24;
/** The uploader may delete their own photo within this window (B36). */
export const OWN_PHOTO_DELETE_WINDOW_MINUTES = 10;
/** `tickets.create` alone may attach photos to a ticket this long after creating it (check-in background uploads). */
export const CHECK_IN_UPLOAD_WINDOW_MINUTES = 30;
/** One `attachment_added` timeline event per uploader per ticket within this window ("Sam added 4 photos"). */
export const ATTACHMENT_BATCH_WINDOW_SECONDS = 60;
/** Per-user upload rate limit (SEC2.3). */
export const UPLOAD_RATE_LIMIT = { max: 60, windowSeconds: 600 } as const;
/** Per-shop storage soft cap: owner warning, never a block (B16). */
export const SHOP_STORAGE_SOFT_CAP_BYTES = 5 * 1024 ** 3;

/** What the browser declares; the server re-checks magic bytes. Never image/svg+xml. */
export const PHOTO_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'] as const;
export const LOGO_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const SIGNATURE_CONTENT_TYPES = ['image/png'] as const;

export const UploadPurpose = z.enum(['TICKET_PHOTO', 'SIGNATURE', 'LOGO']);
export type UploadPurpose = z.infer<typeof UploadPurpose>;

export const UPLOAD_LIMITS: Record<UploadPurpose, { maxBytes: number; contentTypes: readonly string[] }> = {
  TICKET_PHOTO: { maxBytes: PHOTO_MAX_INPUT_BYTES, contentTypes: PHOTO_CONTENT_TYPES },
  SIGNATURE: { maxBytes: SIGNATURE_MAX_BYTES, contentTypes: SIGNATURE_CONTENT_TYPES },
  LOGO: { maxBytes: LOGO_MAX_INPUT_BYTES, contentTypes: LOGO_CONTENT_TYPES },
};

/** Problem with a declared upload before any bytes are sent (null = fine). The server re-checks after upload. */
export function uploadDeclarationProblem(purpose: UploadPurpose, contentType: string, byteSize: number): 'UNSUPPORTED_FILE_TYPE' | 'FILE_TOO_LARGE' | null {
  const limits = UPLOAD_LIMITS[purpose];
  if (!limits.contentTypes.includes(contentType.toLowerCase())) return 'UNSUPPORTED_FILE_TYPE';
  if (byteSize > limits.maxBytes) return 'FILE_TOO_LARGE';
  return null;
}

/** SG1.6: the pad's ink must cover ≥ 2% of its area. */
export function signatureCoverageOk(inkPixels: number, width: number, height: number): boolean {
  return width > 0 && height > 0 && inkPixels / (width * height) >= SIGNATURE_MIN_COVERAGE;
}

// ---------- Step 1: upload URL ----------

/**
 * POST /api/uploads · permission by purpose: TICKET_PHOTO → `tickets.edit`, or `tickets.create` (check-in: no
 * `ticketId` yet, or a ticket the user created ≤ 30 min ago); SIGNATURE → `tickets.create`, `tickets.edit` or
 * `tickets.cancel`; LOGO → `settings.manage` → 201 `UploadTicket`. Rate limited 60/10 min per user.
 * `ticketId` (photos, optional) is checked now so a stale tab fails before any bytes are sent (404 / 409
 * ACTIVE_SHOP_CHANGED). The upload belongs to this user and shop; anyone else gets 404 for it.
 * Errors: 400 VALIDATION_FAILED, 403, 404, 409 ACTIVE_SHOP_CHANGED, 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE,
 * 429 RATE_LIMITED, 503 STORAGE_UNAVAILABLE.
 */
export const CreateUploadInput = z
  .object({
    purpose: UploadPurpose,
    ticketId: IdParam.optional(),
    /** Declared type (lower-case); never trusted beyond this pre-check. */
    contentType: z.string().trim().toLowerCase().max(100),
    byteSize: z.number().int().min(1),
  })
  .strict()
  .superRefine((v, ctx) => {
    const p = uploadDeclarationProblem(v.purpose, v.contentType, v.byteSize);
    if (p === 'UNSUPPORTED_FILE_TYPE') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['contentType'], message: 'Use a JPEG, PNG, WebP or HEIC image' });
    if (p === 'FILE_TOO_LARGE') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['byteSize'], message: 'This file is too large' });
    if (v.ticketId && v.purpose === 'LOGO') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['ticketId'], message: 'A logo belongs to the shop' });
  });
export type CreateUploadInput = z.infer<typeof CreateUploadInput>;

export const UploadTicket = z.object({
  uploadId: z.string(),
  /** PUT the raw bytes here with `headers`. Expires in 15 min. */
  uploadUrl: z.string().url(),
  method: z.literal('PUT'),
  /** e.g. `{ "Content-Type": "image/jpeg" }`; send exactly these. */
  headers: z.record(z.string()),
  maxBytes: z.number().int(),
  expiresAt: IsoDateTime,
});
export type UploadTicket = z.infer<typeof UploadTicket>;

/**
 * PUT /api/uploads/:uploadId/content?exp&sig · local storage adapter only (dev/CI): HMAC (`STORAGE_URL_SIGNING_KEY`)
 * + expiry checked, body ≤ the purpose's `maxBytes` (413), stored under `.storage/tmp/`. → 204.
 * In production the `uploadUrl` is an R2 presigned PUT and this route is not mounted.
 * GET /api/files/local/:key?exp&sig · local adapter only: serves a stored file for a signed URL; 403 when the
 * signature or expiry is wrong.
 */
export const STORAGE_PATHS = {
  uploads: '/api/uploads',
  localUploadContent: '/api/uploads/:uploadId/content',
  localFile: '/api/files/local/:key',
  storageUsage: '/api/shop/storage-usage',
} as const;

// ---------- Step 2 (photos): confirm, list, edit, delete ----------

/** A 5-minute signed URL. Re-fetch the list to get fresh URLs. */
export const SignedFileUrl = z.object({ url: z.string().url(), expiresAt: IsoDateTime });
export type SignedFileUrl = z.infer<typeof SignedFileUrl>;

export const Attachment = z.object({
  id: z.string(),
  ticketId: z.string().nullable(),
  kind: AttachmentKind,
  visibility: AttachmentVisibility,
  caption: z.string().nullable(),
  /** "Shows a person or personal data" (B17): deleted by customer erase. */
  containsPersonalData: z.boolean(),
  contentType: z.enum(['image/jpeg', 'image/png']),
  width: z.number().int(),
  height: z.number().int(),
  byteSize: z.number().int(),
  thumb: SignedFileUrl.nullable(),
  full: SignedFileUrl,
  /** Signatures only. */
  signature: z
    .object({ context: SignatureContext, signerName: z.string().nullable(), termsVersion: z.object({ id: z.string(), number: z.number().int() }).nullable() })
    .nullable(),
  uploadedBy: UserRef.nullable(),
  createdAt: IsoDateTime,
  /** For the viewer (`canDeleteAttachment`). */
  canDelete: z.boolean(),
  /** Deleting needs a reason (O/M after the 10-minute window). */
  deleteNeedsReason: z.boolean(),
});
export type Attachment = z.infer<typeof Attachment>;

const Caption = z.string().trim().max(120, 'Use 120 characters or fewer');

/**
 * POST /api/tickets/:id/attachments · permission `tickets.edit` (or `tickets.create` within 30 min of creating the
 * ticket) → 201 `Attachment`. Confirms an upload of purpose TICKET_PHOTO (same user, same shop; `ticketId` must match
 * if it was given at step 1). Allowed on CLOSED tickets (PH2.2). Count limit (20, excluding deleted) enforced under
 * the ticket row lock. Timeline `attachment_added` (batched per uploader within 60 s).
 * Errors: 400, 403, 404 (ticket or upload), 409 ATTACHMENT_LIMIT_REACHED, 409 ACTIVE_SHOP_CHANGED, 410 UPLOAD_EXPIRED,
 * 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE (incl. HEIC the server can't decode: "Take the photo again with the
 * camera button"), 422 IMAGE_UNREADABLE (> 50 MP, decode > 10 s, corrupt/polyglot), 503 STORAGE_UNAVAILABLE.
 */
export const ConfirmPhotoInput = z
  .object({
    uploadId: IdParam,
    visibility: AttachmentVisibility.default('INTERNAL'),
    caption: Caption.nullish().transform((v) => v || null),
    containsPersonalData: z.boolean().default(false),
  })
  .strict();
export type ConfirmPhotoInput = z.input<typeof ConfirmPhotoInput>;

/**
 * GET /api/tickets/:id/attachments?kind=&visibility= · permission `tickets.view` → 200 `AttachmentListResponse`
 * (non-deleted, newest first, fresh signed URLs). Erased tombstones appear only on the timeline.
 */
export const AttachmentListQuery = z.object({ kind: AttachmentKind.exclude(['LOGO']).optional(), visibility: AttachmentVisibility.optional() });
export type AttachmentListQuery = z.infer<typeof AttachmentListQuery>;

export const AttachmentListResponse = z.object({
  items: z.array(Attachment),
  photoCount: z.number().int().min(0),
  photoLimit: z.literal(MAX_PHOTOS_PER_TICKET),
});
export type AttachmentListResponse = z.infer<typeof AttachmentListResponse>;

/**
 * PATCH /api/tickets/:id/attachments/:aid · permission `tickets.edit` → 200 `Attachment`. Photos only (a signature
 * → 400 VALIDATION_FAILED: signatures stay INTERNAL and unedited). Visibility changes write
 * `attachment_visibility_changed`; caption/flag edits are not on the timeline. Errors: 400, 403, 404.
 */
export const UpdateAttachmentInput = z
  .object({
    visibility: AttachmentVisibility.optional(),
    caption: Caption.nullable().optional(),
    containsPersonalData: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Change at least one field');
export type UpdateAttachmentInput = z.infer<typeof UpdateAttachmentInput>;

export const AttachmentDeleteReason = z.enum(['MISTAKE', 'WRONG_TICKET', 'PERSONAL_DATA', 'CUSTOMER_REQUEST', 'OTHER']);
export type AttachmentDeleteReason = z.infer<typeof AttachmentDeleteReason>;
export const ATTACHMENT_DELETE_REASON_LABELS: Record<AttachmentDeleteReason, string> = {
  MISTAKE: 'Taken by mistake',
  WRONG_TICKET: 'Wrong ticket',
  PERSONAL_DATA: 'Shows personal data',
  CUSTOMER_REQUEST: 'Customer request',
  OTHER: 'Other',
};

/**
 * DELETE /api/tickets/:id/attachments/:aid · body `DeleteAttachmentInput` · permission `tickets.edit` for the
 * uploader's own photo within 10 min (reason optional, defaults MISTAKE), else `customers.export_delete` with a
 * reason (`canDeleteAttachment`) → 204. Tombstones the row (`deletedAt`, `deletedByUserId`, `deleteReason`), deletes
 * both stored files AFTER COMMIT (worker job `attachment-file-delete`), timeline `attachment_deleted`, audit
 * `attachment.deleted`. Errors: 400 (reason missing), 403, 404, 409 ATTACHMENT_DELETE_WINDOW_PASSED (uploader without
 * O/M rights after 10 min), 409 ATTACHMENT_NOT_DELETABLE (signatures).
 */
export const DeleteAttachmentInput = z
  .object({
    reason: AttachmentDeleteReason.optional(),
    note: z.string().trim().max(100).nullish().transform((v) => v || null),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.reason === 'OTHER' && !v.note) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'Say why' });
  });
export type DeleteAttachmentInput = z.input<typeof DeleteAttachmentInput>;

export type AttachmentDeleteDecision =
  | { ok: true; needsReason: boolean }
  | { ok: false; code: 'ATTACHMENT_NOT_DELETABLE' | 'ATTACHMENT_DELETE_WINDOW_PASSED' | 'FORBIDDEN' };

/** B36 / PH3: who may delete a photo now. O/M (`customers.export_delete`) any time with a reason. */
export function canDeleteAttachment(
  att: { kind: AttachmentKind; uploadedByUserId: string | null; createdAt: string | Date },
  viewer: { userId: string; canEdit: boolean; canDeleteAny: boolean },
  now: Date,
): AttachmentDeleteDecision {
  if (att.kind !== 'PHOTO') return { ok: false, code: 'ATTACHMENT_NOT_DELETABLE' };
  const created = typeof att.createdAt === 'string' ? Date.parse(att.createdAt) : att.createdAt.getTime();
  const own = viewer.canEdit && att.uploadedByUserId === viewer.userId;
  const inWindow = now.getTime() - created <= OWN_PHOTO_DELETE_WINDOW_MINUTES * 60_000;
  if (own && inWindow) return { ok: true, needsReason: false };
  if (viewer.canDeleteAny) return { ok: true, needsReason: true };
  return { ok: false, code: own ? 'ATTACHMENT_DELETE_WINDOW_PASSED' : 'FORBIDDEN' };
}

// ---------- Signatures (§5) ----------

/**
 * A signature captured on the pad (PNG uploaded with purpose SIGNATURE). `termsVersionId` = the version DISPLAYED to
 * the customer (any existing version of this shop is accepted, §5 edge cases). `signerName` defaults to the customer's
 * display name in the UI (≤ 80).
 */
export const SignatureCaptureInput = z
  .object({ uploadId: IdParam, termsVersionId: IdParam, signerName: z.string().trim().min(1, 'Enter the name').max(80) })
  .strict();
export type SignatureCaptureInput = z.infer<typeof SignatureCaptureInput>;

/**
 * POST /api/tickets/:id/signatures · permission `tickets.edit` (INTAKE after check-in, SG1.5) · body
 * `CaptureSignatureInput` → 201 `Attachment` (kind SIGNATURE, INTERNAL). One INTAKE signature per ticket (409
 * SIGNATURE_EXISTS). PICKUP signatures are captured in the Collect dialog (`ChangeTicketStatusInput.pickupSignature`
 * with `tickets.cancel`); QUOTE signatures with `RecordQuoteDecisionInput.signature`. Timeline `signature_captured`.
 * Signatures are never deletable except by customer erase.
 * Errors: 400 VALIDATION_FAILED (blank/oversized PNG > 200 KB or > 1200×400), 403, 404 (ticket, upload, terms
 * version), 409 SIGNATURE_EXISTS, 410 UPLOAD_EXPIRED, 415 UNSUPPORTED_FILE_TYPE.
 */
export const CaptureSignatureInput = SignatureCaptureInput.extend({ context: z.literal('INTAKE') }).strict();
export type CaptureSignatureInput = z.infer<typeof CaptureSignatureInput>;

/** True when Collect/check-in must be blocked for want of a signature (400 SIGNATURE_REQUIRED). */
export function signatureMissing(mode: 'OFF' | 'OPTIONAL' | 'REQUIRED', provided: boolean): boolean {
  return mode === 'REQUIRED' && !provided;
}

// ---------- Storage usage (B16) ----------

/**
 * GET /api/shop/storage-usage · permission `settings.view` → 200 `StorageUsage`. Owner banner at the soft cap (no
 * block). Counts non-deleted attachments (photos, signatures, logo).
 */
export const StorageUsage = z.object({
  bytesUsed: z.number().int().min(0),
  softCapBytes: z.number().int(),
  overSoftCap: z.boolean(),
  photoCount: z.number().int().min(0),
});
export type StorageUsage = z.infer<typeof StorageUsage>;

export const ATTACHMENT_PATHS = {
  list: '/api/tickets/:id/attachments',
  detail: '/api/tickets/:id/attachments/:aid',
  signatures: '/api/tickets/:id/signatures',
} as const;
