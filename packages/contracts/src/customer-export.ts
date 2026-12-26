import { z } from 'zod';
import { IsoDateTime } from './common';
import { AttachmentKind, AttachmentVisibility, SignatureContext } from './attachments';
import { CustomerExport } from './customers';
import { MessageChannel, MessageDirection, MessageStatus } from './messaging';
import { InvoiceStatus, PaymentKind, PaymentMethod } from './sales-helpers';
import { QuoteTotals } from './tax-engine';
import { QuoteDecisionChannel, QuoteDecisionValue, QuoteDecisionVia, QuoteLineSnapshot } from './ticket-items';

/**
 * Customer export as a ZIP (Sprint 3 story PH6.1, decision B17; replaces the Sprint 2 JSON download).
 *
 * GET /api/customers/:id/export · permission `customers.export_delete` → 200 `application/zip`,
 * `Content-Disposition: attachment; filename="customer-{id}-{YYYY-MM-DD}.zip"` (shop-local date). Audits
 * `customer.exported` with counts (now also `files`). Works for archived customers. Errors: 404 NOT_FOUND (incl. erased).
 *
 * ZIP layout (`CUSTOMER_EXPORT_ZIP_LAYOUT`):
 *   manifest.json   `CustomerExportManifest` — format version, counts, and every file with its sha256
 *   customer.json   `CustomerExportJson` — the Sprint 2 `CustomerExport` plus attachments metadata, quote lines and
 *                   decisions (with IP/user agent), and messages (bodies + delivery status)
 *   files/          every NON-deleted photo and signature on the customer's tickets, as stored (metadata already
 *                   stripped): `files/{ticketNumber}/{attachmentId}.{jpg|png}`
 * Streamed (no temp file); files are read from storage after the JSON is built in one read transaction.
 */

export const CUSTOMER_EXPORT_FORMAT_VERSION = 2;

/**
 * Review SEC-09: GET /api/customers/:id/export streams the ZIP (chunked; customer.json, files/, then manifest.json)
 * with one stored file in memory at a time. An export whose planned size (stored files + JSON) is over this cap is
 * refused before anything is sent: 413 CUSTOMER_EXPORT_TOO_LARGE `{ limitMb }` ("support will send it"), audited as
 * `customer.export_refused`. 50 MB follows docs/security/sprint7-review.md SEC-09. A stream still running after
 * `CUSTOMER_EXPORT_MAX_SECONDS` is aborted (the download fails; the user retries or contacts support).
 */
export const CUSTOMER_EXPORT_MAX_BYTES = 50 * 1024 * 1024;
export const CUSTOMER_EXPORT_MAX_SECONDS = 50;

export const CUSTOMER_EXPORT_ZIP_LAYOUT = {
  manifest: 'manifest.json',
  customer: 'customer.json',
  filesDir: 'files/',
} as const;

/** `files/{ticketNumber}/{attachmentId}.{ext}` — ticket number label is safe ASCII ([A-Z-] prefix + digits). */
export function customerExportFilePath(ticketNumberLabel: string, attachmentId: string, contentType: 'image/jpeg' | 'image/png'): string {
  return `files/${ticketNumberLabel}/${attachmentId}.${contentType === 'image/png' ? 'png' : 'jpg'}`;
}

/** `customer-{id}-{YYYY-MM-DD}.zip` */
export function customerExportZipFilename(customerId: string, localDate: string): string {
  return `customer-${customerId}-${localDate}.zip`;
}

export const CustomerExportFile = z.object({
  /** Path inside the ZIP. */
  path: z.string(),
  attachmentId: z.string(),
  ticketNumber: z.string(),
  kind: AttachmentKind.exclude(['LOGO']),
  contentType: z.enum(['image/jpeg', 'image/png']),
  byteSize: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: IsoDateTime,
});
export type CustomerExportFile = z.infer<typeof CustomerExportFile>;

export const CustomerExportManifest = z.object({
  formatVersion: z.literal(CUSTOMER_EXPORT_FORMAT_VERSION),
  exportedAt: IsoDateTime,
  customerId: z.string(),
  shopName: z.string(),
  counts: z.object({
    tickets: z.number().int(),
    devices: z.number().int(),
    photos: z.number().int(),
    signatures: z.number().int(),
    messages: z.number().int(),
    quoteDecisions: z.number().int(),
    /** Sprint 5 (§10.6, R4). Optional so v2 readers of older exports still parse. */
    invoices: z.number().int().optional(),
    payments: z.number().int().optional(),
    creditNotes: z.number().int().optional(),
  }),
  files: z.array(CustomerExportFile),
});
export type CustomerExportManifest = z.infer<typeof CustomerExportManifest>;

/** customer.json: Sprint 2 content (unchanged, additive) + Sprint 3 data keyed by ticket number. */
export const CustomerExportJson = CustomerExport.extend({
  formatVersion: z.literal(CUSTOMER_EXPORT_FORMAT_VERSION),
  attachments: z.array(
    z.object({
      id: z.string(),
      ticketNumber: z.string(),
      kind: AttachmentKind.exclude(['LOGO']),
      visibility: AttachmentVisibility,
      caption: z.string().nullable(),
      containsPersonalData: z.boolean(),
      signatureContext: SignatureContext.nullable(),
      signerName: z.string().nullable(),
      termsVersionNumber: z.number().int().nullable(),
      /** Path in the ZIP. */
      file: z.string(),
      createdAt: IsoDateTime,
    }),
  ),
  quotes: z.array(
    z.object({
      ticketNumber: z.string(),
      revision: z.number().int(),
      lines: z.array(QuoteLineSnapshot.omit({ id: true })),
      totals: QuoteTotals,
      expiresAt: IsoDateTime,
      createdAt: IsoDateTime,
      decision: z
        .object({
          decision: QuoteDecisionValue,
          channel: QuoteDecisionChannel,
          via: QuoteDecisionVia.nullable(),
          signerName: z.string().nullable(),
          reason: z.string().nullable(),
          ip: z.string().nullable(),
          userAgent: z.string().nullable(),
          decidedAt: IsoDateTime,
        })
        .nullable(),
    }),
  ),
  messages: z.array(
    z.object({
      ticketNumber: z.string().nullable(),
      direction: MessageDirection,
      channel: MessageChannel,
      /** Full address (it is the customer's own data). */
      to: z.string().nullable(),
      from: z.string().nullable(),
      subject: z.string().nullable(),
      body: z.string().nullable(),
      status: MessageStatus,
      createdAt: IsoDateTime,
      sentAt: IsoDateTime.nullable(),
      deliveredAt: IsoDateTime.nullable(),
    }),
  ),
  /**
   * Sprint 5 (§10.6, R4): invoices with their bill-to snapshot and lines, payments (method, amount, last 4 — never more),
   * and credit notes. Receipt emails are in `messages`. Optional only so older exports still parse.
   */
  invoices: z
    .array(
      z.object({
        numberDisplay: z.string(),
        issuedAt: IsoDateTime,
        status: InvoiceStatus,
        currency: z.string(),
        billToName: z.string().nullable(),
        billToAddress: z.string().nullable(),
        billToEmail: z.string().nullable(),
        buyerTaxId: z.string().nullable(),
        ticketNumbers: z.array(z.string()),
        lines: z.array(z.object({ description: z.string(), quantity: z.number().int(), totalMinor: z.number().int(), taxMinor: z.number().int(), warrantyEndsOn: z.string().nullable() })),
        totalMinor: z.number().int(),
        paidMinor: z.number().int(),
        balanceDueMinor: z.number().int(),
      }),
    )
    .optional(),
  payments: z
    .array(
      z.object({
        kind: PaymentKind,
        method: PaymentMethod,
        methodLabel: z.string(),
        amountMinor: z.number().int(),
        cardLast4: z.string().nullable(),
        invoiceNumber: z.string().nullable(),
        ticketNumber: z.string().nullable(),
        createdAt: IsoDateTime,
      }),
    )
    .optional(),
  creditNotes: z
    .array(
      z.object({
        numberDisplay: z.string().nullable(),
        kind: z.enum(['INVOICE', 'DEPOSIT']),
        invoiceNumber: z.string().nullable(),
        totalMinor: z.number().int(),
        reason: z.string(),
        createdAt: IsoDateTime,
      }),
    )
    .optional(),
});
export type CustomerExportJson = z.infer<typeof CustomerExportJson>;
