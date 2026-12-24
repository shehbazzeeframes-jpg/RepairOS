import { z } from 'zod';
import { IdParam, IsoDateTime, RecordVersion, UserRef } from './common';
import { CurrencyCode } from './markets';
import { Money } from './money';
import { QuoteMargin, StockWarning, TicketItemStock, TicketLineStockState } from './inventory';
import { PartChargeMode, PriceInput } from './pricing';
import { MAX_DISCOUNT_PERCENT_BP, MAX_LINE_QUANTITY, QuoteTotals, TaxClass } from './tax-engine';
import type { StatusCategory } from './ticket-statuses';

/**
 * Ticket lines and the quote (Sprint 3 story §2; decisions B3–B5, B8, B9, B12, B13, B34).
 *
 * - Lines are a QUOTE, not an invoice (Sprint 5). Amounts are computed by `computeLine` (tax-engine.ts) and stored;
 *   the API returns stored values and `computeTicketTotals` of them.
 * - Concurrency: every line write carries the ticket's `itemsVersion` (409 STALE_RECORD "The quote changed.
 *   Reloaded."); line writes don't bump the ticket `version` (B13).
 * - Lock: `canEditLines` (closed tickets are read-only; Sprint 5 adds "invoiced").
 * - Every add/change/remove writes `item_added` / `item_changed` / `item_removed` on the timeline.
 * - Price overrides and discounts need `pos.discount` (B3) and a reason; they are audited
 *   (`ticket_item.price_overridden`, `ticket_item.discounted`). Custom lines need only `tickets.edit` (B4).
 */

export const TicketItemKind = z.enum(['SERVICE', 'PART', 'CUSTOM']);
export type TicketItemKind = z.infer<typeof TicketItemKind>;

/**
 * Sprint 4 (C14): NOT_TRACKED | CONSUMED | RETURNED (no RESERVED: stock is deducted immediately, C3). Sprint 3 lines
 * stay NOT_TRACKED forever (no retroactive movements). Same values as inventory `TicketLineStockState`.
 */
export const StockState = TicketLineStockState;
export type StockState = z.infer<typeof StockState>;

/** LI2.1 reasons for a price override or a discount. OTHER needs a note. */
/**
 * Sprint 5 (WA3.2, E37): `WARRANTY` is used only on warranty tickets for the zero-price copy of a covered original line
 * (`POST /api/tickets/:id/items/warranty`); the API refuses it anywhere else.
 */
export const PriceChangeReason = z.enum(['PRICE_MATCH', 'GOODWILL', 'REPEAT_CUSTOMER', 'BUNDLE', 'MISTAKE', 'OTHER', 'WARRANTY']);
export type PriceChangeReason = z.infer<typeof PriceChangeReason>;
export const PRICE_CHANGE_REASON_LABELS: Record<PriceChangeReason, string> = {
  PRICE_MATCH: 'Price match',
  GOODWILL: 'Goodwill',
  REPEAT_CUSTOMER: 'Repeat customer',
  BUNDLE: 'Bundle',
  MISTAKE: 'Mistake',
  OTHER: 'Other',
  WARRANTY: 'Warranty',
};

/** A reason code + optional text (required for OTHER, ≤ 100). */
export const PriceChangeReasonInput = z
  .object({ code: PriceChangeReason, note: z.string().trim().max(100, 'Use 100 characters or fewer').nullish().transform((v) => v || null) })
  .strict()
  .superRefine((v, ctx) => {
    if (v.code === 'OTHER' && !v.note) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'Say why' });
  });
export type PriceChangeReasonInput = z.input<typeof PriceChangeReasonInput>;

/**
 * Line discount: an amount in minor units, or a percentage in basis points (1 = 0.01% … 10,000 = 100%), stored as an
 * amount (`discountFromPercent`, half-up to the currency unit) with the percentage kept for display ("−10%").
 * Can't exceed the line's gross (400 VALIDATION_FAILED "Discount can't be more than the line amount").
 */
export const DiscountInput = z
  .object({
    amountMinor: z.number().int().min(1).optional(),
    percentBp: z.number().int().min(1, 'Use 0.01% or more').max(MAX_DISCOUNT_PERCENT_BP, 'Use 100% or less').optional(),
    reason: PriceChangeReasonInput,
  })
  .strict()
  .refine((v) => (v.amountMinor === undefined) !== (v.percentBp === undefined), 'Give an amount or a percentage');
export type DiscountInput = z.input<typeof DiscountInput>;

/** Unit price override (≥ 0) with a reason (`pos.discount`). */
export const PriceOverrideInput = z.object({ unitPriceMinor: z.number().int().min(0), reason: PriceChangeReasonInput }).strict();
export type PriceOverrideInput = z.input<typeof PriceOverrideInput>;

const Description = z.string().trim().min(1, 'Enter a description').max(120, 'Use 120 characters or fewer');
const Quantity = z.number().int().min(1, 'Use 1 or more').max(MAX_LINE_QUANTITY, 'Use 999 or less');

/** One ticket line as returned by the API. All amounts are the stored `computeLine` results. */
export const TicketItem = z.object({
  id: z.string(),
  position: z.number().int().min(0),
  kind: TicketItemKind,
  serviceId: z.string().nullable(),
  productId: z.string().nullable(),
  /** Included/separate part → its service line. */
  parentItemId: z.string().nullable(),
  chargeMode: PartChargeMode.nullable(),
  description: z.string(),
  quantity: z.number().int(),
  /** Catalogue price when added; null for custom lines. "was $129.00" when ≠ `unitPriceMinor`. */
  listUnitPriceMinor: z.number().int().nullable(),
  unitPriceMinor: z.number().int(),
  priceOverride: z.object({ reason: PriceChangeReason, note: z.string().nullable() }).nullable(),
  discountMinor: z.number().int().min(0),
  /** Display only ("−10%"); null for amount discounts. */
  discountPercentBp: z.number().int().nullable(),
  discountReason: z.object({ reason: PriceChangeReason, note: z.string().nullable() }).nullable(),
  taxClass: TaxClass,
  taxRateId: z.string().nullable(),
  /** Snapshot (B8); null for EXEMPT ("Exempt"). */
  taxRateName: z.string().nullable(),
  rateMilliPct: z.number().int().min(0),
  grossMinor: z.number().int(),
  netMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
  /** Services (snapshot) and custom lines (WA1.2, optional); null on parts (they take the product's at checkout). */
  warrantyDays: z.number().int().nullable(),
  /**
   * Sprint 6 (P6.4, Sprint 5 QA O5): a zero-price warranty copy of an earlier line (WA3.2), so the UI doesn't infer it
   * from the price and `priceOverride.reason`. Optional so older responses still parse.
   */
  warrantyClaim: z.boolean().optional(),
  stockState: StockState,
  /** Sprint 4: what the line took out of stock (TP1/TP2). `stock.state` = `stockState`. */
  stock: TicketItemStock,
  /** Sprint 4 cost (only with `inventory.view_cost`, absent otherwise): average cost when the part was added (TP4). */
  unitCostMinor: z.number().int().min(0).nullable().optional(),
  createdBy: UserRef.nullable(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type TicketItem = z.infer<typeof TicketItem>;

/** Badges in the line table: Custom / Included / Price changed / Discount. */
export function lineBadges(i: Pick<TicketItem, 'kind' | 'chargeMode' | 'listUnitPriceMinor' | 'unitPriceMinor' | 'discountMinor'>): ('CUSTOM' | 'INCLUDED' | 'PRICE_CHANGED' | 'DISCOUNTED')[] {
  const out: ('CUSTOM' | 'INCLUDED' | 'PRICE_CHANGED' | 'DISCOUNTED')[] = [];
  if (i.kind === 'CUSTOM') out.push('CUSTOM');
  if (i.chargeMode === 'INCLUDED') out.push('INCLUDED');
  if (i.listUnitPriceMinor !== null && i.listUnitPriceMinor !== i.unitPriceMinor) out.push('PRICE_CHANGED');
  if (i.discountMinor > 0) out.push('DISCOUNTED');
  return out;
}

// ---------- Lock and quote source ----------

/** LI4 / B12: lines are editable in OPEN, WAITING, READY; read-only when CLOSED. Sprint 5 adds `hasInvoice`. */
/**
 * The single line-lock rule. Sprint 5 (§5.4.1, E27): a ticket with an active (non-void) invoice is locked with
 * `TICKET_INVOICED` ("This ticket is invoiced (INV-00042). Refund or void to change it."), checked before CLOSED, and
 * stays locked after a full refund or a reopen.
 */
export function canEditLines(t: { statusCategory: StatusCategory; hasInvoice?: boolean }): { ok: true } | { ok: false; code: 'TICKET_CLOSED' | 'TICKET_INVOICED' } {
  if (t.hasInvoice) return { ok: false, code: 'TICKET_INVOICED' };
  if (t.statusCategory === 'CLOSED') return { ok: false, code: 'TICKET_CLOSED' };
  return { ok: true };
}

/** LI5 / B9: derived at read time. */
export const QuoteSource = z.enum(['lines', 'estimate', 'none']);
export type QuoteSource = z.infer<typeof QuoteSource>;

export function quoteSource(t: { lineCount: number; estimateMinor: number | null }): QuoteSource {
  if (t.lineCount > 0) return 'lines';
  return t.estimateMinor !== null ? 'estimate' : 'none';
}

/**
 * "Quote total" shown everywhere (list column, header, receipt, public page, `{{quote.total}}`): the line total when
 * `lines`, else the estimate (labelled "Estimate (approximate)"), else null.
 */
export function quoteTotalMinor(t: { lineCount: number; linesTotalMinor: number; estimateMinor: number | null }): number | null {
  const s = quoteSource(t);
  return s === 'lines' ? t.linesTotalMinor : s === 'estimate' ? t.estimateMinor : null;
}

/**
 * B3: which fields of a line write need `pos.discount`. Custom lines (B4) may set and change their own unit price
 * with `tickets.edit`; a discount always needs `pos.discount`. Review L4 (DECISIONS 2026-12-09): choosing EXEMPT tax
 * on a custom line needs `pos.discount` too (front desk must not bypass tax). The API returns 403 FORBIDDEN naming
 * these fields (`issues[].path`; EXEMPT → `taxClass`); quantity and description stay editable.
 */
export function linePermissionProblems(
  write: { kind: TicketItemKind; priceOverride?: unknown; unitPriceMinor?: unknown; discount?: unknown; taxClass?: TaxClass },
  canDiscount: boolean,
): ('priceOverride' | 'discount' | 'taxClass')[] {
  if (canDiscount) return [];
  const out: ('priceOverride' | 'discount' | 'taxClass')[] = [];
  if (write.kind !== 'CUSTOM' && (write.priceOverride !== undefined || write.unitPriceMinor !== undefined)) out.push('priceOverride');
  if (write.discount !== undefined) out.push('discount');
  if (write.kind === 'CUSTOM' && write.taxClass === 'EXEMPT') out.push('taxClass');
  return out;
}

// ---------- Writes ----------

/** Sprint 5 WA1.2: the optional warranty of a custom line, in days (null/omitted = none). */
export const CustomWarrantyDays = z.number().int().min(0, 'Use 0 or more').max(730, 'Use 730 days or fewer');

/** What a line is made from (service, part or custom), shared by the Quote panel and check-in. */
export const TicketItemSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('SERVICE'), serviceId: IdParam }).strict(),
  z.object({ kind: z.literal('PART'), productId: IdParam }).strict(),
  z
    .object({
      kind: z.literal('CUSTOM'),
      description: Description,
      unitPrice: PriceInput,
      taxClass: TaxClass.default('SERVICES'),
      /** Sprint 5 WA1.2 / E35: custom lines default to no warranty; the line editor has an optional field (0–730). */
      warrantyDays: CustomWarrantyDays.nullish(),
    })
    .strict(),
]);
export type TicketItemSource = z.input<typeof TicketItemSource>;

/** A line added during check-in (`CreateTicketInput.items`): list price only, no override/discount. */
export const CheckInItemInput = z.object({ item: TicketItemSource, quantity: Quantity.default(1) }).strict();
export type CheckInItemInput = z.input<typeof CheckInItemInput>;

/**
 * POST /api/tickets/:id/items · permission `tickets.edit` (+ `pos.discount` for `priceOverride`/`discount` on
 * service/part lines, `linePermissionProblems`) → 201 `TicketItemsResponse`.
 * - SERVICE: snapshots name, price, tax class/rate (`pickLineRate`), warranty; adds its linked parts as separate lines
 *   (INCLUDED at price 0 "Included in {service}", SEPARATE at the part's price), skipping archived parts
 *   (`skippedParts` → toast "Part 'X' is archived and was not added").
 * - PART: the part's price and class. CUSTOM (B4): description + price + class (default SERVICES), flagged "Custom".
 * - `quantity` default 1. New lines go last. Max 50 lines (incl. added parts) → 409 ITEM_LIMIT_REACHED.
 * - Timeline `item_added` per line; audit for override/discount.
 * Errors: 400 VALIDATION_FAILED (limits: line ≤ 1,000,000, ticket ≤ 10,000,000; discount > line), 403 FORBIDDEN,
 * 404 NOT_FOUND (ticket/service/part), 409 TICKET_CLOSED, 409 STALE_RECORD, 409 ITEM_LIMIT_REACHED,
 * 409 SERVICE_ARCHIVED, 409 PRODUCT_ARCHIVED, 409 TAX_RATE_MISSING, 409 ACTIVE_SHOP_CHANGED.
 */
export const AddTicketItemInput = z
  .object({
    itemsVersion: RecordVersion,
    item: TicketItemSource,
    quantity: Quantity.default(1),
    /** Service/part lines only (`pos.discount`). */
    priceOverride: PriceOverrideInput.optional(),
    discount: DiscountInput.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.item.kind === 'CUSTOM' && v.priceOverride) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['priceOverride'], message: 'Set the price of a custom line directly' });
    }
  });
export type AddTicketItemInput = z.input<typeof AddTicketItemInput>;

/**
 * PATCH /api/tickets/:id/items/:itemId · permission `tickets.edit` (+ `pos.discount` per `linePermissionProblems`)
 * → 200 `TicketItemsResponse`. Partial: `quantity`, `description`, `unitPriceMinor` (custom lines only),
 * `priceOverride` (service/part lines; `null` restores the list price), `discount` (`null` removes it),
 * `warrantyDays` (custom lines only, Sprint 5 WA1.2; `null` = no warranty). Recomputes
 * the line; timeline `item_changed` with before/after; audit for override/discount changes. An included part may
 * change quantity; its price stays 0 unless overridden.
 * Errors: as add, plus 404 NOT_FOUND (item).
 */
export const UpdateTicketItemInput = z
  .object({
    itemsVersion: RecordVersion,
    quantity: Quantity.optional(),
    description: Description.optional(),
    unitPriceMinor: z.number().int().min(0).optional(),
    priceOverride: PriceOverrideInput.nullable().optional(),
    discount: DiscountInput.nullable().optional(),
    /** Sprint 5 WA1.2: custom lines only (400 otherwise); null removes the warranty. */
    warrantyDays: CustomWarrantyDays.nullable().optional(),
    /**
     * Sprint 4 TP2.2: when `quantity` decreases on a consumed line, return the difference to stock (default true:
     * "Return {n} to stock?" Yes). false = "Part was used or damaged" (timeline "not returned"). Ignored otherwise.
     */
    returnToStock: z.boolean().default(true),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'itemsVersion' && k !== 'returnToStock'), 'Nothing to update');
export type UpdateTicketItemInput = z.input<typeof UpdateTicketItemInput>;

/**
 * DELETE /api/tickets/:id/items/:itemId?withIncluded=true · body `{ itemsVersion }` · permission `tickets.edit`
 * → 200 `TicketItemsResponse`. Removing a service also removes its INCLUDED parts when `withIncluded` (default
 * true); otherwise they stay as standalone lines (`parentItemId` cleared). Timeline `item_removed` per line.
 * Errors: 404 NOT_FOUND, 409 TICKET_CLOSED, 409 STALE_RECORD.
 */
export const RemoveTicketItemInput = z
  .object({
    itemsVersion: RecordVersion,
    /** Sprint 4 TP2.2: return the consumed stock of the removed line(s) (default true). */
    returnToStock: z.boolean().default(true),
    /**
     * Sprint 4 TP2.3 (removing a service with included parts, per-part choice): when given, exactly these ids (among
     * the removed line and its included parts) return their `stockedQuantity`; `returnToStock` is then ignored.
     */
    returnLineIds: z.array(IdParam).max(50).optional(),
  })
  .strict();
export type RemoveTicketItemInput = z.input<typeof RemoveTicketItemInput>;
export const RemoveTicketItemQuery = z.object({
  withIncluded: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((v) => v === undefined || v === true || v === 'true' || v === '1'),
});
export type RemoveTicketItemQuery = z.infer<typeof RemoveTicketItemQuery>;

/**
 * POST /api/tickets/:id/items/from-estimate · body `{ itemsVersion }` · permission `tickets.edit`
 * → 201 `TicketItemsResponse`. LI5.4 "Turn estimate into a line": one CUSTOM line "Repair estimate", quantity 1, at
 * `estimateMinor`, SERVICES class with the shop's default services rate. `estimateMinor` is kept as history
 * ("Original estimate $120") and becomes read-only: PATCH /api/tickets/:id with `estimate` while lines exist → 409
 * ESTIMATE_NOT_CONVERTIBLE. Errors: 409 ESTIMATE_NOT_CONVERTIBLE (no estimate, or lines already exist), 409 TICKET_CLOSED,
 * 409 STALE_RECORD, 409 TAX_RATE_MISSING.
 */
export const FromEstimateInput = z.object({ itemsVersion: RecordVersion }).strict();
export type FromEstimateInput = z.infer<typeof FromEstimateInput>;
export const ESTIMATE_LINE_DESCRIPTION = 'Repair estimate';

// ---------- Quote revisions & decisions ----------

/** EXPIRED is derived at read time (`revisionState`) and stored when a decision is attempted after expiry. */
export const QuoteRevisionState = z.enum(['PENDING', 'APPROVED', 'DECLINED', 'SUPERSEDED', 'EXPIRED']);
export type QuoteRevisionState = z.infer<typeof QuoteRevisionState>;

/** How the quote link reached the customer. COPIED = "Copy link only"; NONE = recorded at the counter. */
export const QuoteSentVia = z.enum(['SMS', 'WHATSAPP', 'EMAIL', 'COPIED', 'NONE']);
export type QuoteSentVia = z.infer<typeof QuoteSentVia>;

export const QuoteDecisionValue = z.enum(['APPROVED', 'DECLINED']);
export type QuoteDecisionValue = z.infer<typeof QuoteDecisionValue>;
/** LINK = the customer on the public page; PHONE / IN_PERSON = recorded by staff (QA3). */
export const QuoteDecisionChannel = z.enum(['LINK', 'PHONE', 'IN_PERSON']);
export type QuoteDecisionChannel = z.infer<typeof QuoteDecisionChannel>;
/** Channel of the message that delivered the link, when known (QA2.3). */
export const QuoteDecisionVia = z.enum(['SMS', 'WHATSAPP', 'EMAIL', 'PRINT', 'COPIED']);
export type QuoteDecisionVia = z.infer<typeof QuoteDecisionVia>;

export const DEFAULT_QUOTE_VALIDITY_DAYS = 14;

/** Pure: effective state at `now`. A PENDING revision past `expiresAt`, or on a closed ticket, can't be decided. */
export function revisionState(rev: { state: QuoteRevisionState; expiresAt: string | Date }, now: Date): QuoteRevisionState {
  if (rev.state !== 'PENDING') return rev.state;
  const exp = typeof rev.expiresAt === 'string' ? Date.parse(rev.expiresAt) : rev.expiresAt.getTime();
  return exp <= now.getTime() ? 'EXPIRED' : 'PENDING';
}

/** True when a decision may be recorded now (else 409 QUOTE_NOT_PENDING). */
export function canDecideRevision(rev: { state: QuoteRevisionState; expiresAt: string | Date }, ticket: { statusCategory: StatusCategory }, now: Date): boolean {
  return ticket.statusCategory !== 'CLOSED' && revisionState(rev, now) === 'PENDING';
}

/** Snapshot line inside a revision (immutable; what the customer approves). */
export const QuoteLineSnapshot = TicketItem.pick({
  id: true,
  kind: true,
  parentItemId: true,
  chargeMode: true,
  description: true,
  quantity: true,
  listUnitPriceMinor: true,
  unitPriceMinor: true,
  discountMinor: true,
  discountPercentBp: true,
  taxClass: true,
  taxRateName: true,
  rateMilliPct: true,
  grossMinor: true,
  netMinor: true,
  taxMinor: true,
  totalMinor: true,
  warrantyDays: true,
});
export type QuoteLineSnapshot = z.infer<typeof QuoteLineSnapshot>;

/**
 * Deterministic fingerprint of what the customer sees on each line, in order. QA4: a revision is out of date when
 * the current lines' fingerprint differs from its snapshot's (any line or total changed).
 */
export function quoteLinesFingerprint(lines: readonly Pick<QuoteLineSnapshot, 'description' | 'quantity' | 'unitPriceMinor' | 'discountMinor' | 'taxRateName' | 'rateMilliPct' | 'totalMinor' | 'kind' | 'chargeMode'>[]): string {
  return JSON.stringify(
    lines.map((l) => [l.kind, l.chargeMode, l.description, l.quantity, l.unitPriceMinor, l.discountMinor, l.taxRateName, l.rateMilliPct, l.totalMinor]),
  );
}

export const QuoteDecision = z.object({
  id: z.string(),
  revisionId: z.string(),
  decision: QuoteDecisionValue,
  channel: QuoteDecisionChannel,
  via: QuoteDecisionVia.nullable(),
  /** Typed name (LINK) or the staff-entered signer (IN_PERSON). */
  signerName: z.string().nullable(),
  /** Decline reason (LINK) or the staff note (PHONE / IN_PERSON). */
  reason: z.string().nullable(),
  /** Staff view only; erased with the customer (B17). Never on the public page. */
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  signatureAttachmentId: z.string().nullable(),
  recordedBy: UserRef.nullable(),
  createdAt: IsoDateTime,
});
export type QuoteDecision = z.infer<typeof QuoteDecision>;

/** An immutable quote revision ("Q2"). */
export const QuoteRevision = z.object({
  id: z.string(),
  number: z.number().int().min(1),
  /** "Q2" */
  label: z.string(),
  /** Effective state at the server's now (`revisionState`). */
  state: QuoteRevisionState,
  lines: z.array(QuoteLineSnapshot),
  totals: QuoteTotals,
  termsVersion: z.object({ id: z.string(), number: z.number().int() }).nullable(),
  sentVia: QuoteSentVia.nullable(),
  /** When the message was handed over / the link copied; null for revisions recorded at the counter (NONE). */
  sentAt: IsoDateTime.nullable(),
  messageId: z.string().nullable(),
  expiresAt: IsoDateTime,
  decision: QuoteDecision.nullable(),
  createdBy: UserRef.nullable(),
  createdAt: IsoDateTime,
});
export type QuoteRevision = z.infer<typeof QuoteRevision>;

export function quoteRevisionLabel(n: number): string {
  return `Q${n}`;
}

/**
 * Quote panel state (`TicketDetail.quote`, screen spec §15.1): the lines and totals AS STORED BY THE API (the web
 * renders these; it never recomputes them), the latest revision, and QA4 "out of date" computed server-side
 * (`quoteLinesFingerprint`): "Changed since Q2 was {sent|approved} ({outOfDateFromTotalMinor} → {total})".
 * Tax rows use `taxMinor` (the screen spec's `amountMinor`).
 */
export const QuoteSummary = z.object({
  source: QuoteSource,
  itemsVersion: RecordVersion,
  items: z.array(TicketItem),
  /** null when there are no lines. */
  totals: QuoteTotals.nullable(),
  /** Line total, estimate or null (`quoteTotalMinor`), in the ticket currency. */
  total: Money.nullable(),
  /** "Original estimate $120" once lines exist; read-only then. */
  estimate: Money.nullable(),
  /** `{ id, number, label, state, sentVia, sentAt, totals, expiresAt, decision, … }`. */
  latestRevision: QuoteRevision.omit({ lines: true }).nullable(),
  isOutOfDate: z.boolean(),
  /** Whether the out-of-date revision had been sent or approved; null when up to date. */
  outOfDateSince: z.enum(['sent', 'approved']).nullable(),
  /** The out-of-date revision's total; null when up to date. */
  outOfDateFromTotalMinor: z.number().int().nullable(),
  /** "Quote declined" badge (cleared by a newer revision). */
  declinedAt: IsoDateTime.nullable(),
  /**
   * Sprint 4 TP4 / screen spec G23 (cost: only with `inventory.view_cost`, absent otherwise): "Parts cost $84.00 ·
   * Margin $45.00 (35%)", `ticketMargin` over the lines. Absent when there are no lines.
   */
  margin: QuoteMargin.optional(),
});
export type QuoteSummary = z.infer<typeof QuoteSummary>;

/**
 * GET /api/tickets/:id/items · permission `tickets.view` → 200 `TicketItemsResponse` (also the response of every line
 * write). Lines by `position`; `totals` = `computeTicketTotals(items)`.
 * `canEdit` = `canEditLines` for this viewer and ticket; `canDiscount` = viewer has `pos.discount`;
 * `canSeeCost` = `inventory.view_cost` (cost hints are fetched from /api/products).
 */
export const TicketItemsResponse = z.object({
  ticketId: z.string(),
  itemsVersion: RecordVersion,
  currency: CurrencyCode,
  /** Ticket snapshot (B7). */
  pricesIncludeTax: z.boolean(),
  items: z.array(TicketItem),
  totals: QuoteTotals,
  quote: QuoteSummary,
  canEdit: z.boolean(),
  canDiscount: z.boolean(),
  /** Parts linked to an added service that were archived and skipped (only on the add response). */
  skippedParts: z.array(z.object({ productId: z.string(), name: z.string() })).optional(),
  /** Sprint 4: stock notes of this write (STOCK_NEGATIVE toast "stock is now −1. Order more?"); write responses only. */
  warnings: z.array(StockWarning).optional(),
});
export type TicketItemsResponse = z.infer<typeof TicketItemsResponse>;

/**
 * GET /api/tickets/:id/quote/revisions · permission `tickets.view` → 200 `{ items: QuoteRevision[] }`, newest first,
 * with snapshots (Revisions dialog).
 */
export const QuoteRevisionListResponse = z.object({ items: z.array(QuoteRevision) });
export type QuoteRevisionListResponse = z.infer<typeof QuoteRevisionListResponse>;

/** Message channels a quote can be sent through (see messaging.ts `MessageChannel`). */
export const QuoteSendChannel = z.enum(['SMS', 'WHATSAPP', 'EMAIL']);
export type QuoteSendChannel = z.infer<typeof QuoteSendChannel>;

/**
 * POST /api/tickets/:id/quote/send · permission `tickets.edit` → 201 `SendQuoteResponse`.
 * Needs `source = lines` and total > 0 (409 QUOTE_EMPTY "Nothing to approve"; the dialog offers "Turn estimate into
 * a line"). Creates revision n+1 (snapshot of lines, totals, currency, pricesIncludeTax, current terms version,
 * `expiresAt` = now + `quoteValidityDays`), supersedes any PENDING revision, clears `quoteDeclinedAt`, creates the
 * public link if needed, plans a "Quote ready" message (`quote_ready` template with `{{links.approval}}`) through
 * `channel` (default: first of `pickChannels`) unless `copyOnly`, and moves the ticket per `quoteStatusTarget`
 * (system status change "quote sent"; the status message of that change is SKIPPED (superseded), NT1.6).
 * Timeline `approval_requested`. `itemsVersion` must match (409 STALE_RECORD) so the customer approves what staff saw.
 * Errors: 400 VALIDATION_FAILED, 403, 404, 409 TICKET_CLOSED, 409 QUOTE_EMPTY, 409 STALE_RECORD,
 * 409 CHANNEL_NOT_AVAILABLE / CUSTOMER_OPTED_OUT / NO_CONTACT_ADDRESS (explicit `channel` not usable),
 * 409 SMS_QUOTA_EXCEEDED, 409 OUTSIDE_WHATSAPP_WINDOW (never for templates; listed for completeness).
 */
export const SendQuoteInput = z
  .object({
    itemsVersion: RecordVersion,
    channel: QuoteSendChannel.optional(),
    /** "Copy link only": no message; `sentVia = COPIED`, the response carries the link. */
    copyOnly: z.boolean().default(false),
    /** Manual send in quiet hours (§6.8.3): send now (`quietHoursOverride`) or at the end of quiet hours. */
    sendAt: z.enum(['now', 'quiet_end']).default('quiet_end'),
  })
  .strict()
  .refine((v) => !(v.copyOnly && v.channel), { path: ['channel'], message: 'Choose a channel or Copy link only' });
export type SendQuoteInput = z.input<typeof SendQuoteInput>;

export const SendQuoteResponse = z.object({
  revision: QuoteRevision,
  /** The planned message (messaging.ts `TicketMessage`), null for copy-only. Typed loosely to avoid a module cycle. */
  messageId: z.string().nullable(),
  /** `publicStatusUrl(app, token, { quote: true, revisionNumber })` → `/s/{token}?q={n}#quote` (R8), for Copy link. */
  approvalUrl: z.string().url(),
  /** Status the ticket moved to, null if unchanged. */
  movedToStatusId: z.string().nullable(),
  items: TicketItemsResponse,
});
export type SendQuoteResponse = z.infer<typeof SendQuoteResponse>;

/**
 * POST /api/tickets/:id/quote/decision · permission `tickets.edit` → 201 `RecordDecisionResponse` (QA3).
 * Records a phone / in-person decision for `revisionId`, or — when omitted — first creates a revision from the current
 * lines (`sentVia = NONE`, no message). Note 3–200 required. `signature` (IN_PERSON only) = a staged signature upload
 * (`POST /api/attachments/staged`, purpose SIGNATURE) stored with context QUOTE and the revision's terms version. Applies the status rule
 * (`quoteStatusTarget`), timeline `approval_decided`, audit `quote.decision_recorded`. No IP/UA stored.
 * Errors: 400, 403, 404, 409 QUOTE_NOT_PENDING (decided, superseded, expired, ticket closed), 409 QUOTE_EMPTY,
 * 409 STALE_RECORD (`itemsVersion`, only when creating a revision), 410 UPLOAD_EXPIRED.
 */
export const RecordQuoteDecisionInput = z
  .object({
    revisionId: IdParam.optional(),
    itemsVersion: RecordVersion.optional(),
    decision: QuoteDecisionValue,
    channel: z.enum(['PHONE', 'IN_PERSON']),
    note: z.string().trim().min(3, 'Use at least 3 characters').max(200, 'Use 200 characters or fewer'),
    signature: z.object({ stagedId: IdParam, signerName: z.string().trim().min(1).max(80) }).strict().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!v.revisionId && v.itemsVersion === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['itemsVersion'], message: 'Send itemsVersion to record a decision on the current lines' });
    }
    if (v.signature && v.channel !== 'IN_PERSON') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signature'], message: 'A signature can be captured in person only' });
    }
  });
export type RecordQuoteDecisionInput = z.input<typeof RecordQuoteDecisionInput>;

export const RecordDecisionResponse = z.object({ revision: QuoteRevision, movedToStatusId: z.string().nullable(), items: TicketItemsResponse });
export type RecordDecisionResponse = z.infer<typeof RecordDecisionResponse>;

// ---------- Quote & signature settings (Settings → Tickets) ----------

/** `OFF | OPTIONAL | REQUIRED`. Intake default OPTIONAL, pickup default OFF (B35). */
export const SignatureMode = z.enum(['OFF', 'OPTIONAL', 'REQUIRED']);
export type SignatureMode = z.infer<typeof SignatureMode>;

/**
 * GET /api/shop/quote-settings · permission `settings.view` → 200 `QuoteSettings`.
 * Stored on ShopTicketSettings; a separate endpoint so the Sprint 2 ticket-settings contract stays unchanged.
 * Status targets are null = "Don't change status"; a hidden target reads as null (with `hiddenTargetWarning`).
 */
export const QuoteSettings = z.object({
  quoteValidityDays: z.number().int().min(1).max(90),
  quoteSentStatusId: z.string().nullable(),
  quoteApprovedStatusId: z.string().nullable(),
  quoteDeclinedStatusId: z.string().nullable(),
  intakeSignature: SignatureMode,
  pickupSignature: SignatureMode,
  /** A target status was hidden and fell back to "Don't change status". */
  hiddenTargetWarning: z.boolean(),
  updatedAt: IsoDateTime,
});
export type QuoteSettings = z.infer<typeof QuoteSettings>;

/**
 * PATCH /api/shop/quote-settings · permission `settings.manage` → 200 `QuoteSettings`. Partial.
 * Target statuses must be non-closed and not hidden (400 VALIDATION_FAILED at the field). Audits
 * `shop.ticket_settings_updated` (changed fields before/after).
 */
export const UpdateQuoteSettingsInput = z
  .object({
    quoteValidityDays: z.number().int().min(1, 'Use 1 day or more').max(90, 'Use 90 days or fewer').optional(),
    quoteSentStatusId: IdParam.nullable().optional(),
    quoteApprovedStatusId: IdParam.nullable().optional(),
    quoteDeclinedStatusId: IdParam.nullable().optional(),
    intakeSignature: SignatureMode.optional(),
    pickupSignature: SignatureMode.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Change at least one setting');
export type UpdateQuoteSettingsInput = z.infer<typeof UpdateQuoteSettingsInput>;

/**
 * Pure status rule for quote events (QA1.4, QA2.4):
 * - `sent`: OPEN/WAITING tickets move to `quoteSentStatusId` (READY is never moved).
 * - `approved` / `declined`: only if the ticket is STILL in `quoteSentStatusId`, move to the approved/declined target;
 *   otherwise null (approved → banner "Quote approved while ticket was in {status}").
 * Returns the target status id, or null for "don't change". Never returns the current status.
 */
export function quoteStatusTarget(
  event: 'sent' | 'approved' | 'declined',
  ticket: { statusId: string; statusCategory: StatusCategory },
  settings: Pick<QuoteSettings, 'quoteSentStatusId' | 'quoteApprovedStatusId' | 'quoteDeclinedStatusId'>,
): string | null {
  let target: string | null = null;
  if (event === 'sent') {
    if (ticket.statusCategory === 'OPEN' || ticket.statusCategory === 'WAITING') target = settings.quoteSentStatusId;
  } else if (settings.quoteSentStatusId !== null && ticket.statusId === settings.quoteSentStatusId) {
    target = event === 'approved' ? settings.quoteApprovedStatusId : settings.quoteDeclinedStatusId;
  }
  return target && target !== ticket.statusId ? target : null;
}

export const QUOTE_PATHS = {
  items: '/api/tickets/:id/items',
  item: '/api/tickets/:id/items/:itemId',
  fromEstimate: '/api/tickets/:id/items/from-estimate',
  send: '/api/tickets/:id/quote/send',
  sendPreview: '/api/tickets/:id/quote/send-preview',
  decision: '/api/tickets/:id/quote/decision',
  revisions: '/api/tickets/:id/quote/revisions',
  settings: '/api/shop/quote-settings',
} as const;

/** Query of `GET /api/tickets/:id/quote/send-preview` (dialog preview; see messaging.ts `QuoteSendPreview`). */
export const QuoteSendPreviewQuery = z.object({ channel: QuoteSendChannel.optional() });
export type QuoteSendPreviewQuery = z.infer<typeof QuoteSendPreviewQuery>;
