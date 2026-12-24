/**
 * Sprint 5 read models (contracts sales.ts): payments, deposits, invoices, credit notes, the ticket payment summary and
 * warranty lines. Everything runs inside the caller's shop transaction (RLS applies). Bill-to is the invoice's own
 * snapshot (R4), never the live customer.
 */
import {
  type BillTo,
  computeTicketTotals,
  type CurrencyCode,
  type DepositSummary,
  deviceLabel,
  formatTicketNumber,
  hasPermission,
  type InvoiceDetail,
  type InvoiceLineDto,
  type InvoiceListItem,
  type InvoiceStatus,
  maskAddress,
  maxDepositMinor,
  type MessageStatus,
  type PaymentDto,
  type PaymentKind,
  type PaymentMethod,
  type PriceChangeReason,
  type RefundDetail,
  type RefundReason,
  type Role,
  type TaxClass,
  type TicketPaymentState,
  type TicketPaymentSummary,
  type UnpaidReason,
  voidAvailableUntil,
  voidCheck,
  type VoidReason,
  type WarrantyLine,
  warrantyEndsOn,
  warrantyStatus,
  businessDate,
  partWarrantyDays,
  type PartChargeMode,
} from '@repairos/contracts';
import type { Invoice, InvoiceLine, Payment, ScopedTx, Ticket } from '@repairos/db';
import { notFound } from '../common/errors';
import { userRefs } from '../repair/read';
import { firstName, localDateOf } from './money';

type Viewer = { userId: string; role: Role | null };

const iso = (d: Date) => d.toISOString();

export async function firstNames(tx: ScopedTx, ids: Iterable<string | null | undefined>): Promise<Map<string, string>> {
  const refs = await userRefs(tx, ids);
  return new Map([...refs].map(([id, u]) => [id, firstName(u.name)]));
}

export interface SessionInfo {
  id: string;
  number: number;
  registerId: string;
  registerName: string;
  status: 'OPEN' | 'CLOSED';
}

export async function sessionInfos(tx: ScopedTx, ids: Iterable<string>): Promise<Map<string, SessionInfo>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const sessions = await tx.registerSession.findMany({ where: { id: { in: unique } }, select: { id: true, number: true, registerId: true, status: true } });
  const registers = await tx.register.findMany({ where: { id: { in: [...new Set(sessions.map((s) => s.registerId))] } }, select: { id: true, name: true } });
  const regName = new Map(registers.map((r) => [r.id, r.name]));
  return new Map(
    sessions.map((s) => [s.id, { id: s.id, number: s.number, registerId: s.registerId, registerName: regName.get(s.registerId) ?? '', status: s.status as 'OPEN' | 'CLOSED' }]),
  );
}

/** Payment rows → DTOs (oldest first). `voidedInvoiceIds`: payments of those invoices are shown struck through. */
export async function paymentDtos(tx: ScopedTx, rows: readonly Payment[], voidedInvoiceIds: ReadonlySet<string> = new Set()): Promise<PaymentDto[]> {
  const [names, sessions] = await Promise.all([firstNames(tx, rows.map((r) => r.createdByUserId)), sessionInfos(tx, rows.map((r) => r.sessionId))]);
  return [...rows]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
    .map((p) => {
      const s = sessions.get(p.sessionId);
      return {
        id: p.id,
        kind: p.kind as PaymentKind,
        method: p.method as PaymentMethod,
        otherMethodId: p.otherMethodId,
        methodLabel: p.methodLabel,
        amountMinor: p.amountMinor,
        tenderedMinor: p.tenderedMinor,
        changeMinor: p.changeMinor,
        roundingMinor: p.roundingMinor,
        cardLast4: p.cardLast4,
        reference: p.reference,
        invoiceId: p.invoiceId,
        ticketId: p.ticketId,
        refundId: p.refundId,
        session: { id: p.sessionId, number: s?.number ?? 0, registerName: s?.registerName ?? '' },
        businessDate: localDateOf(p.businessDate),
        createdByName: names.get(p.createdByUserId) ?? 'Staff',
        createdAt: iso(p.createdAt),
        voided: !!p.invoiceId && voidedInvoiceIds.has(p.invoiceId),
      };
    });
}

/** DEPOSIT payments → summaries (tender fields null without `pos.sell`, story §0). */
export async function depositSummaries(tx: ScopedTx, rows: readonly Payment[], canSell: boolean): Promise<DepositSummary[]> {
  const deposits = rows.filter((p) => p.kind === 'DEPOSIT').sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const names = await firstNames(tx, deposits.map((d) => d.createdByUserId));
  return deposits.map((d) => ({
    paymentId: d.id,
    at: iso(d.createdAt),
    businessDate: localDateOf(d.businessDate),
    amountMinor: d.amountMinor,
    method: canSell ? (d.method as PaymentMethod) : null,
    label: canSell ? d.methodLabel : null,
    last4: canSell ? d.cardLast4 : null,
    byName: canSell ? (names.get(d.createdByUserId) ?? null) : null,
  }));
}

// ---------- Invoices ----------

async function invoiceTickets(tx: ScopedTx, invoiceIds: string[]) {
  if (invoiceIds.length === 0) return new Map<string, string[]>();
  const rows = await tx.invoiceLine.findMany({ where: { invoiceId: { in: invoiceIds }, ticketId: { not: null } }, select: { invoiceId: true, ticketId: true, position: true }, orderBy: { position: 'asc' } });
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const list = out.get(r.invoiceId) ?? [];
    if (!list.includes(r.ticketId!)) list.push(r.ticketId!);
    out.set(r.invoiceId, list);
  }
  return out;
}

export async function invoiceListItems(tx: ScopedTx, invoices: readonly Invoice[], ticketPrefix: string): Promise<InvoiceListItem[]> {
  const ids = invoices.map((i) => i.id);
  const [ticketIdsBy, names, registers] = await Promise.all([
    invoiceTickets(tx, ids),
    firstNames(tx, invoices.map((i) => i.createdByUserId)),
    tx.register.findMany({ where: { id: { in: [...new Set(invoices.map((i) => i.registerId))] } }, select: { id: true, name: true } }),
  ]);
  const allTicketIds = [...new Set([...ticketIdsBy.values()].flat())];
  const tickets = allTicketIds.length ? await tx.ticket.findMany({ where: { id: { in: allTicketIds } }, select: { id: true, number: true } }) : [];
  const ticketNo = new Map(tickets.map((t) => [t.id, t.number]));
  const regName = new Map(registers.map((r) => [r.id, r.name]));
  return invoices.map((i) => ({
    id: i.id,
    number: i.number,
    numberDisplay: i.numberDisplay,
    issuedAt: iso(i.issuedAt),
    businessDate: localDateOf(i.businessDate),
    billToName: i.billToName,
    customerId: i.customerId,
    tickets: (ticketIdsBy.get(i.id) ?? []).map((id) => ({ id, numberLabel: formatTicketNumber(ticketPrefix, ticketNo.get(id) ?? 0) })),
    currency: i.currency as CurrencyCode,
    totalMinor: i.totalMinor,
    paidMinor: i.paidMinor,
    balanceDueMinor: i.balanceDueMinor,
    status: i.status as InvoiceStatus,
    register: { id: i.registerId, name: regName.get(i.registerId) ?? '' },
    createdByName: names.get(i.createdByUserId) ?? 'Staff',
  }));
}

/** `InvoiceDetail.version` / `RefundableResponse.version`: grows with every money row or void on the invoice. */
export async function invoiceVersion(tx: ScopedTx, invoice: Pick<Invoice, 'id' | 'voidedAt'>): Promise<number> {
  const [payments, refunds] = await Promise.all([tx.payment.count({ where: { invoiceId: invoice.id } }), tx.refund.count({ where: { invoiceId: invoice.id } })]);
  return payments + refunds + (invoice.voidedAt ? 1 : 0);
}

export function billToOf(r: Pick<Invoice, 'billToName' | 'billToAddress' | 'billToEmail' | 'buyerTaxId' | 'customerId'>, erased: boolean): BillTo {
  return {
    name: r.billToName,
    address: r.billToAddress,
    email: r.billToEmail,
    buyerTaxId: r.buyerTaxId,
    customerId: r.customerId,
    walkIn: r.customerId === null && r.billToName === null,
    customerErased: erased,
  };
}

/** Lines refunded so far (refund lines by invoice line). */
export async function refundedByLine(tx: ScopedTx, lineIds: string[]) {
  const rows = lineIds.length ? await tx.refundLine.findMany({ where: { invoiceLineId: { in: lineIds } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }) : [];
  const out = new Map<string, { quantity: number; netMinor: number; taxMinor: number; totalMinor: number }[]>();
  for (const r of rows) out.set(r.invoiceLineId, [...(out.get(r.invoiceLineId) ?? []), { quantity: r.quantity, netMinor: r.netMinor, taxMinor: r.taxMinor, totalMinor: r.totalMinor }]);
  return out;
}

export function invoiceLineDtos(
  lines: readonly InvoiceLine[],
  refunded: Map<string, { quantity: number; totalMinor: number }[]>,
  opts: { today: string; voided: boolean; canViewCost: boolean },
): InvoiceLineDto[] {
  return [...lines]
    .sort((a, b) => a.position - b.position)
    .map((l) => {
      const earlier = refunded.get(l.id) ?? [];
      const refundedQuantity = earlier.reduce((s, r) => s + r.quantity, 0);
      const refundedMinor = earlier.reduce((s, r) => s + r.totalMinor, 0);
      const endsOn = l.warrantyEndsOn ? localDateOf(l.warrantyEndsOn) : null;
      const w = opts.voided ? { status: 'NONE' as const, daysLeft: null } : warrantyStatus(endsOn, opts.today, { refunded: earlier.length > 0 });
      const dto: InvoiceLineDto = {
        id: l.id,
        position: l.position,
        parentLineId: l.parentLineId,
        kind: l.kind as InvoiceLineDto['kind'],
        ticketId: l.ticketId,
        ticketItemId: l.ticketItemId,
        productId: l.productId,
        serviceId: l.serviceId,
        chargeMode: (l.chargeMode as PartChargeMode | null) ?? null,
        description: l.description,
        sku: l.sku,
        quantity: l.quantity,
        listUnitPriceMinor: l.listUnitPriceMinor,
        unitPriceMinor: l.unitPriceMinor,
        priceOverrideReason: (l.priceOverrideReason as PriceChangeReason | null) ?? null,
        lineDiscountMinor: l.lineDiscountMinor,
        lineDiscountPercentBp: l.lineDiscountPercentBp,
        lineDiscountReason: (l.lineDiscountReason as PriceChangeReason | null) ?? null,
        orderDiscountShareMinor: l.orderDiscountShareMinor,
        discountMinor: l.discountMinor,
        taxClass: l.taxClass as TaxClass,
        taxRateId: l.taxRateId,
        taxRateName: l.taxRateName,
        rateMilliPct: l.rateMilliPct,
        grossMinor: l.grossMinor,
        netMinor: l.netMinor,
        taxMinor: l.taxMinor,
        totalMinor: l.totalMinor,
        warrantyDays: l.warrantyDays,
        isCustom: l.kind === 'CUSTOM',
        warrantyEndsOn: endsOn,
        warranty: w,
        warrantyClaim: l.warrantyClaim,
        technicianUserId: l.technicianUserId,
        refundedQuantity,
        refundedMinor,
      };
      if (opts.canViewCost) {
        dto.unitCostMinor = l.unitCostMinor;
        dto.marginMinor = l.unitCostMinor === null ? null : l.netMinor - l.unitCostMinor * l.quantity;
      }
      return dto;
    });
}

export async function loadInvoice(tx: ScopedTx, id: string): Promise<Invoice> {
  const i = await tx.invoice.findFirst({ where: { id } });
  if (!i) throw notFound("This invoice doesn't exist.");
  return i;
}

export async function invoiceDetail(
  tx: ScopedTx,
  viewer: Viewer,
  id: string,
  shop: { prefix: string; timezone: string },
  now = new Date(),
): Promise<InvoiceDetail> {
  const inv = await loadInvoice(tx, id);
  const [lines, payments, refunds, movements, messages, customer] = await Promise.all([
    tx.invoiceLine.findMany({ where: { invoiceId: id }, orderBy: { position: 'asc' } }),
    tx.payment.findMany({ where: { invoiceId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    tx.refund.findMany({ where: { invoiceId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    tx.stockMovement.findMany({ where: { invoiceId: id }, orderBy: { seq: 'asc' } }),
    tx.message.findMany({ where: { invoiceId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, to: true, status: true, createdAt: true } }),
    inv.customerId ? tx.customer.findFirst({ where: { id: inv.customerId }, select: { erasedAt: true } }) : null,
  ]);
  const [list] = await invoiceListItems(tx, [inv], shop.prefix);
  const ticketIds = list!.tickets.map((t) => t.id);
  const [tickets, sessions, names, refunded, products] = await Promise.all([
    ticketIds.length
      ? tx.ticket.findMany({ where: { id: { in: ticketIds } }, select: { id: true, number: true, closedAt: true, statusId: true, device: { select: { brand: true, model: true } } } })
      : [],
    sessionInfos(tx, [inv.sessionId]),
    firstNames(tx, [inv.voidedByUserId, ...refunds.map((r) => r.createdByUserId)]),
    refundedByLine(tx, lines.map((l) => l.id)),
    movements.length ? tx.product.findMany({ where: { id: { in: [...new Set(movements.map((m) => m.productId))] } }, select: { id: true, name: true } }) : [],
  ]);
  const collected = new Set(
    (await tx.ticketStatus.findMany({ where: { systemRole: 'COLLECTED' }, select: { id: true } })).map((s) => s.id),
  );
  const ticketBy = new Map(tickets.map((t) => [t.id, t]));
  const productName = new Map(products.map((p) => [p.id, p.name]));
  const refundNo = new Map(refunds.map((r) => [r.id, r.numberDisplay]));
  const voided = inv.voidedAt !== null;
  const today = businessDate(now, shop.timezone);
  const canRefund = hasPermission(viewer.role, 'pos.refund');
  const isCreator = inv.createdByUserId === viewer.userId;
  const session = sessions.get(inv.sessionId);
  const laterPayments = payments.some((p) => p.kind === 'SALE' && p.createdAt.getTime() > inv.issuedAt.getTime());
  const check = voidCheck({ voided, sessionOpen: session?.status === 'OPEN', hasRefunds: refunds.length > 0, hasLaterPayments: laterPayments, canRefund, isCreator, issuedAt: inv.issuedAt, now });
  const until = voided ? null : voidAvailableUntil(inv.issuedAt, { canRefund, isCreator });
  const lineDtos = invoiceLineDtos(lines, refunded, { today, voided, canViewCost: hasPermission(viewer.role, 'inventory.view_cost') });
  const totals = computeTicketTotals(lines.map((l) => ({ ...l, taxClass: l.taxClass as TaxClass })));
  const depositRows = ticketIds.length ? await tx.payment.findMany({ where: { ticketId: { in: ticketIds }, kind: 'DEPOSIT', createdAt: { lte: inv.issuedAt } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }) : [];
  const creditable = lineDtos.reduce((s, l) => s + Math.max(0, l.totalMinor - l.refundedMinor), 0);
  const restockable = lineDtos.some((l) => l.productId && l.refundedQuantity < l.quantity);
  return {
    ...list!,
    billTo: billToOf(inv, customer?.erasedAt != null),
    note: inv.note,
    pricesIncludeTax: inv.pricesIncludeTax,
    tickets: ticketIds.map((tid) => {
      const t = ticketBy.get(tid);
      return {
        id: tid,
        numberLabel: formatTicketNumber(shop.prefix, t?.number ?? 0),
        deviceLabel: t ? deviceLabel(t.device) : '',
        collectedAt: t?.closedAt && collected.has(t.statusId) ? iso(t.closedAt) : null,
      };
    }),
    lines: lineDtos,
    totals: {
      currency: inv.currency as CurrencyCode,
      pricesIncludeTax: inv.pricesIncludeTax,
      grossSubtotalMinor: inv.grossSubtotalMinor,
      lineDiscountMinor: inv.lineDiscountMinor,
      orderDiscountMinor: inv.orderDiscountMinor,
      orderDiscountPercentBp: inv.orderDiscountPercentBp,
      discountTotalMinor: inv.lineDiscountMinor + inv.orderDiscountMinor,
      subtotalMinor: inv.subtotalMinor,
      taxLines: totals.taxLines,
      taxTotalMinor: inv.taxTotalMinor,
      exemptNetMinor: inv.exemptNetMinor,
      totalMinor: inv.totalMinor,
      depositsAppliedMinor: inv.depositsAppliedMinor,
    },
    depositsAppliedMinor: inv.depositsAppliedMinor,
    creditedMinor: inv.creditedMinor,
    refundedMinor: inv.refundedMinor,
    orderDiscountReason: (inv.orderDiscountReason as PriceChangeReason | null) ?? null,
    unpaidReason: (inv.unpaidReason as UnpaidReason | null) ?? null,
    session: { id: inv.sessionId, number: session?.number ?? 0, status: session?.status ?? 'CLOSED' },
    payments: await paymentDtos(tx, payments, voided ? new Set([inv.id]) : new Set()),
    depositsApplied: inv.depositsAppliedMinor > 0 ? await depositSummaries(tx, depositRows, true) : [],
    refunds: refunds.map((r) => ({
      id: r.id,
      numberDisplay: r.numberDisplay,
      totalMinor: r.totalMinor,
      reason: r.reason as RefundReason,
      createdAt: iso(r.createdAt),
      createdByName: names.get(r.createdByUserId) ?? 'Staff',
    })),
    stockEffects: movements.map((m) => ({
      productId: m.productId,
      name: productName.get(m.productId) ?? '',
      quantity: m.quantity,
      kind: m.kind as 'SALE' | 'SALE_RETURN',
      creditNote: m.refundId ? (refundNo.get(m.refundId) ?? null) : null,
    })),
    emails: messages.map((m) => ({ messageId: m.id, toMasked: m.to ? maskAddress(m.to) : '', status: m.status as MessageStatus, at: iso(m.createdAt) })),
    void: voided ? { at: iso(inv.voidedAt!), byName: names.get(inv.voidedByUserId ?? '') ?? 'Staff', reason: inv.voidReason as VoidReason, note: inv.voidNote } : null,
    actions: {
      void: { allowed: check.ok, reason: check.ok ? null : check.reason, until: until ? iso(until) : null, creatorName: list!.createdByName },
      refund: canRefund && !voided && (creditable > 0 || restockable),
      takePayment: hasPermission(viewer.role, 'pos.sell') && !voided && inv.balanceDueMinor > 0,
    },
    version: await invoiceVersion(tx, inv),
  };
}

// ---------- Credit notes ----------

export async function refundDetail(tx: ScopedTx, id: string, shop: { prefix: string }): Promise<RefundDetail> {
  const r = await tx.refund.findFirst({ where: { id } });
  if (!r) throw notFound();
  const [lines, payments, invoice, ticket, customer, sessions, names] = await Promise.all([
    tx.refundLine.findMany({ where: { refundId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    tx.payment.findMany({ where: { refundId: id, kind: { in: ['REFUND', 'DEPOSIT_RETURN'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    r.invoiceId ? tx.invoice.findFirst({ where: { id: r.invoiceId }, select: { id: true, numberDisplay: true, issuedAt: true, currency: true } }) : null,
    r.ticketId ? tx.ticket.findFirst({ where: { id: r.ticketId }, select: { id: true, number: true, currency: true } }) : null,
    r.customerId ? tx.customer.findFirst({ where: { id: r.customerId }, select: { erasedAt: true } }) : null,
    sessionInfos(tx, [r.sessionId]),
    firstNames(tx, [r.createdByUserId]),
  ]);
  const invLines = lines.length ? await tx.invoiceLine.findMany({ where: { id: { in: lines.map((l) => l.invoiceLineId) } }, select: { id: true, description: true, taxClass: true } }) : [];
  const lineBy = new Map(invLines.map((l) => [l.id, l]));
  const s = sessions.get(r.sessionId);
  const totals = computeTicketTotals(
    lines.map((l) => ({
      grossMinor: l.totalMinor,
      netMinor: l.netMinor,
      taxMinor: l.taxMinor,
      totalMinor: l.totalMinor,
      discountMinor: 0,
      taxClass: (lineBy.get(l.invoiceLineId)?.taxClass ?? 'GOODS') as TaxClass,
      taxRateName: l.taxRateName,
      rateMilliPct: l.rateMilliPct,
    })),
  );
  return {
    id: r.id,
    kind: r.kind as 'INVOICE' | 'DEPOSIT',
    number: r.number,
    numberDisplay: r.numberDisplay,
    invoice: invoice ? { id: invoice.id, numberDisplay: invoice.numberDisplay, issuedAt: iso(invoice.issuedAt) } : null,
    ticket: ticket ? { id: ticket.id, numberLabel: formatTicketNumber(shop.prefix, ticket.number) } : null,
    billTo: billToOf(r, customer?.erasedAt != null),
    reason: r.reason as RefundReason,
    note: r.note,
    currency: (invoice?.currency ?? ticket?.currency ?? 'USD') as CurrencyCode,
    netMinor: r.netMinor,
    taxMinor: r.taxMinor,
    totalMinor: r.totalMinor,
    taxLines: totals.taxLines,
    paidOutMinor: r.paidOutMinor,
    balanceReducedMinor: r.balanceReducedMinor,
    lines: lines.map((l) => ({
      id: l.id,
      invoiceLineId: l.invoiceLineId,
      description: lineBy.get(l.invoiceLineId)?.description ?? '',
      quantity: l.quantity,
      netMinor: l.netMinor,
      taxMinor: l.taxMinor,
      totalMinor: l.totalMinor,
      taxRateName: l.taxRateName,
      rateMilliPct: l.rateMilliPct,
      restockedQuantity: l.restockedQuantity,
    })),
    payments: await paymentDtos(tx, payments),
    session: { id: r.sessionId, number: s?.number ?? 0, registerName: s?.registerName ?? '' },
    businessDate: localDateOf(r.businessDate),
    createdByName: names.get(r.createdByUserId) ?? 'Staff',
    createdAt: iso(r.createdAt),
  };
}

// ---------- Ticket payment summary (contract ask 3) ----------

export async function ticketPaymentSummary(tx: ScopedTx, t: Ticket, canSell: boolean): Promise<TicketPaymentSummary> {
  const [payments, invoice, refunds] = await Promise.all([
    tx.payment.findMany({ where: { ticketId: t.id, kind: { in: ['DEPOSIT', 'DEPOSIT_RETURN'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    t.invoiceId ? tx.invoice.findFirst({ where: { id: t.invoiceId } }) : null,
    tx.$queryRaw<{ id: string; numberDisplay: string | null; totalMinor: number; paidOutMinor: number; kind: string }[]>`
      SELECT r."id", r."numberDisplay", r."totalMinor", r."paidOutMinor", r."kind" FROM "refunds" r
       WHERE r."shopId" = app_current_shop_id()
         AND (r."ticketId" = ${t.id}
              OR r."invoiceId" IN (SELECT l."invoiceId" FROM "invoice_lines" l WHERE l."shopId" = r."shopId" AND l."ticketId" = ${t.id}))
       ORDER BY r."createdAt", r."id"`,
  ]);
  const net = payments.reduce((s, p) => s + p.amountMinor, 0);
  return {
    state: t.paymentState as TicketPaymentState,
    quoteTotalMinor: t.quoteTotalMinor,
    deposits: await depositSummaries(tx, payments, canSell),
    depositNetMinor: Math.max(0, net),
    invoice: invoice
      ? {
          id: invoice.id,
          numberDisplay: invoice.numberDisplay,
          status: invoice.status as InvoiceStatus,
          totalMinor: invoice.totalMinor,
          paidMinor: invoice.paidMinor,
          balanceDueMinor: invoice.balanceDueMinor,
        }
      : null,
    refunds: refunds.map((r) => ({ id: r.id, numberDisplay: r.numberDisplay, totalMinor: r.kind === 'DEPOSIT' ? r.paidOutMinor : r.totalMinor, kind: r.kind as 'INVOICE' | 'DEPOSIT' })),
    maxDepositMinor: t.statusCategory === 'CLOSED' || t.invoiceId ? 0 : maxDepositMinor(t.quoteTotalMinor, Math.max(0, net), t.currency as CurrencyCode),
  };
}

// ---------- Warranty (§9, E34, E36) ----------

/**
 * A ticket's covered lines: the lines of its newest non-void invoice; for a ticket collected without an invoice
 * (pre-Sprint-5 or zero-total), its own lines from the collection date (E36). Otherwise none.
 */
export async function ticketWarrantyLines(
  tx: ScopedTx,
  t: Pick<Ticket, 'id' | 'number' | 'closedAt' | 'statusId'>,
  shop: { prefix: string; timezone: string },
  now = new Date(),
): Promise<WarrantyLine[]> {
  const today = businessDate(now, shop.timezone);
  const numberLabel = formatTicketNumber(shop.prefix, t.number);
  const lines = await tx.$queryRaw<(InvoiceLine & { numberDisplay: string })[]>`
    SELECT l.*, i."numberDisplay" FROM "invoice_lines" l JOIN "invoices" i ON i."shopId" = l."shopId" AND i."id" = l."invoiceId"
     WHERE l."shopId" = app_current_shop_id() AND l."ticketId" = ${t.id} AND i."voidedAt" IS NULL
     ORDER BY i."issuedAt" DESC, l."position"`;
  if (lines.length) {
    const newest = lines[0]!.invoiceId;
    const mine = lines.filter((l) => l.invoiceId === newest && !l.parentLineId);
    const refunded = await refundedByLine(tx, mine.map((l) => l.id));
    return mine.map((l) => {
      const endsOn = l.warrantyEndsOn ? localDateOf(l.warrantyEndsOn) : null;
      const w = warrantyStatus(endsOn, today, { refunded: (refunded.get(l.id) ?? []).length > 0 });
      return {
        invoiceLineId: l.id,
        ticketItemId: l.ticketItemId,
        invoiceNumberDisplay: l.numberDisplay,
        ticketNumberLabel: numberLabel,
        description: l.description,
        priceMinor: l.totalMinor,
        status: w.status,
        endsOn,
        daysLeft: w.daysLeft,
        basedOnCollection: false,
      };
    });
  }
  const collectedStatus = await tx.ticketStatus.findFirst({ where: { id: t.statusId, systemRole: 'COLLECTED' }, select: { id: true } });
  if (!collectedStatus || !t.closedAt) return [];
  const [items, settings] = await Promise.all([
    tx.ticketItem.findMany({ where: { ticketId: t.id, parentItemId: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
    tx.shopSalesSettings.findFirst({ select: { defaultProductWarrantyDays: true } }),
  ]);
  const products = await tx.product.findMany({ where: { id: { in: items.map((i) => i.productId).filter((x): x is string => !!x) } }, select: { id: true, warrantyDays: true } });
  const productDays = new Map(products.map((p) => [p.id, p.warrantyDays]));
  const collectedOn = businessDate(t.closedAt, shop.timezone);
  return items.map((i) => {
    const days = i.warrantyDays ?? (i.kind === 'PART' && i.productId ? partWarrantyDays(productDays.get(i.productId), settings?.defaultProductWarrantyDays ?? 90) : null);
    const endsOn = warrantyEndsOn(collectedOn, days);
    const w = warrantyStatus(endsOn, today);
    return {
      invoiceLineId: null,
      ticketItemId: i.id,
      invoiceNumberDisplay: null,
      ticketNumberLabel: numberLabel,
      description: i.description,
      priceMinor: i.totalMinor,
      status: w.status,
      endsOn,
      daysLeft: w.daysLeft,
      basedOnCollection: true,
    };
  });
}
