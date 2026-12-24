/**
 * The sale as the server computes it (CO1–CO4, E3–E5, G6–G9): ticket lines as stored on the tickets, retail lines
 * priced now, the order discount spread over every line (`computeSale`), deposits, stock warnings and problems as
 * data. Shared by `POST /sales/preview` (writes nothing) and checkout (which takes its locks first, then builds the
 * same sale and refuses on any problem).
 */
import {
  accessoriesSummary,
  type AccessoryCode,
  type CartLineInput,
  computeSale,
  type CurrencyCode,
  deviceLabel,
  discountFromPercent,
  formatTicketNumber,
  hasPermission,
  type InvoiceLineKind,
  MAX_SALE_LINES,
  MAX_TICKET_TOTAL_MINOR,
  maskAddress,
  orderDiscountAmount,
  type OrderDiscountInput,
  partWarrantyDays,
  pickLineRate,
  type PartChargeMode,
  type PriceChangeReason,
  type SaleLine,
  type SalePreviewTicket,
  type SaleProblem,
  type SalesPreviewResponse,
  type SaleTotals,
  type TaxClass,
} from '@repairos/contracts';
import type { Customer, ScopedTx, Ticket } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { ApiException, apiError, notFound, validationFailed } from '../common/errors';
import { preventNegativeStock } from '../inventory/ticket-stock';
import type { ShopInfo } from '../repair/read';
import { userRefs } from '../repair/read';
import type { SalesSettingsRow } from './money';
import { depositSummaries } from './sales-read';

type ParsedOrderDiscount = { amountMinor?: number; percentBp?: number; reason: { code: PriceChangeReason; note: string | null } };

export interface CartInput {
  ticketIds: string[];
  lines: CartLineInput[];
  orderDiscount?: OrderDiscountInput | ParsedOrderDiscount;
  customerId?: string | null;
}

/** A line plus what the checkout needs beyond the DTO. */
export interface DraftLine extends SaleLine {
  tracked: boolean;
  costMinor: number | null;
  categoryId: string | null;
  technicianUserId: string | null;
  warrantyClaim: boolean;
  warrantyOfInvoiceLineId: string | null;
}

export interface SaleDraft {
  preview: SalesPreviewResponse;
  lines: DraftLine[];
  tickets: Ticket[];
  pricesIncludeTax: boolean;
  currency: CurrencyCode;
  customer: Customer | null;
  orderDiscount: { amountMinor: number; percentBp: number | null; reason: PriceChangeReason | null; note: string | null };
  totals: SaleTotals;
  /** Net deposits per ticket (DEPOSIT + DEPOSIT_RETURN rows), > 0 only. */
  depositsByTicket: Map<string, number>;
  /** Retail lines with their own discount or price override (audit `invoice.discounted`). */
  discounted: { lines: number; reasons: PriceChangeReason[] };
}

const reasonOf = (r: unknown) => (r && typeof r === 'object' && 'code' in r ? (r as { code: PriceChangeReason; note?: string | null }) : null);

/**
 * `pos.discount` is needed for price overrides, line discounts, the order discount and EXEMPT custom lines (CO1.4,
 * CO3.1, review L4): 403 FORBIDDEN naming the fields.
 */
function requireDiscountPermission(actor: Actor, input: CartInput): void {
  if (hasPermission(actor.role, 'pos.discount')) return;
  const fields: string[] = [];
  input.lines.forEach((l, i) => {
    if ('priceOverride' in l && l.priceOverride) fields.push(`lines.${i}.priceOverride`);
    if (l.discount) fields.push(`lines.${i}.discount`);
    if (l.kind === 'CUSTOM' && l.taxClass === 'EXEMPT') fields.push(`lines.${i}.taxClass`);
  });
  if (input.orderDiscount) fields.push('orderDiscount');
  if (fields.length) {
    throw new ApiException(
      403,
      'FORBIDDEN',
      'Only an owner or manager can change a price or give a discount.',
      fields.map((f) => ({ path: f.split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : x)), message: 'Needs pos.discount' })),
    );
  }
}

export async function buildSale(tx: ScopedTx, actor: Actor, shop: ShopInfo, settings: SalesSettingsRow, input: CartInput): Promise<SaleDraft> {
  requireDiscountPermission(actor, input);
  const problems: SaleProblem[] = [];
  const problem = (p: Omit<SaleProblem, 'ticketId' | 'lineKey'> & { ticketId?: string | null; lineKey?: string | null }) =>
    problems.push({ ticketId: null, lineKey: null, ...p });
  const currency = shop.currency;
  const rates = await tx.taxRate.findMany();

  // ---------- Tickets (CO2, E3, E5) ----------
  const ticketIds = [...new Set(input.ticketIds)];
  const ticketRows = ticketIds.length ? await tx.ticket.findMany({ where: { id: { in: ticketIds } } }) : [];
  const ticketBy = new Map(ticketRows.map((t) => [t.id, t]));
  const tickets = ticketIds.map((id) => ticketBy.get(id)).filter((t): t is Ticket => !!t);
  for (const id of ticketIds) if (!ticketBy.has(id)) problem({ code: 'NOT_FOUND', ticketId: id, message: "This ticket doesn't exist." });
  const label = (t: Ticket) => formatTicketNumber(shop.prefix, t.number);
  const ticketCustomerId = tickets[0]?.customerId ?? null;
  const customerId = ticketCustomerId ?? input.customerId ?? null;
  const pricesIncludeTax = tickets[0]?.pricesIncludeTax ?? shop.pricesIncludeTax;
  const modeText = (incl: boolean) => (incl ? 'including tax' : 'excluding tax');

  const [items, statuses, invoices, depositRows, approved, accessories, devices] = await Promise.all([
    tickets.length ? tx.ticketItem.findMany({ where: { ticketId: { in: ticketIds } }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] }) : [],
    tx.ticketStatus.findMany({ where: { id: { in: tickets.map((t) => t.statusId) } }, select: { id: true, name: true } }),
    tickets.some((t) => t.invoiceId)
      ? tx.invoice.findMany({ where: { id: { in: tickets.map((t) => t.invoiceId).filter((x): x is string => !!x) } }, select: { id: true, numberDisplay: true } })
      : [],
    tickets.length ? tx.payment.findMany({ where: { ticketId: { in: ticketIds }, kind: { in: ['DEPOSIT', 'DEPOSIT_RETURN'] } } }) : [],
    tickets.length ? tx.quoteRevision.findMany({ where: { ticketId: { in: ticketIds }, state: 'APPROVED' }, orderBy: { number: 'desc' } }) : [],
    tickets.length ? tx.ticketAccessory.findMany({ where: { ticketId: { in: ticketIds } }, orderBy: { createdAt: 'asc' } }) : [],
    tickets.length ? tx.device.findMany({ where: { id: { in: tickets.map((t) => t.deviceId) } }, select: { id: true, brand: true, model: true } }) : [],
  ]);
  const statusName = new Map(statuses.map((s) => [s.id, s.name]));
  const invoiceNo = new Map(invoices.map((i) => [i.id, i.numberDisplay]));
  const deviceBy = new Map(devices.map((d) => [d.id, d]));
  const techs = await userRefs(tx, tickets.map((t) => t.assigneeUserId));

  for (const t of tickets) {
    const mine = items.filter((i) => i.ticketId === t.id);
    if (t.invoiceId) {
      const numberDisplay = invoiceNo.get(t.invoiceId) ?? '';
      problem({
        code: 'TICKET_ALREADY_INVOICED',
        ticketId: t.id,
        message: `${label(t)} is already invoiced (${numberDisplay}).`,
        invoice: { id: t.invoiceId, numberDisplay },
      });
    } else if (t.statusCategory !== 'READY') {
      problem({ code: 'TICKET_NOT_READY', ticketId: t.id, message: `${label(t)} isn't ready. Take a deposit instead.` });
    } else if (mine.length === 0) {
      problem({ code: 'TICKET_NO_LINES', ticketId: t.id, message: 'Add the work done first. Turn the estimate into a line if needed.' });
    }
    if (t.customerId !== customerId || (input.customerId && input.customerId !== t.customerId)) {
      problem({ code: 'TICKET_CUSTOMER_MISMATCH', ticketId: t.id, message: `${label(t)} belongs to another customer. Sell it separately.` });
    }
    if (t.pricesIncludeTax !== pricesIncludeTax || (input.lines.length > 0 && t.pricesIncludeTax !== shop.pricesIncludeTax)) {
      problem({ code: 'PRICE_MODE_MISMATCH', ticketId: t.id, message: `This ticket was priced ${modeText(t.pricesIncludeTax)}. Sell the other items separately.` });
    }
  }

  // ---------- Lines ----------
  const drafts: Omit<DraftLine, 'orderDiscountShareMinor' | 'discountMinor' | 'grossMinor' | 'netMinor' | 'taxMinor' | 'totalMinor'>[] = [];
  const productIds = new Set<string>();
  for (const i of items) if (i.productId) productIds.add(i.productId);
  for (const l of input.lines) if (l.kind === 'PRODUCT') productIds.add(l.productId);
  const serviceIds = input.lines.filter((l): l is Extract<CartLineInput, { kind: 'SERVICE' }> => l.kind === 'SERVICE').map((l) => l.serviceId);
  const [products, services, levels] = await Promise.all([
    productIds.size ? tx.product.findMany({ where: { id: { in: [...productIds] } } }) : [],
    serviceIds.length ? tx.service.findMany({ where: { id: { in: serviceIds } } }) : [],
    productIds.size ? tx.stockLevel.groupBy({ by: ['productId'], where: { productId: { in: [...productIds] } }, _sum: { onHand: true } }) : [],
  ]);
  const productBy = new Map(products.map((p) => [p.id, p]));
  const serviceBy = new Map(services.map((s) => [s.id, s]));
  const onHand = new Map(levels.map((l) => [l.productId, l._sum.onHand ?? 0]));

  for (const t of tickets) {
    const mine = items.filter((i) => i.ticketId === t.id);
    const byId = new Map(mine.map((i) => [i.id, i]));
    for (const i of mine) {
      const product = i.productId ? productBy.get(i.productId) : undefined;
      const parent = i.parentItemId ? byId.get(i.parentItemId) : undefined;
      // WA1.2 / E35: service days; included parts follow their service; parts the product's or the shop default.
      const warrantyDays =
        i.warrantyDays ??
        (i.kind === 'PART'
          ? parent && i.chargeMode === 'INCLUDED'
            ? (parent.warrantyDays ?? null)
            : partWarrantyDays(product?.warrantyDays, settings.defaultProductWarrantyDays)
          : null);
      drafts.push({
        key: `t:${i.id}`,
        kind: i.kind as InvoiceLineKind,
        ticketId: t.id,
        ticketItemId: i.id,
        productId: i.productId,
        serviceId: i.serviceId,
        parentKey: i.parentItemId ? `t:${i.parentItemId}` : null,
        chargeMode: (i.chargeMode as PartChargeMode | null) ?? null,
        description: i.description,
        sku: product?.sku ?? null,
        quantity: i.quantity,
        listUnitPriceMinor: i.listUnitPriceMinor,
        unitPriceMinor: i.unitPriceMinor,
        priceOverrideReason: (i.priceOverrideReason as PriceChangeReason | null) ?? null,
        lineDiscountMinor: i.discountMinor,
        lineDiscountPercentBp: i.discountPercentBp,
        lineDiscountReason: (i.discountReason as PriceChangeReason | null) ?? null,
        taxClass: i.taxClass as TaxClass,
        taxRateId: i.taxRateId,
        taxRateName: i.taxRateName,
        rateMilliPct: i.rateMilliPct,
        warrantyDays,
        isCustom: i.kind === 'CUSTOM',
        stock: null,
        // Ticket lines never move stock at checkout (SA1.2); the invoice copies the line's cost.
        tracked: false,
        costMinor: i.unitCostMinor,
        categoryId: product?.categoryId ?? null,
        technicianUserId: t.assigneeUserId,
        warrantyClaim: i.warrantyClaim,
        warrantyOfInvoiceLineId: i.warrantyOfInvoiceLineId,
      });
    }
  }

  input.lines.forEach((l, index) => {
    const key = `c:${index}`;
    const override = 'priceOverride' in l ? l.priceOverride : undefined;
    const rateFor = (taxClass: TaxClass, overrideRateId?: string | null) => {
      const r = pickLineRate(taxClass, rates, overrideRateId);
      if (!r) problem({ code: 'TAX_RATE_MISSING', lineKey: key, message: 'This shop has no default tax rate for this item. Check Settings → Tax.' });
      return r ?? { taxRateId: null, taxRateName: null, rateMilliPct: 0 };
    };
    const lineDiscount = (gross: number) => {
      if (!l.discount) return { amount: 0, bp: null as number | null };
      if (l.discount.amountMinor !== undefined) return { amount: l.discount.amountMinor, bp: null };
      return { amount: discountFromPercent(gross, l.discount.percentBp!, currency), bp: l.discount.percentBp! };
    };
    const base = { ticketId: null, ticketItemId: null, parentKey: null, chargeMode: null, technicianUserId: null, warrantyClaim: false, warrantyOfInvoiceLineId: null };
    if (l.kind === 'PRODUCT') {
      const p = productBy.get(l.productId);
      if (!p) {
        problem({ code: 'NOT_FOUND', lineKey: key, message: "This item doesn't exist." });
        return;
      }
      // Story §3 edge case: an archived product still sells (it is in the customer's hand).
      const unit = override ? override.unitPriceMinor : p.priceMinor;
      const rate = rateFor(p.taxClass as TaxClass);
      const d = lineDiscount(unit * l.quantity);
      drafts.push({
        ...base,
        key,
        kind: p.kind === 'ACCESSORY' ? 'ACCESSORY' : 'PART',
        productId: p.id,
        serviceId: null,
        description: p.name.slice(0, 200),
        sku: p.sku,
        quantity: l.quantity,
        listUnitPriceMinor: p.priceMinor,
        unitPriceMinor: unit,
        priceOverrideReason: override ? reasonOf(override.reason)!.code : null,
        lineDiscountMinor: d.amount,
        lineDiscountPercentBp: d.bp,
        lineDiscountReason: l.discount ? reasonOf(l.discount.reason)!.code : null,
        taxClass: p.taxClass as TaxClass,
        ...rate,
        warrantyDays: partWarrantyDays(p.warrantyDays, settings.defaultProductWarrantyDays),
        isCustom: false,
        stock: { tracked: p.trackStock, onHand: p.trackStock ? (onHand.get(p.id) ?? 0) : null },
        tracked: p.trackStock,
        costMinor: p.costMinor,
        categoryId: p.categoryId,
      });
    } else if (l.kind === 'SERVICE') {
      const s = serviceBy.get(l.serviceId);
      if (!s) {
        problem({ code: 'NOT_FOUND', lineKey: key, message: "This service doesn't exist." });
        return;
      }
      const unit = override ? override.unitPriceMinor : s.priceMinor;
      const rate = rateFor(s.taxClass as TaxClass, s.taxRateId);
      const d = lineDiscount(unit * l.quantity);
      drafts.push({
        ...base,
        key,
        kind: 'SERVICE',
        productId: null,
        serviceId: s.id,
        description: s.name.slice(0, 200),
        sku: null,
        quantity: l.quantity,
        listUnitPriceMinor: s.priceMinor,
        unitPriceMinor: unit,
        priceOverrideReason: override ? reasonOf(override.reason)!.code : null,
        lineDiscountMinor: d.amount,
        lineDiscountPercentBp: d.bp,
        lineDiscountReason: l.discount ? reasonOf(l.discount.reason)!.code : null,
        taxClass: s.taxClass as TaxClass,
        ...rate,
        warrantyDays: s.warrantyDays,
        isCustom: false,
        stock: null,
        tracked: false,
        costMinor: null,
        categoryId: null,
      });
    } else {
      const taxClass = (l.taxClass ?? 'GOODS') as TaxClass;
      const rate = rateFor(taxClass);
      const d = lineDiscount(l.unitPriceMinor * l.quantity);
      drafts.push({
        ...base,
        key,
        kind: 'CUSTOM',
        productId: null,
        serviceId: null,
        description: l.description,
        sku: null,
        quantity: l.quantity,
        listUnitPriceMinor: null,
        unitPriceMinor: l.unitPriceMinor,
        priceOverrideReason: null,
        lineDiscountMinor: d.amount,
        lineDiscountPercentBp: d.bp,
        lineDiscountReason: l.discount ? reasonOf(l.discount.reason)!.code : null,
        taxClass,
        ...rate,
        warrantyDays: l.warrantyDays ?? null,
        isCustom: true,
        stock: null,
        tracked: false,
        costMinor: null,
        categoryId: null,
      });
    }
  });
  if (drafts.length > MAX_SALE_LINES) problem({ code: 'SALE_LINE_LIMIT', message: 'Up to 100 lines per sale.' });

  // ---------- Totals (E4) ----------
  const engine = { pricesIncludeTax, currency };
  const base = drafts.reduce((s, d) => s + Math.max(0, d.unitPriceMinor * d.quantity - d.lineDiscountMinor), 0);
  const od = input.orderDiscount as ParsedOrderDiscount | undefined;
  const orderMinor = orderDiscountAmount(od ? { amountMinor: od.amountMinor, percentBp: od.percentBp } : null, base, currency);
  if (orderMinor === null) throw validationFailed([{ path: ['orderDiscount'], message: "The discount can't be more than the sale" }]);
  let sale: ReturnType<typeof computeSale>;
  try {
    sale = computeSale(drafts, orderMinor, engine);
  } catch (e) {
    if (e instanceof RangeError) throw validationFailed([{ path: ['lines'], message: e.message }]);
    throw e;
  }
  if (sale.totals.totalMinor > MAX_TICKET_TOTAL_MINOR) throw validationFailed([{ path: ['lines'], message: "A sale can't be more than 10,000,000" }]);
  const lines: DraftLine[] = drafts.map((d, i) => {
    const a = sale.lines[i]!;
    return {
      ...d,
      orderDiscountShareMinor: a.orderDiscountShareMinor,
      discountMinor: a.discountMinor,
      grossMinor: a.grossMinor,
      netMinor: a.netMinor,
      taxMinor: a.taxMinor,
      totalMinor: a.totalMinor,
      rateMilliPct: a.rateMilliPct,
    };
  });

  // ---------- Deposits (PY4.5, E22) ----------
  const depositsByTicket = new Map<string, number>();
  for (const p of depositRows) depositsByTicket.set(p.ticketId!, (depositsByTicket.get(p.ticketId!) ?? 0) + p.amountMinor);
  for (const [k, v] of depositsByTicket) if (v <= 0) depositsByTicket.delete(k);
  const depositsApplied = [...depositsByTicket.values()].reduce((s, v) => s + v, 0);
  const total = sale.totals.totalMinor;

  // ---------- Stock warnings (SA1.4) ----------
  const prevent = await preventNegativeStock(tx);
  const requested = new Map<string, number>();
  for (const l of lines) if (l.ticketId === null && l.productId && l.tracked) requested.set(l.productId, (requested.get(l.productId) ?? 0) + l.quantity);
  const stockWarnings = [...requested]
    .filter(([pid, q]) => (onHand.get(pid) ?? 0) - q < 0)
    .map(([pid, q]) => ({ productId: pid, name: productBy.get(pid)?.name ?? '', available: onHand.get(pid) ?? 0, requested: q, blocks: prevent }));

  // ---------- Customer ----------
  const customer = customerId ? await tx.customer.findFirst({ where: { id: customerId } }) : null;
  if (customerId && !customer) problem({ code: 'NOT_FOUND', message: "This customer doesn't exist." });
  const email = customer && !customer.erasedAt ? customer.email : null;

  const canSell = hasPermission(actor.role, 'pos.sell');
  const previewTickets: SalePreviewTicket[] = await Promise.all(
    tickets.map(async (t) => {
      const mineDeposits = depositRows.filter((p) => p.ticketId === t.id);
      const rev = approved.find((r) => r.ticketId === t.id);
      const tech = t.assigneeUserId ? techs.get(t.assigneeUserId) : undefined;
      const acc = accessories.filter((a) => a.ticketId === t.id).map((a) => a.code as AccessoryCode);
      return {
        id: t.id,
        numberLabel: label(t),
        customerId: t.customerId,
        pricesIncludeTax: t.pricesIncludeTax,
        itemsVersion: t.itemsVersion,
        statusName: statusName.get(t.statusId) ?? '',
        deviceLabel: deviceBy.get(t.deviceId) ? deviceLabel(deviceBy.get(t.deviceId)!) : '',
        technicianName: tech?.name ?? null,
        accessoriesSummary: acc.length || t.accessoriesOther ? accessoriesSummary(acc, t.accessoriesOther) : null,
        pickupSignatureMode: shop.signatureModes.pickup,
        approvedQuoteTotalMinor: rev?.totalMinor ?? null,
        approvedQuoteRevision: rev?.number ?? null,
        deposits: await depositSummaries(tx, mineDeposits, canSell),
        depositNetMinor: Math.max(0, mineDeposits.reduce((s, p) => s + p.amountMinor, 0)),
      };
    }),
  );

  const preview: SalesPreviewResponse = {
    lines: lines.map((l) => ({
      key: l.key,
      kind: l.kind,
      ticketId: l.ticketId,
      ticketItemId: l.ticketItemId,
      productId: l.productId,
      serviceId: l.serviceId,
      parentKey: l.parentKey,
      chargeMode: l.chargeMode,
      description: l.description,
      sku: l.sku,
      quantity: l.quantity,
      listUnitPriceMinor: l.listUnitPriceMinor,
      unitPriceMinor: l.unitPriceMinor,
      priceOverrideReason: l.priceOverrideReason,
      lineDiscountMinor: l.lineDiscountMinor,
      lineDiscountPercentBp: l.lineDiscountPercentBp,
      lineDiscountReason: l.lineDiscountReason,
      orderDiscountShareMinor: l.orderDiscountShareMinor,
      discountMinor: l.discountMinor,
      taxClass: l.taxClass,
      taxRateId: l.taxRateId,
      taxRateName: l.taxRateName,
      rateMilliPct: l.rateMilliPct,
      grossMinor: l.grossMinor,
      netMinor: l.netMinor,
      taxMinor: l.taxMinor,
      totalMinor: l.totalMinor,
      warrantyDays: l.warrantyDays,
      isCustom: l.isCustom,
      stock: l.stock,
    })),
    totals: {
      currency,
      pricesIncludeTax,
      grossSubtotalMinor: sale.totals.grossSubtotalMinor,
      lineDiscountMinor: sale.totals.lineDiscountMinor,
      orderDiscountMinor: orderMinor,
      orderDiscountPercentBp: od?.percentBp ?? null,
      discountTotalMinor: sale.totals.discountTotalMinor,
      subtotalMinor: sale.totals.subtotalMinor,
      taxLines: sale.totals.taxLines,
      taxTotalMinor: sale.totals.taxTotalMinor,
      exemptNetMinor: sale.totals.exemptNetMinor,
      totalMinor: total,
      depositsAppliedMinor: depositsApplied,
      amountToPayMinor: Math.max(0, total - depositsApplied),
      depositReturnMinor: Math.max(0, depositsApplied - total),
    },
    tickets: previewTickets,
    customer: customer
      ? { id: customer.id, displayName: customer.displayName, email, emailMasked: email ? maskAddress(email) : null }
      : null,
    stockWarnings,
    problems,
    expectedTotalMinor: total,
    ticketItemsVersions: Object.fromEntries(tickets.map((t) => [t.id, t.itemsVersion])),
  };
  const retail = input.lines.filter((l) => l.discount || ('priceOverride' in l && l.priceOverride));
  const reasons = new Set<PriceChangeReason>();
  for (const l of retail) {
    if (l.discount) reasons.add(reasonOf(l.discount.reason)!.code);
    if ('priceOverride' in l && l.priceOverride) reasons.add(reasonOf(l.priceOverride.reason)!.code);
  }
  if (od) reasons.add(od.reason.code);
  return {
    preview,
    lines,
    tickets,
    pricesIncludeTax,
    currency,
    customer,
    orderDiscount: { amountMinor: orderMinor, percentBp: od?.percentBp ?? null, reason: od ? od.reason.code : null, note: od?.reason.note ?? null },
    totals: sale.totals,
    depositsByTicket,
    discounted: { lines: retail.length, reasons: [...reasons] },
  };
}

/** Checkout refuses on the first problem with its own error code (story §3 errors). */
export function throwProblem(p: SaleProblem, shopPrefix: string): never {
  void shopPrefix;
  switch (p.code) {
    case 'NOT_FOUND':
      throw notFound(p.message);
    case 'TICKET_ALREADY_INVOICED':
      throw apiError(p.code, undefined, p.message, { ticketId: p.ticketId, invoiceId: p.invoice?.id ?? null, numberDisplay: p.invoice?.numberDisplay ?? null });
    default:
      throw apiError(p.code, undefined, p.message, p.ticketId ? { ticketId: p.ticketId } : undefined);
  }
}
