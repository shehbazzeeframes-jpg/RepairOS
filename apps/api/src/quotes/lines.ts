/**
 * Ticket line arithmetic and inserts (Sprint 3 §2.1, LI1–LI3, B3–B8): every amount comes from contracts
 * `computeLine` and is stored as returned; tax rates are snapshotted with `pickLineRate`. Used by the Quote panel
 * routes and by check-in (`CreateTicketInput.items`). Callers hold the ticket row lock (lock order level 4/4b).
 */
import {
  canEditLines,
  computeLine,
  type CurrencyCode,
  type DiscountInput,
  type EngineOptions,
  lineInputProblem,
  lineLimitProblem,
  type LineAmounts,
  MAX_LINE_QUANTITY,
  MAX_TICKET_LINES,
  pickLineRate,
  type PriceChangeReason,
  type PriceOverrideInput,
  TAX_CLASS_LABELS,
  type TaxClass,
  ticketTotalProblem,
  type StatusCategory,
  type StockWarning,
  type TicketItemSource,
} from '@repairos/contracts';
import type { ScopedTx, Ticket, TicketItem } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { ApiException, apiError, notFound, validationFailed } from '../common/errors';
import { applyTicketStock, preventNegativeStock, requireUseParts, type TicketStockMove } from '../inventory/ticket-stock';

export type ParsedSource = ReturnType<typeof import('@repairos/contracts').TicketItemSource.parse>;
type ParsedDiscount = { amountMinor?: number; percentBp?: number; reason: { code: PriceChangeReason; note: string | null } };
type ParsedOverride = { unitPriceMinor: number; reason: { code: PriceChangeReason; note: string | null } };
export type { DiscountInput, PriceOverrideInput, TicketItemSource };

export interface LineContext {
  shopId: string;
  actor: Actor;
  ticket: Pick<Ticket, 'id' | 'currency' | 'pricesIncludeTax'>;
  rates: Awaited<ReturnType<ScopedTx['taxRate']['findMany']>>;
  now: Date;
}

export const engineOf = (t: Pick<Ticket, 'currency' | 'pricesIncludeTax'>): EngineOptions => ({ currency: t.currency as CurrencyCode, pricesIncludeTax: t.pricesIncludeTax });

export async function lineContext(tx: ScopedTx, actor: Actor, ticket: LineContext['ticket'], now = new Date()): Promise<LineContext> {
  return { shopId: actor.shopId, actor, ticket, rates: await tx.taxRate.findMany(), now };
}

/** 409 TAX_RATE_MISSING when the class has no default (impossible by D1). */
export function rateFor(ctx: LineContext, taxClass: TaxClass, overrideRateId?: string | null) {
  const r = pickLineRate(taxClass, ctx.rates, overrideRateId);
  if (!r) throw apiError('TAX_RATE_MISSING', { taxClass: TAX_CLASS_LABELS[taxClass].toLowerCase() });
  return r;
}

/** computeLine with the API's validation (400 at `path`). */
export function compute(
  ctx: LineContext,
  line: { quantity: number; unitPriceMinor: number; discountMinor?: number; discountPercentBp?: number; taxClass: TaxClass; rateMilliPct: number },
  path: (string | number)[] = [],
): LineAmounts {
  const opts = engineOf(ctx.ticket);
  const problem = lineInputProblem(line, opts);
  if (problem) throw validationFailed([{ path, message: problem }]);
  const amounts = computeLine(line, opts);
  const limit = lineLimitProblem(amounts);
  if (limit) throw validationFailed([{ path, message: limit }]);
  return amounts;
}

/** Fields of a line row derived from the engine (written on insert and on every change). */
export function amountsData(a: LineAmounts) {
  return { grossMinor: a.grossMinor, discountMinor: a.discountMinor, netMinor: a.netMinor, taxMinor: a.taxMinor, totalMinor: a.totalMinor, rateMilliPct: a.rateMilliPct };
}

export function discountFields(d: ParsedDiscount | null | undefined) {
  if (!d) return { discountMinor: undefined, discountPercentBp: undefined as number | undefined };
  return d.amountMinor !== undefined ? { discountMinor: d.amountMinor, discountPercentBp: undefined } : { discountMinor: undefined, discountPercentBp: d.percentBp };
}

/** 403 FORBIDDEN naming the fields that need `pos.discount` (`linePermissionProblems`; dotted paths). */
export const forbiddenFields = (fields: string[]) =>
  new ApiException(
    403,
    'FORBIDDEN',
    fields.some((f) => f.endsWith('taxClass'))
      ? 'Only an owner or manager can make a line tax-exempt, change a price or give a discount.'
      : 'Only an owner or manager can change a price or give a discount.',
    fields.map((f) => ({ path: f.split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : x)), message: 'Needs pos.discount' })),
  );

const money = (amountMinor: number, currency: string) => ({ amountMinor, currency });

export interface AddResult {
  items: TicketItem[];
  skippedParts: { productId: string; name: string }[];
  /** Sprint 4 (C3): TICKET_USE moves of the new tracked part lines; the caller applies them with `applyLineStock`. */
  stockMoves: TicketStockMove[];
  productNames: Map<string, string>;
}

/**
 * Inserts the lines for one source (a service adds its linked parts, B5). `position` = next free position.
 * Writes `item_added` per line and the override/discount audits. Throws 404 / 409 SERVICE_ARCHIVED /
 * PRODUCT_ARCHIVED / ITEM_LIMIT_REACHED / 400.
 */
export async function addLines(
  tx: ScopedTx,
  ctx: LineContext,
  input: { item: ParsedSource; quantity: number; priceOverride?: ParsedOverride; discount?: ParsedDiscount },
  state: { position: number; count: number },
): Promise<AddResult> {
  const { shopId, ticket, actor } = ctx;
  const planned: Omit<TicketItem, 'id' | 'createdAt' | 'updatedAt' | 'parentItemId'>[] = [];
  const children: { productId: string; name: string; quantity: number; unitPriceMinor: number; taxClass: TaxClass; chargeMode: 'INCLUDED' | 'SEPARATE'; tracked: boolean; costMinor: number | null }[] = [];
  let mainStock: { tracked: boolean; costMinor: number | null } = { tracked: false, costMinor: null };
  const productNames = new Map<string, string>();
  const skippedParts: AddResult['skippedParts'] = [];
  const base = {
    shopId,
    ticketId: ticket.id,
    stockState: 'NOT_TRACKED' as const,
    stockedQuantity: 0,
    unitCostMinor: null as number | null,
    createdByUserId: actor.userId,
    warrantyClaim: false,
    warrantyOfInvoiceLineId: null as string | null,
    warrantyOfTicketItemId: null as string | null,
    priceOverrideReason: null as string | null,
    priceOverrideNote: null as string | null,
    discountReason: null as string | null,
    discountNote: null as string | null,
    discountPercentBp: null as number | null,
    importBatchId: null as string | null,
  };
  const src = input.item;
  let main: { kind: 'SERVICE' | 'PART' | 'CUSTOM'; serviceId: string | null; productId: string | null; description: string; list: number | null; unit: number; taxClass: TaxClass; rateId: string | null; warrantyDays: number | null };
  if (src.kind === 'SERVICE') {
    const s = await tx.service.findFirst({ where: { id: src.serviceId } });
    if (!s) throw notFound('Service not found');
    if (s.archivedAt) throw apiError('SERVICE_ARCHIVED');
    main = { kind: 'SERVICE', serviceId: s.id, productId: null, description: s.name.slice(0, 120), list: s.priceMinor, unit: s.priceMinor, taxClass: s.taxClass as TaxClass, rateId: s.taxRateId, warrantyDays: s.warrantyDays };
    const links = await tx.servicePart.findMany({ where: { serviceId: s.id }, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
    if (links.length) {
      const products = new Map((await tx.product.findMany({ where: { id: { in: links.map((l) => l.productId) } } })).map((p) => [p.id, p]));
      for (const l of links) {
        const p = products.get(l.productId)!;
        if (p.archivedAt) {
          skippedParts.push({ productId: p.id, name: p.name });
          continue;
        }
        // Review L5: a linked part over the line maximum is an error, never silently capped.
        const quantity = l.quantity * input.quantity;
        if (quantity > MAX_LINE_QUANTITY) {
          throw validationFailed([{ path: ['quantity'], message: `${p.name} would need ${quantity} (more than ${MAX_LINE_QUANTITY}). Use a smaller quantity` }]);
        }
        children.push({
          productId: p.id,
          name: p.name,
          quantity,
          unitPriceMinor: l.chargeMode === 'INCLUDED' ? 0 : p.priceMinor,
          taxClass: p.taxClass as TaxClass,
          chargeMode: l.chargeMode,
          tracked: p.trackStock,
          costMinor: p.costMinor,
        });
        productNames.set(p.id, p.name);
      }
    }
  } else if (src.kind === 'PART') {
    const p = await tx.product.findFirst({ where: { id: src.productId } });
    if (!p) throw notFound('Part not found');
    if (p.archivedAt) throw apiError('PRODUCT_ARCHIVED');
    main = { kind: 'PART', serviceId: null, productId: p.id, description: p.name.slice(0, 120), list: p.priceMinor, unit: p.priceMinor, taxClass: p.taxClass as TaxClass, rateId: null, warrantyDays: null };
    mainStock = { tracked: p.trackStock, costMinor: p.costMinor };
    productNames.set(p.id, p.name);
  } else {
    if (src.unitPrice.currency !== ticket.currency) throw validationFailed([{ path: ['item', 'unitPrice', 'currency'], message: `Use ${ticket.currency}` }]);
    main = { kind: 'CUSTOM', serviceId: null, productId: null, description: src.description, list: null, unit: src.unitPrice.amountMinor, taxClass: src.taxClass, rateId: null, warrantyDays: src.warrantyDays || null };
  }
  if (state.count + 1 + children.length > MAX_TICKET_LINES) throw apiError('ITEM_LIMIT_REACHED');

  const unit = input.priceOverride ? input.priceOverride.unitPriceMinor : main.unit;
  const rate = rateFor(ctx, main.taxClass, main.rateId);
  const disc = discountFields(input.discount);
  const amounts = compute(ctx, { quantity: input.quantity, unitPriceMinor: unit, ...stripUndef(disc), taxClass: main.taxClass, rateMilliPct: rate.rateMilliPct }, ['quantity']);
  planned.push({
    ...base,
    position: state.position++,
    kind: main.kind,
    serviceId: main.serviceId,
    productId: main.productId,
    chargeMode: null,
    description: main.description,
    quantity: input.quantity,
    listUnitPriceMinor: main.list,
    unitPriceMinor: unit,
    priceOverrideReason: input.priceOverride ? input.priceOverride.reason.code : null,
    priceOverrideNote: input.priceOverride ? input.priceOverride.reason.note : null,
    discountReason: input.discount ? input.discount.reason.code : null,
    discountNote: input.discount ? input.discount.reason.note : null,
    discountPercentBp: disc.discountPercentBp ?? null,
    taxClass: main.taxClass,
    taxRateId: rate.taxRateId,
    taxRateName: rate.taxRateName,
    // Services snapshot theirs; custom lines carry the optional editor value (WA1.2); parts take the product's later.
    warrantyDays: main.kind === 'PART' ? null : main.warrantyDays,
    // Sprint 4: tracked parts are deducted at once (C3); every product line snapshots the average cost (TP4.1).
    stockState: mainStock.tracked ? 'CONSUMED' : 'NOT_TRACKED',
    stockedQuantity: mainStock.tracked ? input.quantity : 0,
    unitCostMinor: main.productId ? mainStock.costMinor : null,
    ...amountsData(amounts),
  });

  const created: TicketItem[] = [];
  const first = await tx.ticketItem.create({ data: { ...planned[0]!, parentItemId: null } });
  created.push(first);
  for (const c of children) {
    const r = rateFor(ctx, c.taxClass);
    const a = compute(ctx, { quantity: c.quantity, unitPriceMinor: c.unitPriceMinor, taxClass: c.taxClass, rateMilliPct: r.rateMilliPct });
    created.push(
      await tx.ticketItem.create({
        data: {
          ...base,
          position: state.position++,
          kind: 'PART',
          serviceId: null,
          productId: c.productId,
          parentItemId: first.id,
          chargeMode: c.chargeMode,
          description: c.name.slice(0, 120),
          quantity: c.quantity,
          listUnitPriceMinor: c.unitPriceMinor,
          unitPriceMinor: c.unitPriceMinor,
          taxClass: c.taxClass,
          taxRateId: r.taxRateId,
          taxRateName: r.taxRateName,
          warrantyDays: null,
          stockState: c.tracked ? 'CONSUMED' : 'NOT_TRACKED',
          stockedQuantity: c.tracked ? c.quantity : 0,
          unitCostMinor: c.costMinor,
          ...amountsData(a),
        },
      }),
    );
  }
  state.count += created.length;
  const stockMoves: TicketStockMove[] = created
    .filter((it) => it.productId && it.stockState === 'CONSUMED' && it.stockedQuantity > 0)
    .map((it) => ({ itemId: it.id, productId: it.productId!, quantity: -it.stockedQuantity }));

  for (const it of created) {
    await tx.ticketEvent.create({
      data: {
        shopId,
        ticketId: ticket.id,
        actorUserId: actor.userId,
        type: 'item_added',
        data: {
          itemId: it.id,
          kind: it.kind,
          description: it.description,
          quantity: it.quantity,
          total: money(it.totalMinor, ticket.currency),
          parentItemId: it.parentItemId,
          isCustom: it.kind === 'CUSTOM',
          ...(it.stockState === 'CONSUMED' ? { stockDelta: -it.stockedQuantity } : {}),
        },
      },
    });
  }
  if (input.priceOverride) {
    await writeAudit(tx, {
      shopId,
      actorUserId: actor.userId,
      action: 'ticket_item.price_overridden',
      entityId: first.id,
      before: { unitPriceMinor: main.unit },
      after: { ticketId: ticket.id, itemId: first.id, reason: input.priceOverride.reason.code, unitPriceMinor: unit },
    });
  }
  if (input.discount) {
    await writeAudit(tx, {
      shopId,
      actorUserId: actor.userId,
      action: 'ticket_item.discounted',
      entityId: first.id,
      before: { discountMinor: 0 },
      after: { ticketId: ticket.id, itemId: first.id, reason: input.discount.reason.code, discountPercentBp: disc.discountPercentBp ?? null, discountMinor: first.discountMinor },
    });
  }
  return { items: created, skippedParts, stockMoves, productNames };
}

/**
 * Applies the TICKET_USE moves of one or more `addLines` calls in ONE helper call (products/levels are the last
 * locks of the path; one sorted lock pass). "Prevent selling below zero" refuses with 409 INSUFFICIENT_STOCK listing
 * every short part. Returns the STOCK_NEGATIVE warnings.
 */
export async function applyLineStock(tx: ScopedTx, ctx: LineContext, results: readonly AddResult[]): Promise<StockWarning[]> {
  const moves = results.flatMap((r) => r.stockMoves);
  if (moves.length === 0) return [];
  requireUseParts(ctx.actor);
  const names = new Map(results.flatMap((r) => [...r.productNames]));
  const { warnings } = await applyTicketStock(
    tx,
    { shopId: ctx.shopId, userId: ctx.actor.userId, ticketId: ctx.ticket.id, preventNegative: await preventNegativeStock(tx), allowUntracked: false },
    moves,
    names,
  );
  return warnings;
}

export function stripUndef<T extends Record<string, unknown>>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

/**
 * After any line write: recomputes the denormalised quote total (lines, else the estimate), checks the 10,000,000
 * ticket limit, and bumps `itemsVersion` (never the ticket `version`, B13).
 */
export async function finishLineWrite(tx: ScopedTx, ticket: Pick<Ticket, 'id' | 'estimateMinor'>, bump = true): Promise<void> {
  const agg = await tx.ticketItem.aggregate({ where: { ticketId: ticket.id }, _sum: { totalMinor: true }, _count: { _all: true } });
  const total = agg._sum.totalMinor ?? 0;
  const problem = ticketTotalProblem({ totalMinor: total });
  if (problem) throw validationFailed([{ path: [], message: problem }]);
  await tx.ticket.update({
    where: { id: ticket.id },
    data: { quoteTotalMinor: agg._count._all > 0 ? total : ticket.estimateMinor, ...(bump ? { itemsVersion: { increment: 1 } } : {}) },
  });
}

/** Re-throws a 400 with every issue path prefixed (check-in `items[i]`). */
export function prefixIssues(err: unknown, prefix: (string | number)[]): unknown {
  if (err instanceof ApiException && err.code === 'VALIDATION_FAILED' && err.issues) {
    return validationFailed(err.issues.map((i) => ({ ...i, path: [...prefix, ...i.path] })), err.message);
  }
  return err;
}

export const STALE_QUOTE_MESSAGE = 'The quote changed. Reloaded.';
export const staleQuote = () => new ApiException(409, 'STALE_RECORD', STALE_QUOTE_MESSAGE);

export async function nextPosition(tx: ScopedTx, ticketId: string): Promise<{ position: number; count: number }> {
  const agg = await tx.ticketItem.aggregate({ where: { ticketId }, _max: { position: true }, _count: { _all: true } });
  return { position: (agg._max.position ?? -1) + 1, count: agg._count._all };
}

/**
 * The single line-lock check for writes (LI4 + Sprint 5 E27): an active invoice locks the lines (409 TICKET_INVOICED
 * naming the invoice), then a closed ticket (409 TICKET_CLOSED).
 */
export async function assertLinesEditable(tx: ScopedTx, t: Pick<Ticket, 'statusCategory' | 'invoiceId'>): Promise<void> {
  const lock = canEditLines({ statusCategory: t.statusCategory as StatusCategory, hasInvoice: t.invoiceId !== null });
  if (lock.ok) return;
  if (lock.code === 'TICKET_INVOICED') {
    const inv = await tx.invoice.findFirst({ where: { id: t.invoiceId! }, select: { numberDisplay: true } });
    throw apiError('TICKET_INVOICED', { invoice: inv?.numberDisplay ?? '' });
  }
  throw apiError(lock.code);
}
