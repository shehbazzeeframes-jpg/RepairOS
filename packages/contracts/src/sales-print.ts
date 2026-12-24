import { z } from 'zod';
import { IsoDateTime, LocalDate } from './common';
import { CountryCode, CurrencyCode } from './markets';
import { MAX_PRINT_COPIES, PaperSize, PrintFormat } from './print';
import { DocumentPaper, PaymentKind, PaymentMethod, ZReportSummary } from './sales-helpers';
import { InvoiceLineKind, RefundKind, RefundReason, VoidReason } from './sales';
import { TaxClass, TaxRowSchema } from './tax-engine';

/**
 * Sprint 5 print models (story §8 PR1–PR2, screen spec §13, contract ask 13). Rendered by `@repairos/print`
 * (`renderInvoice`, `renderDepositReceipt`, `renderPaymentReceipt`, `renderCreditNote`, `renderZReport`) at
 * `/print/invoices/[id]`, `/print/credit-notes/[id]`, `/print/payments/[id]`, `/print/register-sessions/[id]`.
 *
 * GET /api/invoices/:id/print-data · /api/refunds/:id/print-data · /api/payments/:id/print-data · `pos.sell`;
 * GET /api/register-sessions/:id/print-data?live=1 · `reports.view` (or `register.operate` for a session the caller
 * closed) → 200 `SalesPrintData`, `Cache-Control: no-store`. `copy` is true after the first print of that document
 * (E30). The bill-to block reads the invoice SNAPSHOT (R4), never the live customer.
 *
 * Tax code letters (G22): A, B, C… by ascending (rate, name) over the document's lines, EXEMPT last; US documents use
 * T (taxed) / N (not taxed). Assigned by the API with `assignTaxCodes` so screen and paper agree.
 */

const SalesPrintShop = z.object({
  name: z.string(),
  country: CountryCode,
  currency: CurrencyCode,
  locale: z.string(),
  timezone: z.string(),
  logo: z.object({ url: z.string(), expiresAt: IsoDateTime }).nullable(),
  addressLines: z.array(z.string()),
  phone: z.string().nullable(),
  vatNumber: z.string().nullable(),
  ntn: z.string().nullable(),
  strn: z.string().nullable(),
});

const PrintSettingsBlock = z.object({
  paperSize: PaperSize,
  receiptFooter: z.string().nullable(),
  refundPolicyText: z.string().nullable(),
  showQrCode: z.boolean(),
});

const PrintBillTo = z.object({
  /** "Walk-in customer" is rendered by the template when null and `walkIn`. */
  name: z.string().nullable(),
  address: z.string().nullable(),
  buyerTaxId: z.string().nullable(),
  /** `BUYER_TAX_ID_LABELS[country]`. */
  buyerTaxIdLabel: z.string(),
  walkIn: z.boolean(),
});

const PrintTender = z.object({
  kind: PaymentKind,
  method: PaymentMethod,
  label: z.string(),
  cardLast4: z.string().nullable(),
  reference: z.string().nullable(),
  amountMinor: z.number().int(),
  tenderedMinor: z.number().int().nullable(),
  changeMinor: z.number().int().nullable(),
  roundingMinor: z.number().int(),
  at: IsoDateTime,
});

export const PrintTaxCode = z.object({ code: z.string().min(1).max(2), name: z.string(), rateMilliPct: z.number().int(), taxClass: TaxClass, netMinor: z.number().int(), taxMinor: z.number().int() });
export type PrintTaxCode = z.infer<typeof PrintTaxCode>;

const PrintInvoiceLine = z.object({
  kind: InvoiceLineKind,
  description: z.string(),
  sku: z.string().nullable(),
  ticketNumberLabel: z.string().nullable(),
  quantity: z.number().int(),
  unitPriceMinor: z.number().int(),
  discountMinor: z.number().int(),
  netMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
  rateMilliPct: z.number().int(),
  taxCode: z.string(),
  warrantyDays: z.number().int().nullable(),
  warrantyEndsOn: LocalDate.nullable(),
  isIncludedPart: z.boolean(),
});

const PrintTotals = z.object({
  pricesIncludeTax: z.boolean(),
  grossSubtotalMinor: z.number().int(),
  discountTotalMinor: z.number().int(),
  orderDiscountMinor: z.number().int(),
  orderDiscountPercentBp: z.number().int().nullable(),
  subtotalMinor: z.number().int(),
  taxLines: z.array(TaxRowSchema),
  taxTotalMinor: z.number().int(),
  totalMinor: z.number().int(),
});

const docBase = {
  generatedAt: IsoDateTime,
  shop: SalesPrintShop,
  settings: PrintSettingsBlock,
  paper: DocumentPaper,
  /** Title from `invoiceTitle` / `creditNoteTitle` / `DEPOSIT_RECEIPT_TITLE`. */
  title: z.string(),
  copy: z.boolean(),
  cashierFirstName: z.string(),
  registerName: z.string(),
};

export const InvoicePrintData = z.object({
  ...docBase,
  document: z.literal('invoice'),
  numberDisplay: z.string(),
  /** Code 128 value = `numberDisplay`. */
  barcodeValue: z.string(),
  issuedAt: IsoDateTime,
  billTo: PrintBillTo,
  tickets: z.array(z.object({ numberLabel: z.string(), deviceLabel: z.string(), identifierLast4: z.string().nullable() })),
  lines: z.array(PrintInvoiceLine),
  taxCodes: z.array(PrintTaxCode),
  totals: PrintTotals,
  tenders: z.array(PrintTender),
  depositsAppliedMinor: z.number().int(),
  paidMinor: z.number().int(),
  balanceDueMinor: z.number().int(),
  note: z.string().nullable(),
  /** Status-page QR (only with `showQrCode` and a ticket). */
  qrUrl: z.string().nullable(),
  void: z.object({ at: IsoDateTime, reason: VoidReason }).nullable(),
});
export type InvoicePrintData = z.infer<typeof InvoicePrintData>;

export const CreditNotePrintData = z.object({
  ...docBase,
  document: z.literal('credit_note'),
  kind: RefundKind,
  numberDisplay: z.string().nullable(),
  barcodeValue: z.string().nullable(),
  issuedAt: IsoDateTime,
  invoice: z.object({ numberDisplay: z.string(), businessDate: LocalDate }).nullable(),
  billTo: PrintBillTo,
  lines: z.array(z.object({ description: z.string(), quantity: z.number().int(), netMinor: z.number().int(), taxMinor: z.number().int(), totalMinor: z.number().int(), rateMilliPct: z.number().int(), taxCode: z.string() })),
  taxCodes: z.array(PrintTaxCode),
  netMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
  tenders: z.array(PrintTender),
  balanceReducedMinor: z.number().int(),
  reason: RefundReason,
});
export type CreditNotePrintData = z.infer<typeof CreditNotePrintData>;

export const DepositReceiptPrintData = z.object({
  ...docBase,
  document: z.literal('deposit_receipt'),
  ticket: z.object({ numberLabel: z.string(), deviceLabel: z.string() }),
  customerName: z.string().nullable(),
  tender: PrintTender,
  depositsToDateMinor: z.number().int(),
  quoteTotalMinor: z.number().int().nullable(),
});
export type DepositReceiptPrintData = z.infer<typeof DepositReceiptPrintData>;

export const PaymentReceiptPrintData = z.object({
  ...docBase,
  document: z.literal('payment_receipt'),
  invoice: z.object({ numberDisplay: z.string(), totalMinor: z.number().int() }),
  billTo: PrintBillTo,
  tenders: z.array(PrintTender),
  balanceDueMinor: z.number().int(),
});
export type PaymentReceiptPrintData = z.infer<typeof PaymentReceiptPrintData>;

export const ZReportPrintData = z.object({
  ...docBase,
  document: z.literal('z_report'),
  /** true = X-report ("X-report (not closed)", G29). */
  live: z.boolean(),
  sessionNumber: z.number().int(),
  openedAt: IsoDateTime,
  openedByName: z.string(),
  closedAt: IsoDateTime.nullable(),
  closedByName: z.string().nullable(),
  cashMovements: z.array(z.object({ kind: z.enum(['PAY_IN', 'PAY_OUT']), amountMinor: z.number().int(), reasonLabel: z.string(), at: IsoDateTime })),
  report: ZReportSummary,
  closeNote: z.string().nullable(),
});
export type ZReportPrintData = z.infer<typeof ZReportPrintData>;

export const SalesPrintData = z.discriminatedUnion('document', [InvoicePrintData, CreditNotePrintData, DepositReceiptPrintData, PaymentReceiptPrintData, ZReportPrintData]);
export type SalesPrintData = z.infer<typeof SalesPrintData>;

/**
 * `paper` picks the title (E14) and defaults to the shop's "After checkout, print" setting (thermal when NONE). `live=1`
 * (register sessions only) returns the X-report of an OPEN session (G29, `reports.view`); a closed session always
 * returns its stored Z-report (with or without `live`). An OPEN session without `live=1` has no Z-report yet:
 * 409 REGISTER_SESSION_OPEN.
 */
export const SalesPrintQuery = z.object({ paper: DocumentPaper.optional(), live: z.enum(['1', '0']).optional() });
export type SalesPrintQuery = z.infer<typeof SalesPrintQuery>;

/** Paper formats a sales document can be printed on (THERMAL_80 = 80 mm roll; A4 / LETTER = full page). */
export const SalesPrintFormat = PrintFormat.extract(['THERMAL_80', 'A4', 'LETTER']);
export type SalesPrintFormat = z.infer<typeof SalesPrintFormat>;
export const salesPrintPaper = (f: SalesPrintFormat): DocumentPaper => (f === 'THERMAL_80' ? 'THERMAL_80' : 'FULL_PAGE');

/**
 * POST /api/invoices/:id/print-log · /api/refunds/:id/print-log · /api/payments/:id/print-log ·
 * /api/register-sessions/:id/print-log → 201 `SalesPrintLogResponse`. Called by the web print view when it OPENS (like
 * the Sprint 3 ticket print log). Records one print in `sales_document_prints`; `copy` = 1 for the original, n for
 * reprints, and every later print-data answers `copy: true` (E30). Printing a ticket invoice also writes the ticket
 * timeline `printed` `{ document: 'invoice', format, copy, copies }` (PR1.4). Same permission as the print-data.
 */
export const SalesPrintLogInput = z
  .object({ format: SalesPrintFormat, copies: z.number().int().min(1).max(MAX_PRINT_COPIES).default(1), live: z.boolean().optional() })
  .strict();
export type SalesPrintLogInput = z.input<typeof SalesPrintLogInput>;
export const SalesPrintLogResponse = z.object({ copy: z.number().int().min(1) });
export type SalesPrintLogResponse = z.infer<typeof SalesPrintLogResponse>;

export const SALES_PRINT_PATHS = {
  invoicePrintData: '/api/invoices/:id/print-data',
  invoicePrintLog: '/api/invoices/:id/print-log',
  invoiceEmail: '/api/invoices/:id/email',
  refundPrintData: '/api/refunds/:id/print-data',
  refundPrintLog: '/api/refunds/:id/print-log',
  refundEmail: '/api/refunds/:id/email',
  paymentPrintData: '/api/payments/:id/print-data',
  paymentPrintLog: '/api/payments/:id/print-log',
  paymentEmail: '/api/payments/:id/email',
  sessionPrintData: '/api/register-sessions/:id/print-data',
  sessionPrintLog: '/api/register-sessions/:id/print-log',
} as const;

/** "j•••@gmail.com" (PR3.6, §13.5 toast): first character of the local part, then three dots. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '•••';
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

/**
 * G22: tax code letters for a document's lines. US → T (rate > 0) / N; else A, B, C… by ascending rate then name,
 * EXEMPT (class) last. Returns the code per (taxClass, name, rate) key and the summary rows in code order.
 */
export function assignTaxCodes(
  country: CountryCode,
  lines: readonly { taxClass: TaxClass; taxRateName: string | null; rateMilliPct: number; netMinor: number; taxMinor: number }[],
): { codeFor: (l: { taxClass: TaxClass; taxRateName: string | null; rateMilliPct: number }) => string; summary: PrintTaxCode[] } {
  const keyOf = (l: { taxClass: TaxClass; taxRateName: string | null; rateMilliPct: number }) =>
    l.taxClass === 'EXEMPT' ? 'EXEMPT' : `${l.rateMilliPct}|${l.taxRateName ?? ''}`;
  const groups = new Map<string, PrintTaxCode>();
  for (const l of lines) {
    const k = keyOf(l);
    const g = groups.get(k) ?? { code: '', name: l.taxClass === 'EXEMPT' ? 'Exempt' : (l.taxRateName ?? 'Tax'), rateMilliPct: l.taxClass === 'EXEMPT' ? 0 : l.rateMilliPct, taxClass: l.taxClass, netMinor: 0, taxMinor: 0 };
    g.netMinor += l.netMinor;
    g.taxMinor += l.taxMinor;
    groups.set(k, g);
  }
  const ordered = [...groups.entries()].sort(([ka, a], [kb, b]) => {
    if (ka === 'EXEMPT') return 1;
    if (kb === 'EXEMPT') return -1;
    return a.rateMilliPct - b.rateMilliPct || a.name.localeCompare(b.name);
  });
  const codes = new Map<string, string>();
  ordered.forEach(([k, g], i) => {
    g.code = country === 'US' ? (g.rateMilliPct > 0 ? 'T' : 'N') : String.fromCharCode(65 + Math.min(i, 25));
    codes.set(k, g.code);
  });
  const summary: PrintTaxCode[] = [];
  if (country === 'US') {
    // Merge into at most T and N rows.
    for (const code of ['T', 'N']) {
      const rows = ordered.filter(([, g]) => g.code === code).map(([, g]) => g);
      if (rows.length === 1) summary.push(rows[0]!);
      else if (rows.length > 1) summary.push({ ...rows[0]!, name: code === 'T' ? 'Taxed' : 'Not taxed', netMinor: rows.reduce((s, r) => s + r.netMinor, 0), taxMinor: rows.reduce((s, r) => s + r.taxMinor, 0) });
    }
  } else summary.push(...ordered.map(([, g]) => g));
  return { codeFor: (l) => codes.get(keyOf(l)) ?? '?', summary };
}

/** §13.4 titles. */
export const PAYMENT_RECEIPT_TITLE = 'Payment receipt';
export function zReportTitle(live: boolean): string {
  return live ? 'X-report (not closed)' : 'Z-report';
}
