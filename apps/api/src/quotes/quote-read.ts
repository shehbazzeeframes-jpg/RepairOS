/**
 * Read side of ticket lines and quotes (Sprint 3 §2): contract DTOs built from the STORED line amounts (the engine
 * ran when they were written), totals via contracts `computeTicketTotals`, and QA4 "out of date".
 */
import {
  computeTicketTotals,
  withGrossSubtotal,
  type CurrencyCode,
  type PartChargeMode,
  type PriceChangeReason,
  type QuoteDecision as QuoteDecisionDto,
  quoteLinesFingerprint,
  type QuoteLineSnapshot,
  type QuoteRevision as QuoteRevisionDto,
  type QuoteRevisionState,
  type QuoteSentVia,
  quoteRevisionLabel,
  quoteSource,
  type QuoteSummary,
  type QuoteTotals,
  quoteTotalMinor,
  revisionState,
  type TaxClass,
  type TicketItem as TicketItemDto,
  type TicketItemKind,
  hasPermission,
  ticketMargin,
  type UserRef,
} from '@repairos/contracts';
import type { QuoteDecision, QuoteRevision, ScopedTx, Ticket, TicketItem } from '@repairos/db';
import { userRefs } from '../repair/read';

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

export const ITEM_ORDER = [{ position: 'asc' as const }, { createdAt: 'asc' as const }, { id: 'asc' as const }];

/** Who reads the lines: `unitCostMinor` and `quote.margin` only with `inventory.view_cost` (absent otherwise). */
export interface LineViewer {
  canViewCost: boolean;
  /** Sprint 5: tender details (method, last 4, who) on the ticket Payment card need `pos.sell`. */
  canSell?: boolean;
}

export const lineViewer = (actor: { role: Parameters<typeof hasPermission>[0] }): LineViewer => ({
  canViewCost: hasPermission(actor.role, 'inventory.view_cost'),
  canSell: hasPermission(actor.role, 'pos.sell'),
});

/** Sprint 4 read extras: on-hand of each line's product (`null` when the product is not tracked). */
export interface LineExtras {
  onHand: Map<string, number | null>;
  canViewCost: boolean;
}

export async function lineExtras(tx: ScopedTx, items: readonly TicketItem[], viewer: LineViewer | undefined): Promise<LineExtras> {
  const ids = [...new Set(items.map((i) => i.productId).filter((x): x is string => !!x))];
  const onHand = new Map<string, number | null>();
  if (ids.length) {
    const rows = await tx.$queryRaw<{ id: string; trackStock: boolean; onHand: number | null }[]>`
      SELECT p."id", p."trackStock", sl."onHand"
        FROM "products" p
        LEFT JOIN "locations" loc ON loc."shopId" = p."shopId" AND loc."isPrimary"
        LEFT JOIN "stock_levels" sl ON sl."shopId" = p."shopId" AND sl."productId" = p."id" AND sl."locationId" = loc."id"
       WHERE p."shopId" = app_current_shop_id() AND p."id" = ANY(${ids}::text[])`;
    for (const r of rows) onHand.set(r.id, r.trackStock ? Number(r.onHand ?? 0) : null);
  }
  return { onHand, canViewCost: viewer?.canViewCost ?? false };
}

export function itemDto(i: TicketItem, users: Map<string, UserRef>, extras?: LineExtras): TicketItemDto {
  const productOnHand = i.productId && extras ? { productOnHand: extras.onHand.get(i.productId) ?? null } : {};
  return {
    id: i.id,
    position: i.position,
    kind: i.kind as TicketItemKind,
    serviceId: i.serviceId,
    productId: i.productId,
    parentItemId: i.parentItemId,
    chargeMode: (i.chargeMode as PartChargeMode | null) ?? null,
    description: i.description,
    quantity: i.quantity,
    listUnitPriceMinor: i.listUnitPriceMinor,
    unitPriceMinor: i.unitPriceMinor,
    priceOverride: i.priceOverrideReason ? { reason: i.priceOverrideReason as PriceChangeReason, note: i.priceOverrideNote } : null,
    discountMinor: i.discountMinor,
    discountPercentBp: i.discountPercentBp,
    discountReason: i.discountReason ? { reason: i.discountReason as PriceChangeReason, note: i.discountNote } : null,
    taxClass: i.taxClass as TaxClass,
    taxRateId: i.taxRateId,
    taxRateName: i.taxRateName,
    rateMilliPct: i.rateMilliPct,
    grossMinor: i.grossMinor,
    netMinor: i.netMinor,
    taxMinor: i.taxMinor,
    totalMinor: i.totalMinor,
    warrantyDays: i.warrantyDays,
    warrantyClaim: i.warrantyClaim,
    stockState: i.stockState,
    // Sprint 4: what the line holds out of stock; the cost snapshot only for cost roles (absent, not null, otherwise).
    stock: { state: i.stockState, stockedQuantity: i.stockedQuantity, ...productOnHand },
    ...(extras?.canViewCost && i.productId ? { unitCostMinor: i.unitCostMinor } : {}),
    createdBy: i.createdByUserId ? (users.get(i.createdByUserId) ?? null) : null,
    createdAt: iso(i.createdAt),
    updatedAt: iso(i.updatedAt),
  };
}

export function snapshotLine(i: TicketItemDto | TicketItem): QuoteLineSnapshot {
  return {
    id: i.id,
    kind: i.kind as TicketItemKind,
    parentItemId: i.parentItemId,
    chargeMode: (i.chargeMode as PartChargeMode | null) ?? null,
    description: i.description,
    quantity: i.quantity,
    listUnitPriceMinor: i.listUnitPriceMinor,
    unitPriceMinor: i.unitPriceMinor,
    discountMinor: i.discountMinor,
    discountPercentBp: i.discountPercentBp,
    taxClass: i.taxClass as TaxClass,
    taxRateName: i.taxRateName,
    rateMilliPct: i.rateMilliPct,
    grossMinor: i.grossMinor,
    netMinor: i.netMinor,
    taxMinor: i.taxMinor,
    totalMinor: i.totalMinor,
    warrantyDays: i.warrantyDays,
  };
}

/** Totals block of a set of stored lines (contracts `computeTicketTotals`). */
export function totalsOf(
  items: readonly Pick<TicketItem, 'grossMinor' | 'netMinor' | 'taxMinor' | 'totalMinor' | 'discountMinor' | 'taxClass' | 'taxRateName' | 'rateMilliPct'>[],
  currency: CurrencyCode,
  pricesIncludeTax: boolean,
): QuoteTotals {
  const t = computeTicketTotals(items.map((i) => ({ ...i, taxClass: i.taxClass as TaxClass })));
  return { currency, pricesIncludeTax, ...t };
}

interface Snapshot {
  lines: QuoteLineSnapshot[];
  totals: QuoteTotals;
}

export function revisionDto(
  r: QuoteRevision,
  decision: QuoteDecision | null,
  termsNumber: Map<string, number>,
  users: Map<string, UserRef>,
  now: Date,
): QuoteRevisionDto {
  const snap = r.snapshot as unknown as Snapshot;
  return {
    id: r.id,
    number: r.number,
    label: quoteRevisionLabel(r.number),
    state: revisionState({ state: r.state as QuoteRevisionState, expiresAt: r.expiresAt }, now),
    lines: snap.lines,
    totals: withGrossSubtotal(snap.totals, snap.lines),
    termsVersion: r.termsVersionId ? { id: r.termsVersionId, number: termsNumber.get(r.termsVersionId) ?? 0 } : null,
    sentVia: (r.sentVia as QuoteSentVia | null) ?? null,
    sentAt: isoOrNull(r.sentAt),
    messageId: r.messageId,
    expiresAt: iso(r.expiresAt),
    decision: decision ? decisionDto(decision, users) : null,
    createdBy: r.createdByUserId ? (users.get(r.createdByUserId) ?? null) : null,
    createdAt: iso(r.createdAt),
  };
}

export function decisionDto(d: QuoteDecision, users: Map<string, UserRef>): QuoteDecisionDto {
  return {
    id: d.id,
    revisionId: d.revisionId,
    decision: d.decision as QuoteDecisionDto['decision'],
    channel: d.channel as QuoteDecisionDto['channel'],
    via: (d.via as QuoteDecisionDto['via']) ?? null,
    signerName: d.signerName,
    reason: d.reason,
    ip: d.ip,
    userAgent: d.userAgent,
    signatureAttachmentId: d.signatureAttachmentId,
    recordedBy: d.recordedByUserId ? (users.get(d.recordedByUserId) ?? null) : null,
    createdAt: iso(d.createdAt),
  };
}

/** Revisions of a ticket, newest first, with their decisions, as DTOs. */
export async function revisionDtos(tx: ScopedTx, ticketId: string, now: Date, opts: { latestOnly?: boolean } = {}): Promise<QuoteRevisionDto[]> {
  const revs = await tx.quoteRevision.findMany({ where: { ticketId }, orderBy: { number: 'desc' }, ...(opts.latestOnly ? { take: 1 } : {}) });
  if (revs.length === 0) return [];
  const [decisions, terms] = await Promise.all([
    tx.quoteDecision.findMany({ where: { revisionId: { in: revs.map((r) => r.id) } } }),
    tx.termsVersion.findMany({ where: { id: { in: revs.map((r) => r.termsVersionId).filter((x): x is string => !!x) } }, select: { id: true, number: true } }),
  ]);
  const users = await userRefs(tx, [...revs.map((r) => r.createdByUserId), ...decisions.map((d) => d.recordedByUserId)]);
  const decisionBy = new Map(decisions.map((d) => [d.revisionId, d]));
  const termsBy = new Map(terms.map((t) => [t.id, t.number]));
  return revs.map((r) => revisionDto(r, decisionBy.get(r.id) ?? null, termsBy, users, now));
}

/** Contract `QuoteSummary` (TicketDetail.quote and the items response). */
export async function quoteSummary(
  tx: ScopedTx,
  t: Pick<Ticket, 'id' | 'currency' | 'pricesIncludeTax' | 'itemsVersion' | 'estimateMinor' | 'quoteDeclinedAt'>,
  items: TicketItem[],
  now: Date,
  viewer?: LineViewer,
): Promise<QuoteSummary> {
  const users = await userRefs(tx, items.map((i) => i.createdByUserId));
  const extras = await lineExtras(tx, items, viewer);
  const dtos = items.map((i) => itemDto(i, users, extras));
  const [latest] = await revisionDtos(tx, t.id, now, { latestOnly: true });
  const totals = items.length ? totalsOf(items, t.currency, t.pricesIncludeTax) : null;
  const total = quoteTotalMinor({ lineCount: items.length, linesTotalMinor: totals?.totalMinor ?? 0, estimateMinor: t.estimateMinor });
  let isOutOfDate = false;
  let outOfDateSince: 'sent' | 'approved' | null = null;
  let outOfDateFromTotalMinor: number | null = null;
  if (latest && ['PENDING', 'EXPIRED', 'APPROVED'].includes(latest.state)) {
    const current = quoteLinesFingerprint(dtos);
    if (current !== quoteLinesFingerprint(latest.lines)) {
      isOutOfDate = true;
      outOfDateSince = latest.state === 'APPROVED' ? 'approved' : 'sent';
      outOfDateFromTotalMinor = latest.totals.totalMinor;
    }
  }
  const { lines: _lines, ...latestRevision } = latest ?? { lines: [] };
  return {
    source: quoteSource({ lineCount: items.length, estimateMinor: t.estimateMinor }),
    itemsVersion: t.itemsVersion,
    items: dtos,
    totals,
    total: total === null ? null : { amountMinor: total, currency: t.currency },
    estimate: t.estimateMinor === null ? null : { amountMinor: t.estimateMinor, currency: t.currency },
    latestRevision: latest ? (latestRevision as QuoteSummary['latestRevision']) : null,
    isOutOfDate,
    outOfDateSince,
    outOfDateFromTotalMinor,
    declinedAt: isoOrNull(t.quoteDeclinedAt),
    // TP4.1: margin for cost roles only (absent otherwise).
    ...(extras.canViewCost && items.length
      ? { margin: ticketMargin(items.map((i) => ({ netMinor: i.netMinor, quantity: i.quantity, unitCostMinor: i.unitCostMinor, isPart: i.kind === 'PART' }))) }
      : {}),
  };
}

/** Lines of a ticket in order. */
export function ticketItems(tx: ScopedTx, ticketId: string): Promise<TicketItem[]> {
  return tx.ticketItem.findMany({ where: { ticketId }, orderBy: ITEM_ORDER });
}
