/**
 * Issuing an invoice (§4 PY1.5, §5, §7): the shared tail of checkout and of Collect-unpaid (E26). The caller holds
 * key → session (share) → statuses → customer → tickets; this writes SALE movements (4f/4g), runs `beforeNumber`
 * (collect: devices, level 5), takes the invoice number LAST (6c) and inserts the invoice, its lines and payments,
 * then refreshes the cached balance and the tickets' payment state.
 */
import { randomUUID } from 'node:crypto';
import { type PaymentRecordedData, type UnpaidReason, warrantyEndsOn } from '@repairos/contracts';
import {
  applyStockMovements,
  type AppliedStockMovement,
  InsufficientStockError,
  nextInvoiceNumber,
  recomputeInvoiceBalance,
  recomputeTicketPayment,
  type ScopedTx,
  type TicketEventDataByType,
} from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { insufficientStock, inventorySettings, rethrowStockRace } from '../inventory/stock-write';
import type { ShopInfo } from '../repair/read';
import type { SaleDraft } from './cart';
import { businessDay, documentNumber, methodText, type OpenSession, type SalesSettingsRow, type TenderRow } from './money';

export async function ticketEvent<K extends keyof TicketEventDataByType>(
  tx: ScopedTx,
  actor: Actor,
  ticketId: string,
  type: K,
  data: TicketEventDataByType[K] | PaymentRecordedData,
  actorUserId: string | null = actor.userId,
): Promise<void> {
  await tx.ticketEvent.create({ data: { shopId: actor.shopId, ticketId, actorUserId, type, data: data as object } });
}

/** R4 bill-to snapshot from the customer (null for walk-in; an erased customer leaves no personal data). */
export function billToSnapshot(customer: SaleDraft['customer']): { billToName: string | null; billToAddress: string | null } {
  if (!customer || customer.erasedAt) return { billToName: null, billToAddress: null };
  const address = [customer.addressLine1, customer.addressLine2, customer.city, customer.region, customer.postcode].filter((x) => !!x && x.trim()).join(', ');
  return { billToName: customer.displayName, billToAddress: address || null };
}

/**
 * Splits the deposit-return give-back rows (negative) over the tickets that hold deposits, in sale order, so each
 * DEPOSIT_RETURN row names a ticket and no ticket returns more than it holds.
 */
export function allocateDepositReturn(rows: readonly TenderRow[], deposits: Map<string, number>, order: readonly string[]): (TenderRow & { ticketId: string })[] {
  const left = new Map(order.filter((id) => (deposits.get(id) ?? 0) > 0).map((id) => [id, deposits.get(id)!]));
  const out: (TenderRow & { ticketId: string })[] = [];
  for (const r of rows) {
    let need = -r.amountMinor;
    for (const [ticketId, avail] of left) {
      if (need === 0) break;
      const take = Math.min(avail, need);
      if (take <= 0) continue;
      out.push({ ...r, amountMinor: -take, ticketId });
      left.set(ticketId, avail - take);
      need -= take;
    }
  }
  return out;
}

export interface IssueInput {
  session: OpenSession;
  now: Date;
  /** SALE tender rows (positive). */
  tenders: TenderRow[];
  /** DEPOSIT_RETURN rows (negative), each with its ticket. */
  depositReturns: (TenderRow & { ticketId: string })[];
  unpaid: { reason: UnpaidReason; note: string | null } | null;
  buyerTaxId: string | null;
  note: string | null;
  billToEmail: string | null;
  /** Level 5 work (collect: device passcodes) that must run after stock and before the number. */
  beforeNumber?: () => Promise<void>;
}

export interface IssuedInvoice {
  invoiceId: string;
  number: number;
  numberDisplay: string;
  paymentIds: string[];
  paidMinor: number;
  balanceDueMinor: number;
}

export async function issueInvoice(tx: ScopedTx, actor: Actor, shop: ShopInfo, settings: SalesSettingsRow, draft: SaleDraft, input: IssueInput): Promise<IssuedInvoice> {
  void settings;
  const invoiceId = randomUUID();
  const lineIds = draft.lines.map(() => randomUUID());
  const idByKey = new Map(draft.lines.map((l, i) => [l.key, lineIds[i]!]));
  const day = businessDay(input.now, shop.timezone);

  // SA1: SALE for tracked retail products (one helper call, sorted locks). Ticket lines never move stock here.
  const moves = draft.lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.ticketId === null && l.productId !== null && l.tracked);
  const costByLine = new Map<number, number | null>();
  if (moves.length) {
    const prevent = (await inventorySettings(tx)).preventNegativeStock;
    let applied: AppliedStockMovement[] = [];
    try {
      applied = await applyStockMovements(
        tx,
        { shopId: actor.shopId, userId: actor.userId, preventNegative: prevent, allowUntracked: false },
        moves.map(({ l, i }) => ({ productId: l.productId!, kind: 'SALE' as const, quantity: -l.quantity, invoiceId, invoiceLineId: lineIds[i]! })),
      );
    } catch (e) {
      if (e instanceof InsufficientStockError) insufficientStock(e, new Map(draft.lines.filter((l) => l.productId).map((l) => [l.productId!, l.description])));
      rethrowStockRace(e);
    }
    moves.forEach(({ i }, k) => costByLine.set(i, applied[k]!.unitCostMinor));
  }

  if (input.beforeNumber) await input.beforeNumber();

  // E1: the number LAST (level 6c), right before the insert.
  const { number, prefix } = await nextInvoiceNumber(tx, actor.shopId);
  const numberDisplay = documentNumber(prefix, number);
  const od = draft.orderDiscount;
  const t = draft.totals;
  const bill = billToSnapshot(draft.customer);
  await tx.invoice.create({
    data: {
      id: invoiceId,
      shopId: actor.shopId,
      number,
      numberDisplay,
      customerId: draft.customer?.id ?? null,
      billToName: bill.billToName,
      billToAddress: bill.billToAddress,
      billToEmail: input.billToEmail,
      buyerTaxId: input.buyerTaxId,
      note: input.note,
      currency: draft.currency,
      pricesIncludeTax: draft.pricesIncludeTax,
      grossSubtotalMinor: t.grossSubtotalMinor,
      lineDiscountMinor: t.lineDiscountMinor,
      orderDiscountMinor: od.amountMinor,
      orderDiscountPercentBp: od.amountMinor > 0 ? od.percentBp : null,
      orderDiscountReason: od.amountMinor > 0 ? od.reason : null,
      orderDiscountNote: od.amountMinor > 0 ? od.note : null,
      subtotalMinor: t.subtotalMinor,
      taxTotalMinor: t.taxTotalMinor,
      exemptNetMinor: t.exemptNetMinor,
      totalMinor: t.totalMinor,
      depositsAppliedMinor: draft.preview.totals.depositsAppliedMinor,
      sessionId: input.session.id,
      registerId: input.session.registerId,
      businessDate: day.date,
      issuedAt: input.now,
      createdByUserId: actor.userId,
      unpaidReason: input.unpaid?.reason ?? null,
      unpaidNote: input.unpaid?.note ?? null,
    },
  });
  await tx.invoiceLine.createMany({
    data: draft.lines.map((l, i) => {
      const endsOn = warrantyEndsOn(day.local, l.warrantyDays);
      return {
        id: lineIds[i]!,
        shopId: actor.shopId,
        invoiceId,
        position: i,
        kind: l.kind,
        ticketId: l.ticketId,
        ticketItemId: l.ticketItemId,
        productId: l.productId,
        serviceId: l.serviceId,
        parentLineId: l.parentKey ? (idByKey.get(l.parentKey) ?? null) : null,
        chargeMode: l.chargeMode,
        description: l.description.slice(0, 200),
        sku: l.sku,
        quantity: l.quantity,
        listUnitPriceMinor: l.listUnitPriceMinor,
        unitPriceMinor: l.unitPriceMinor,
        priceOverrideReason: l.priceOverrideReason,
        lineDiscountMinor: l.lineDiscountMinor,
        lineDiscountPercentBp: l.lineDiscountMinor > 0 ? l.lineDiscountPercentBp : null,
        lineDiscountReason: l.lineDiscountMinor > 0 ? l.lineDiscountReason : null,
        orderDiscountShareMinor: l.orderDiscountShareMinor,
        discountMinor: l.discountMinor,
        taxClass: l.taxClass,
        taxRateId: l.taxRateId,
        taxRateName: l.taxClass === 'EXEMPT' ? null : l.taxRateName,
        rateMilliPct: l.rateMilliPct,
        grossMinor: l.grossMinor,
        netMinor: l.netMinor,
        taxMinor: l.taxMinor,
        totalMinor: l.totalMinor,
        // SA1.3: retail lines snapshot the movement's (average) cost; ticket lines copy their own cost.
        unitCostMinor: costByLine.has(i) ? costByLine.get(i)! : l.costMinor,
        warrantyDays: l.warrantyDays,
        warrantyEndsOn: endsOn ? new Date(`${endsOn}T00:00:00.000Z`) : null,
        warrantyClaim: l.warrantyClaim,
        warrantyOfInvoiceLineId: l.warrantyOfInvoiceLineId,
        technicianUserId: l.technicianUserId,
        categoryId: l.categoryId,
        createdAt: input.now,
      };
    }),
  });
  const common = {
    shopId: actor.shopId,
    customerId: draft.customer?.id ?? null,
    sessionId: input.session.id,
    registerId: input.session.registerId,
    businessDate: day.date,
    createdByUserId: actor.userId,
    createdAt: input.now,
  };
  const paymentRows = [
    ...input.tenders.map((r) => ({ ...common, ...r, id: randomUUID(), kind: 'SALE', invoiceId, ticketId: null })),
    ...input.depositReturns.map((r) => ({ ...common, ...r, id: randomUUID(), kind: 'DEPOSIT_RETURN', invoiceId })),
  ];
  if (paymentRows.length) await tx.payment.createMany({ data: paymentRows });
  const cached = await recomputeInvoiceBalance(tx, invoiceId);
  const ticketIds = draft.tickets.map((x) => x.id);
  await recomputeTicketPayment(tx, ticketIds);

  // Audit (ids, amounts, counts, reason codes only).
  await writeAudit(tx, {
    shopId: actor.shopId,
    actorUserId: actor.userId,
    action: 'invoice.issued',
    entityId: invoiceId,
    after: { number, totalMinor: t.totalMinor, paidMinor: cached.paidMinor, ticketIds, methods: input.tenders.map((r) => r.method) },
  });
  if (cached.balanceDueMinor > 0) {
    await writeAudit(tx, {
      shopId: actor.shopId,
      actorUserId: actor.userId,
      action: 'invoice.issued_unpaid',
      entityId: invoiceId,
      after: { balanceDueMinor: cached.balanceDueMinor, reason: input.unpaid?.reason ?? null },
    });
  }
  if (draft.discounted.lines > 0 || od.amountMinor > 0) {
    await writeAudit(tx, {
      shopId: actor.shopId,
      actorUserId: actor.userId,
      action: 'invoice.discounted',
      entityId: invoiceId,
      after: {
        linesDiscounted: draft.discounted.lines,
        lineDiscountMinor: draft.lines.filter((l) => l.ticketId === null).reduce((s, l) => s + l.lineDiscountMinor, 0),
        orderDiscountMinor: od.amountMinor,
        reasons: draft.discounted.reasons,
      },
    });
  }
  const paymentIds = paymentRows.map((p) => p.id);
  for (const ticketId of ticketIds) {
    await ticketEvent(tx, actor, ticketId, 'payment_recorded', {
      action: 'checkout',
      amountMinor: input.tenders.reduce((s, r) => s + r.amountMinor, 0),
      currency: draft.currency,
      invoice: { id: invoiceId, numberDisplay },
      creditNote: null,
      paymentIds,
      methods: input.tenders.map(methodText),
      balanceDueMinor: cached.balanceDueMinor,
    });
  }
  return { invoiceId, number, numberDisplay, paymentIds, paidMinor: cached.paidMinor, balanceDueMinor: cached.balanceDueMinor };
}
