import { z } from 'zod';
import { IdParam, IsoDateTime, RecordVersion } from './common';
import { SignedFileUrl } from './attachments';
import { DeviceType, LockType } from './devices';
import { CountryCode, CurrencyCode } from './markets';
import { Money } from './money';
import { QuoteTotals } from './tax-engine';
import { QuoteLineSnapshot, QuoteSource } from './ticket-items';

import { optionalText } from './validators';

/**
 * Printing: intake receipt, device label, receipt & printing settings, terms versions, logo (Sprint 3 story §4;
 * decisions B18–B20, B35; tech lead: HTML rendered by `@repairos/print` in a web print-preview route that calls
 * `window.print()`, no PDF service).
 *
 * The API returns the DATA a template needs (`GET /api/tickets/:id/print-data`); `@repairos/print` renders it.
 * Nothing printable ever contains a passcode (B20); receipts show IMEI/serial last 4 only; labels show first name +
 * last initial only. Barcodes are Code 128 of the ticket's display label (`{prefix}{number}`, ASCII only).
 */

/**
 * Every printable document. The ticket documents (Sprint 3) are `TicketPrintDocument`; Sprint 5 adds the sales
 * documents (`/api/invoices/:id/print-data` …, `@repairos/print` `renderInvoice` …). The timeline `printed` event of a
 * ticket invoice carries `document: 'invoice'` (story §8 PR1.4).
 */
export const PrintDocument = z.enum(['intake_receipt', 'device_label', 'invoice', 'credit_note', 'deposit_receipt', 'payment_receipt', 'z_report']);
export type PrintDocument = z.infer<typeof PrintDocument>;
/** Documents printed from a ticket (`GET /api/tickets/:id/print-data?document=`, ticket print log). */
export const TicketPrintDocument = z.enum(['intake_receipt', 'device_label']);
export type TicketPrintDocument = z.infer<typeof TicketPrintDocument>;
/** Sprint 5 sales documents (print log `sales_document_prints.document`). */
export const SalesPrintDocument = z.enum(['invoice', 'credit_note', 'deposit_receipt', 'payment_receipt', 'z_report']);
export type SalesPrintDocument = z.infer<typeof SalesPrintDocument>;
export const PRINT_DOCUMENT_LABELS: Record<PrintDocument, string> = {
  intake_receipt: 'Intake receipt',
  device_label: 'Device label',
  invoice: 'Invoice',
  credit_note: 'Credit note',
  deposit_receipt: 'Deposit receipt',
  payment_receipt: 'Payment receipt',
  z_report: 'Z-report',
};

export const PaperSize = z.enum(['A4', 'LETTER']);
export type PaperSize = z.infer<typeof PaperSize>;
export const ReceiptFormat = z.enum(['THERMAL_80', 'FULL_PAGE']);
export type ReceiptFormat = z.infer<typeof ReceiptFormat>;
/** 57 × 32 mm (default) or 2 × 1 in (51 × 25 mm). */
export const LabelSize = z.enum(['57x32', '51x25']);
export type LabelSize = z.infer<typeof LabelSize>;
export const AfterCheckInPrint = z.enum(['NONE', 'RECEIPT', 'LABEL']);
export type AfterCheckInPrint = z.infer<typeof AfterCheckInPrint>;

/** Concrete format of one print (what the template laid out). */
export const PrintFormat = z.enum(['THERMAL_80', 'A4', 'LETTER', 'LABEL_57x32', 'LABEL_51x25']);
export type PrintFormat = z.infer<typeof PrintFormat>;

export const PRINT_FORMATS_BY_DOCUMENT: Record<PrintDocument, readonly PrintFormat[]> = {
  intake_receipt: ['THERMAL_80', 'A4', 'LETTER'],
  device_label: ['LABEL_57x32', 'LABEL_51x25'],
  invoice: ['THERMAL_80', 'A4', 'LETTER'],
  credit_note: ['THERMAL_80', 'A4', 'LETTER'],
  deposit_receipt: ['THERMAL_80', 'A4', 'LETTER'],
  payment_receipt: ['THERMAL_80', 'A4', 'LETTER'],
  z_report: ['THERMAL_80', 'A4', 'LETTER'],
};

/** B19: Letter for US, A4 for GB/PK. */
export function defaultPaperSize(country: CountryCode): PaperSize {
  return country === 'US' ? 'LETTER' : 'A4';
}

/** Receipt title (PR1.3). */
export const INTAKE_RECEIPT_TITLE = 'Repair intake receipt – not a tax invoice';
export const MAX_PRINT_COPIES = 5;

// ---------- Pure print helpers ----------

/** Label name (B20): "Ali K." · one name → "Ali" · erased → "Erased customer". */
export function labelCustomerName(c: { firstName: string | null; lastName: string | null; displayName: string; erased: boolean }): string {
  if (c.erased) return 'Erased customer';
  const first = c.firstName?.trim() || c.displayName.trim().split(/\s+/)[0] || '';
  const lastInitial = c.lastName?.trim().charAt(0).toUpperCase();
  return lastInitial ? `${first} ${lastInitial}.` : first;
}

/** "…1234" (receipt shows the last 4 of the IMEI/serial only); null when none. */
export function identifierLast4(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = value.replace(/\s/g, '');
  return v.length <= 4 ? v : `…${v.slice(-4)}`;
}

/** What the receipt says about the lock — never the passcode: "PIN given" / "Password given" / "No passcode" … */
export function lockSummaryLabel(lockType: LockType | null): string {
  switch (lockType) {
    case 'PIN':
      return 'PIN given';
    case 'PASSWORD':
      return 'Password given';
    case 'PATTERN':
      return 'Pattern given';
    case 'NOT_SHARED':
      return 'Passcode not shared';
    case 'NONE':
    case null:
      return 'No passcode';
  }
}

// ---------- Tax IDs (PR4.1, loose validation) ----------

/** GB VAT: optional "GB" + 9 or 12 digits; stored "GB123456789". Null when invalid/empty. */
export function normalizeGbVatNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.replace(/[\s.-]/g, '').toUpperCase().replace(/^GB/, '');
  return /^(\d{9}|\d{12})$/.test(s) ? `GB${s}` : null;
}

/** PK NTN: 7 digits with an optional check digit ("1234567" / "1234567-8"); stored as typed digits with the dash. */
export function normalizePkNtn(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.replace(/\s/g, '');
  const m = /^(\d{7})-?(\d)?$/.exec(s);
  if (!m) return null;
  return m[2] ? `${m[1]}-${m[2]}` : m[1]!;
}

/** PK STRN: 13 digits (spaces/dashes ignored). */
export function normalizePkStrn(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.replace(/[\s-]/g, '');
  return /^\d{13}$/.test(s) ? s : null;
}

// ---------- Settings → Receipts & printing ----------

/**
 * GET /api/shop/print-settings · permission `settings.view` → 200 `PrintSettings` (also returned by the logo routes).
 * `logo` = signed URL of the current logo (PNG ≤ 1024 px). `vatNumber` is GB only; `ntn`/`strn` PK only.
 */
export const PrintSettings = z.object({
  logo: SignedFileUrl.nullable(),
  logoAttachmentId: z.string().nullable(),
  receiptFooter: z.string().nullable(),
  paperSize: PaperSize,
  defaultReceiptFormat: ReceiptFormat,
  labelSize: LabelSize,
  afterCheckIn: AfterCheckInPrint,
  showQrCode: z.boolean(),
  vatNumber: z.string().nullable(),
  ntn: z.string().nullable(),
  strn: z.string().nullable(),
  /** Current terms (highest version). */
  terms: z.object({ id: z.string(), number: z.number().int(), isSample: z.boolean(), createdAt: IsoDateTime }).nullable(),
  version: RecordVersion,
  updatedAt: IsoDateTime,
});
export type PrintSettings = z.infer<typeof PrintSettings>;

/**
 * PATCH /api/shop/print-settings · permission `settings.manage` → 200 `PrintSettings`. Partial + `version` (409
 * STALE_RECORD). Parse with `printSettingsSchema(shop.country)` (validates and normalises tax IDs; IDs of another
 * country → 400). Audits `shop.print_settings_updated`. Defaults for a new shop: paper per `defaultPaperSize`,
 * THERMAL_80, 57x32, NONE (B35), QR on.
 */
export const UpdatePrintSettingsInput = z
  .object({
    version: RecordVersion,
    receiptFooter: optionalText(300).optional(),
    paperSize: PaperSize.optional(),
    defaultReceiptFormat: ReceiptFormat.optional(),
    labelSize: LabelSize.optional(),
    afterCheckIn: AfterCheckInPrint.optional(),
    showQrCode: z.boolean().optional(),
    vatNumber: optionalText(20).optional(),
    ntn: optionalText(20).optional(),
    strn: optionalText(20).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'version'), 'Change at least one setting');
export type UpdatePrintSettingsInput = z.input<typeof UpdatePrintSettingsInput>;

/** Country-aware print-settings schema: tax IDs validated and normalised (or cleared with null/""). */
export function printSettingsSchema(country: CountryCode) {
  return UpdatePrintSettingsInput.transform((v, ctx) => {
    const out = { ...v };
    const check = (field: 'vatNumber' | 'ntn' | 'strn', allowed: boolean, norm: (s: string) => string | null, message: string) => {
      const raw = v[field];
      if (raw === undefined || raw === null) return;
      if (!allowed) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: 'Not used in your country' });
        return;
      }
      const n = norm(raw);
      if (n === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
      else out[field] = n;
    };
    check('vatNumber', country === 'GB', normalizeGbVatNumber, 'Enter a VAT number like GB123456789');
    check('ntn', country === 'PK', normalizePkNtn, 'Enter a 7-digit NTN (with optional check digit)');
    check('strn', country === 'PK', normalizePkStrn, 'Enter the 13-digit STRN');
    return out;
  });
}

/**
 * POST /api/shop/logo · `multipart/form-data` with one `file` (PNG/JPEG/WebP ≤ 2 MB; never SVG; R3: through the API,
 * no presign) · permission `settings.manage` → 200 `PrintSettings`. `processImage` re-encodes to PNG ≤ 1024 px with
 * PH4 rules (metadata stripped); replaces the previous logo (its files deleted after commit). Audits
 * `shop.logo_updated`.
 * DELETE /api/shop/logo · permission `settings.manage` → 200 `PrintSettings` (no logo; shop name only on prints).
 * Errors: 403, 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE / HEIC_UNSUPPORTED, 422 IMAGE_UNREADABLE,
 * 503 STORAGE_UNAVAILABLE.
 */
export const LOGO_UPLOAD_PATH = '/api/shop/logo';

// ---------- Terms & conditions (immutable versions) ----------

export const MAX_TERMS_LENGTH = 5000;

export const TermsVersion = z.object({
  id: z.string(),
  number: z.number().int().min(1),
  body: z.string(),
  /** Seeded sample (`createdByUserId` null): banner "These are sample terms. Review them with your adviser." */
  isSample: z.boolean(),
  createdBy: z.object({ userId: z.string(), name: z.string() }).nullable(),
  createdAt: IsoDateTime,
});
export type TermsVersion = z.infer<typeof TermsVersion>;

/**
 * GET /api/shop/terms · permission `tickets.view` → 200 `TermsVersion` (current = highest number; signature view and
 * receipts). GET /api/shop/terms/versions · permission `settings.manage` → 200 `{ items: TermsVersion[] }` newest first.
 * POST /api/shop/terms · permission `settings.manage` → 201 `TermsVersion` (number + 1; identical text to the current
 * version → 200 with the current one, no new version). Audits `terms.published` (number only).
 * Errors: 400 VALIDATION_FAILED.
 */
export const PublishTermsInput = z
  .object({ body: z.string().trim().min(1, 'Enter your terms').max(MAX_TERMS_LENGTH, `Use ${MAX_TERMS_LENGTH} characters or fewer`) })
  .strict();
export type PublishTermsInput = z.infer<typeof PublishTermsInput>;

export const TermsVersionListResponse = z.object({ items: z.array(TermsVersion) });
export type TermsVersionListResponse = z.infer<typeof TermsVersionListResponse>;

/**
 * Seeded sample terms v1 per country (PR4.3, B23 "samples for the shop to review"). Plain text; `{shop}` is replaced
 * by the shop name at seeding time.
 */
export const SAMPLE_TERMS: Record<CountryCode, string> = {
  US: [
    '1. {shop} will diagnose and repair the device described on this receipt. Quotes are estimates until you approve them.',
    '2. Back up your data. We are not responsible for loss of data, software or settings during diagnosis or repair.',
    '3. If you give us your passcode, we use it only to test the device. It is deleted when the ticket is closed.',
    '4. Our warranty covers the work we did and the parts we fitted, for the period shown on your quote. It does not cover accidental or liquid damage.',
    '5. Devices not collected within 90 days of our "ready" notice may be recycled or sold to cover costs, as permitted by state law.',
    '6. We use your contact details to send updates about this repair. Reply STOP to opt out of text messages.',
  ].join('\n'),
  GB: [
    '1. {shop} will diagnose and repair the device described on this receipt. Quotes are estimates until you approve them.',
    '2. Please back up your data. We are not liable for loss of data, software or settings, except where caused by our negligence.',
    '3. If you give us your passcode, we use it only to test the device and delete it when the ticket is closed.',
    '4. Our warranty covers the work done and parts fitted, for the period shown on your quote. Your statutory rights are not affected.',
    '5. Devices not collected within 90 days of our "ready" notice may be disposed of after we have written to you.',
    '6. We process your details to carry out this repair and send you updates (UK GDPR). Reply STOP to stop text updates.',
  ].join('\n'),
  PK: [
    '1. {shop} will diagnose and repair the device described on this receipt. Quotes are estimates until you approve them.',
    '2. Please back up your data. We are not responsible for loss of data, software or settings during repair.',
    '3. If you give us your passcode, we use it only to test the device and delete it when the ticket is closed.',
    '4. Our warranty covers the work done and parts fitted, for the period shown on your quote. It does not cover physical or water damage.',
    '5. Devices not collected within 90 days of our "ready" message may be disposed of to recover costs.',
    '6. We use your phone number and email only to send updates about this repair.',
  ].join('\n'),
};

// ---------- Print data (what the templates receive) ----------

const PrintShop = z.object({
  name: z.string(),
  country: CountryCode,
  currency: CurrencyCode,
  locale: z.string(),
  timezone: z.string(),
  /** Grayscale on thermal is done by the template. null = shop name only. */
  logo: SignedFileUrl.nullable(),
  addressLines: z.array(z.string()),
  /** National format. */
  phone: z.string().nullable(),
  vatNumber: z.string().nullable(),
  ntn: z.string().nullable(),
  strn: z.string().nullable(),
});

const PrintTicketHeader = z.object({
  id: z.string(),
  numberLabel: z.string(),
  /** Code 128 value = `numberLabel` (ASCII). */
  barcodeValue: z.string(),
  dueAt: IsoDateTime,
  dueHasTime: z.boolean(),
  /** Same values as tickets `TicketPriority` (not imported: tickets.ts imports this module). */
  priority: z.enum(['NORMAL', 'URGENT']),
});

export const IntakeReceiptData = z.object({
  document: z.literal('intake_receipt'),
  generatedAt: IsoDateTime,
  title: z.literal(INTAKE_RECEIPT_TITLE),
  shop: PrintShop,
  settings: z.object({ paperSize: PaperSize, defaultReceiptFormat: ReceiptFormat, receiptFooter: z.string().nullable(), showQrCode: z.boolean() }),
  ticket: PrintTicketHeader.extend({
    checkedInAt: IsoDateTime,
    /** First name of the staff member who checked it in. */
    staffFirstName: z.string().nullable(),
  }),
  /** "Erased customer" and no phone when erased. */
  customer: z.object({ displayName: z.string(), primaryPhone: z.string().nullable(), erased: z.boolean() }),
  device: z.object({
    type: DeviceType,
    brand: z.string(),
    model: z.string(),
    colour: z.string().nullable(),
    /** `identifierLast4` of IMEI (preferred) or serial. */
    identifierLast4: z.string().nullable(),
    identifierKind: z.enum(['IMEI', 'SERIAL']).nullable(),
    /** `lockSummaryLabel`. NEVER the passcode. */
    lockSummary: z.string(),
  }),
  issues: z.array(z.string()),
  description: z.string().nullable(),
  /** Fail items first; "All passed" when nothing failed and nothing untested; untested summarised as a count. */
  checklist: z.object({ failed: z.array(z.string()), passedCount: z.number().int(), untestedCount: z.number().int(), allPassed: z.boolean() }),
  conditionNotes: z.string().nullable(),
  accessories: z.array(z.string()),
  /** lines → itemised; estimate → "Estimate (approximate) $X"; none → "Quote to follow". */
  quote: z.object({
    source: QuoteSource,
    lines: z.array(QuoteLineSnapshot),
    totals: QuoteTotals.nullable(),
    estimate: Money.nullable(),
  }),
  terms: z.object({ id: z.string(), number: z.number().int(), body: z.string() }).nullable(),
  /** INTAKE signature, else a blank "Customer signature" line. */
  signature: z
    .object({ image: SignedFileUrl, signerName: z.string().nullable(), signedAt: IsoDateTime, termsVersionNumber: z.number().int().nullable() })
    .nullable(),
  /** Public status link for the QR ("Track your repair"); null when `showQrCode` is off or the customer is erased. */
  statusUrl: z.string().url().nullable(),
});
export type IntakeReceiptData = z.infer<typeof IntakeReceiptData>;

export const DeviceLabelData = z.object({
  document: z.literal('device_label'),
  generatedAt: IsoDateTime,
  labelSize: LabelSize,
  shop: PrintShop.pick({ name: true, locale: true, timezone: true }),
  ticket: PrintTicketHeader,
  /** `labelCustomerName`: "Ali K." / "Erased customer". No phone, no full name, no passcode (B20). */
  customerShortName: z.string(),
  /** "Apple iPhone 13" */
  deviceLabel: z.string(),
});
export type DeviceLabelData = z.infer<typeof DeviceLabelData>;

/**
 * GET /api/tickets/:id/print-data?document=intake_receipt|device_label · permission `tickets.view` → 200 `PrintData`
 * with `Cache-Control: no-store`. Signed URLs (logo, signature) last 5 min. Works for closed tickets. Creates the
 * public link if `showQrCode` needs it. Errors: 400, 404.
 * GET /api/shop/print-preview?document= · permission `settings.manage` → 200 `PrintData` for a fixed sample ticket
 * (Settings → Receipts & printing → Preview); nothing is logged.
 * Web route: `/print/tickets/[id]/[document]?format=` renders with `@repairos/print` and calls `window.print()`.
 */
export const PrintDataQuery = z.object({ document: TicketPrintDocument });
export type PrintDataQuery = z.infer<typeof PrintDataQuery>;
export const PrintData = z.discriminatedUnion('document', [IntakeReceiptData, DeviceLabelData]);
export type PrintData = z.infer<typeof PrintData>;

/**
 * POST /api/tickets/:id/print-log · permission `tickets.view` → 201 `PrintLogResponse`. Logged when the print view
 * OPENS ("print requested"). Writes timeline `printed` `{ document, format, copy, copies }`; `copy` = 1 for the
 * first print of that document, n for reprints ("Reprinted intake receipt (copy 2)"). Not audited.
 * Errors: 400 (format not valid for the document, copies 1–5), 404.
 */
export const PrintLogInput = z
  .object({ document: TicketPrintDocument, format: PrintFormat, copies: z.number().int().min(1).max(MAX_PRINT_COPIES).default(1) })
  .strict()
  .refine((v) => PRINT_FORMATS_BY_DOCUMENT[v.document].includes(v.format), { path: ['format'], message: 'This format is not available for this document' });
export type PrintLogInput = z.input<typeof PrintLogInput>;

export const PrintLogResponse = z.object({ copy: z.number().int().min(1), eventId: z.string() });
export type PrintLogResponse = z.infer<typeof PrintLogResponse>;

export const PRINT_PATHS = {
  printData: '/api/tickets/:id/print-data',
  printLog: '/api/tickets/:id/print-log',
  printSettings: '/api/shop/print-settings',
  printPreview: '/api/shop/print-preview',
  logo: '/api/shop/logo',
  terms: '/api/shop/terms',
  termsVersions: '/api/shop/terms/versions',
  /** Web routes */
  webPrintView: '/print/tickets/:id/:document',
} as const;
