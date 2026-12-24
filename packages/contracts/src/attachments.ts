import { z } from 'zod';
import { IdParam, IsoDateTime, UserRef } from './common';

/**
 * Photos, signatures and the shop logo (Sprint 3 story §3, §4 PR4, §5, §7 SEC4; decisions B14–B17, B36; design
 * review R3).
 *
 * Upload transport (R3, MVP): plain `multipart/form-data` THROUGH THE API, one file per request, ≤
 * `STORAGE_MAX_UPLOAD_BYTES` (also enforced at the proxy). No presigned PUT/confirm step. The API runs `processImage`
 * from `@repairos/storage` (integrations engineer): magic-byte sniffing (never the extension/Content-Type; HEIC is
 * detected and rejected with 415 HEIC_UNSUPPORTED), decode + re-encode (auto-rotate, ALL metadata stripped, JPEG q82
 * ≤ 2560 px + 400 px thumbnail; signatures/logo PNG), then stores the result under
 * `shops/<shopId>/tickets/<ticketId>/<uuid>.<ext>` (+ `.thumb.<ext>`). The original upload is never stored.
 * - Ticket exists → `POST /api/tickets/:id/attachments` (photo) / `POST /api/tickets/:id/signatures` (signature).
 * - Before the ticket exists (check-in) and for signatures captured inside another action (Collect, in-person quote
 *   decision) → `POST /api/attachments/staged`: processed and stored under a shop-scoped staging key, owned by the
 *   uploader, expires after 24 h; claimed by id in the action's transaction (`CreateTicketInput.stagedAttachmentIds`,
 *   `SignatureCaptureInput.stagedId`). Unclaimed staged files are purged by `storage-tmp-purge`.
 * Downloads: only 5-minute signed URLs issued after the tenant/permission check (`Content-Disposition: inline`,
 * `X-Content-Type-Options: nosniff`). SVG is never accepted. Keys and URLs never carry names or ticket numbers.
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
/** Alias used by the web (screen spec §16). */
export const PHOTOS_PER_TICKET = MAX_PHOTOS_PER_TICKET;
/**
 * Max bytes of one multipart upload (R3): the DEFAULT of the `STORAGE_MAX_UPLOAD_BYTES` env var (= `@repairos/storage`
 * `DEFAULT_MAX_UPLOAD_BYTES`). The API enforces the configured value; the web uses this for its pre-check.
 */
export const STORAGE_MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const PHOTO_MAX_INPUT_BYTES = STORAGE_MAX_UPLOAD_BYTES;
export const PHOTO_MAX_EDGE_PX = 2560;
/**
 * The browser re-encodes every photo until it is at most this size, so one multipart upload stays under 4 MB: serverless
 * hosts cap request bodies (Vercel Functions: 4.5 MB), and deployments there set STORAGE_MAX_UPLOAD_BYTES=4194304.
 * The server still checks and re-encodes the real bytes (PH4).
 */
export const PHOTO_UPLOAD_TARGET_BYTES = 3_900_000;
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
/** How the web exports the pad (screen spec §16): PNG, flattened on white, within these bounds. */
export const SIGNATURE_EXPORT = {
  type: 'image/png',
  maxWidth: SIGNATURE_MAX_WIDTH_PX,
  maxHeight: SIGNATURE_MAX_HEIGHT_PX,
  maxBytes: SIGNATURE_MAX_BYTES,
  background: '#ffffff',
} as const;
export const LOGO_MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const LOGO_MAX_EDGE_PX = 1024;
/** Signed download URLs. */
export const SIGNED_URL_TTL_SECONDS = 300;
/** Staged uploads not claimed within this are purged; claiming later → 410 UPLOAD_EXPIRED. */
export const STAGED_UPLOAD_TTL_HOURS = 24;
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

/** Accepted upload types (sniffed server-side). HEIC/HEIF → 415 HEIC_UNSUPPORTED; SVG never. */
export const PHOTO_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
/** `accept` attribute for the web file inputs (screen spec §16). */
export const PHOTO_ACCEPT = PHOTO_CONTENT_TYPES.join(',');
export const LOGO_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const SIGNATURE_CONTENT_TYPES = ['image/png'] as const;

/** What a staged upload will become. LOGO is uploaded directly (`POST /api/shop/logo`). */
export const UploadPurpose = z.enum(['TICKET_PHOTO', 'SIGNATURE', 'LOGO']);
export type UploadPurpose = z.infer<typeof UploadPurpose>;

export const UPLOAD_LIMITS: Record<UploadPurpose, { maxBytes: number; contentTypes: readonly string[] }> = {
  TICKET_PHOTO: { maxBytes: STORAGE_MAX_UPLOAD_BYTES, contentTypes: PHOTO_CONTENT_TYPES },
  SIGNATURE: { maxBytes: SIGNATURE_MAX_BYTES, contentTypes: SIGNATURE_CONTENT_TYPES },
  LOGO: { maxBytes: LOGO_MAX_INPUT_BYTES, contentTypes: LOGO_CONTENT_TYPES },
};

/**
 * Client-side pre-check of a chosen file (null = fine). The server re-checks the real bytes; HEIC is reported
 * separately so the web can say "Take the photo again with the camera button".
 */
export function uploadDeclarationProblem(
  purpose: UploadPurpose,
  contentType: string,
  byteSize: number,
): 'UNSUPPORTED_FILE_TYPE' | 'HEIC_UNSUPPORTED' | 'FILE_TOO_LARGE' | null {
  const limits = UPLOAD_LIMITS[purpose];
  const type = contentType.toLowerCase();
  if (type === 'image/heic' || type === 'image/heif') return 'HEIC_UNSUPPORTED';
  if (!limits.contentTypes.includes(type)) return 'UNSUPPORTED_FILE_TYPE';
  if (byteSize > limits.maxBytes) return 'FILE_TOO_LARGE';
  return null;
}

/** SG1.6: the pad's ink must cover ≥ 2% of its area. */
export function signatureCoverageOk(inkPixels: number, width: number, height: number): boolean {
  return width > 0 && height > 0 && inkPixels / (width * height) >= SIGNATURE_MIN_COVERAGE;
}

/** Multipart text fields arrive as strings: "true"/"false"/"1"/"0" → boolean. */
const FormBoolean = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');

const Caption = z.string().trim().max(120, 'Use 120 characters or fewer');

/** Multipart field name of the file part in every upload route. */
export const UPLOAD_FILE_FIELD = 'file';

/** Photo metadata sent as multipart text fields next to `file`. */
export const PhotoUploadFields = z
  .object({
    visibility: AttachmentVisibility.default('INTERNAL'),
    caption: Caption.nullish().transform((v) => v || null),
    containsPersonalData: FormBoolean.default(false),
  })
  .strict();
export type PhotoUploadFields = z.input<typeof PhotoUploadFields>;

// ---------- Staged uploads (check-in, signatures inside other actions) ----------

/**
 * POST /api/attachments/staged · `multipart/form-data` (`file` + `StagedUploadFields`) · permission by purpose:
 * TICKET_PHOTO → `tickets.create` or `tickets.edit`; SIGNATURE → `tickets.create`, `tickets.edit` or `tickets.cancel`
 * → 201 `StagedUpload`. Processed now (so errors show on the file row before Create), stored shop-scoped, owned by
 * the uploader (anyone else: 404), expires after 24 h. Rate limited 60/10 min per user.
 * DELETE /api/attachments/staged/:stagedId · same permissions, owner only → 204 (removed from the check-in strip).
 * Errors: 400 VALIDATION_FAILED (blank signature: coverage < 2%, > 1200×400), 403, 409 ACTIVE_SHOP_CHANGED,
 * 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE / HEIC_UNSUPPORTED, 422 IMAGE_UNREADABLE, 429 RATE_LIMITED,
 * 503 STORAGE_UNAVAILABLE.
 */
export const StagedUploadFields = PhotoUploadFields.extend({ purpose: z.enum(['TICKET_PHOTO', 'SIGNATURE']) }).strict();
export type StagedUploadFields = z.input<typeof StagedUploadFields>;

export const StagedUpload = z.object({
  stagedId: z.string(),
  purpose: z.enum(['TICKET_PHOTO', 'SIGNATURE']),
  width: z.number().int(),
  height: z.number().int(),
  byteSize: z.number().int(),
  /** Processed thumbnail for the strip (5-minute signed URL). */
  thumb: z.object({ url: z.string().url(), expiresAt: IsoDateTime }),
  expiresAt: IsoDateTime,
});
export type StagedUpload = z.infer<typeof StagedUpload>;

/**
 * GET /api/files/local/:key?exp&sig · local storage adapter only (dev/CI): serves a stored file for a signed URL
 * (HMAC with `STORAGE_URL_SIGNING_KEY` + expiry; else 403). Not mounted in production (R2 signed URLs).
 */
export const STORAGE_PATHS = {
  staged: '/api/attachments/staged',
  stagedItem: '/api/attachments/staged/:stagedId',
  localFile: '/api/files/local/:key',
  storageUsage: '/api/shop/storage-usage',
} as const;

// ---------- Ticket photos: upload, list, edit, delete ----------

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

/**
 * POST /api/tickets/:id/attachments · `multipart/form-data`: `file` (one image, ≤ `STORAGE_MAX_UPLOAD_BYTES`,
 * JPEG/PNG/WebP) + `PhotoUploadFields` · permission `tickets.edit` (or `tickets.create` within 30 min of creating the
 * ticket) → 201 `Attachment`. The API runs `processImage` (`@repairos/storage`) and stores the result. Allowed on
 * CLOSED tickets (PH2.2). Count limit (20, excluding deleted) enforced under the ticket row lock. Timeline
 * `attachment_added` (batched per uploader within 60 s). The ticket is checked before the body is read, so a stale tab
 * fails before any bytes are stored.
 * Errors: 400, 403, 404, 409 ATTACHMENT_LIMIT_REACHED, 409 ACTIVE_SHOP_CHANGED, 413 FILE_TOO_LARGE,
 * 415 UNSUPPORTED_FILE_TYPE, 415 HEIC_UNSUPPORTED ("Take the photo again with the camera button"), 422
 * IMAGE_UNREADABLE (> 50 MP, decode > 10 s, corrupt/polyglot), 429 RATE_LIMITED, 503 STORAGE_UNAVAILABLE.
 */
export const PHOTO_UPLOAD_PATH = '/api/tickets/:id/attachments';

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
 * A signature captured on the pad and uploaded as a staged upload (purpose SIGNATURE), claimed by an action
 * (check-in, Collect, in-person quote decision). `termsVersionId` = the version DISPLAYED to the customer (any
 * existing version of this shop is accepted, §5 edge cases). `signerName` defaults to the customer's display name.
 * Claim errors: 404 (staged id of another user/shop, terms version), 410 UPLOAD_EXPIRED.
 */
export const SignatureCaptureInput = z
  .object({ stagedId: IdParam, termsVersionId: IdParam, signerName: z.string().trim().min(1, 'Enter the name').max(80) })
  .strict();
export type SignatureCaptureInput = z.infer<typeof SignatureCaptureInput>;

/**
 * POST /api/tickets/:id/signatures · `multipart/form-data`: `file` (PNG ≤ 200 KB, ≤ 1200×400) + `CaptureSignatureFields`
 * · permission `tickets.edit` (INTAKE after check-in, SG1.5) → 201 `Attachment` (kind SIGNATURE, INTERNAL). One
 * INTAKE signature per ticket (409 SIGNATURE_EXISTS). PICKUP signatures come with Collect
 * (`ChangeTicketStatusInput.pickupSignature`, `tickets.cancel`) or with checkout's Mark as collected
 * (`CheckoutInput.collect.pickupSignature`); QUOTE signatures with
 * `RecordQuoteDecisionInput.signature`. Timeline `signature_captured`. Never deletable except by customer erase.
 * Errors: 400 VALIDATION_FAILED (blank: coverage < 2%; oversized), 403, 404 (ticket, terms version),
 * 409 SIGNATURE_EXISTS, 413, 415 UNSUPPORTED_FILE_TYPE.
 */
export const CaptureSignatureFields = z
  .object({ context: z.literal('INTAKE'), termsVersionId: IdParam, signerName: z.string().trim().min(1, 'Enter the name').max(80) })
  .strict();
export type CaptureSignatureFields = z.infer<typeof CaptureSignatureFields>;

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
