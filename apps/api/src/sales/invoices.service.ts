/**
 * Invoices and credit notes (§5, §6): list / detail / number lookup, the refundable view, void (E18, E19, G28),
 * refunds as numbered credit notes (RF1–RF3, E20, E21), credit-note detail and the customer's documents (G19).
 */
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  businessDate,
  type CreateRefundInput,
  type CurrencyCode,
  type PaymentForRefund,
  type CustomerInvoicesResponse,
  type DocumentLookupResponse,
  formatTicketNumber,
  hasPermission,
  type InvoiceDetail,
  type InvoiceListQuery,
  type InvoiceListResponse,
  type InvoiceStatus,
  parseDocumentNumberQuery,
  type PaymentMethod,
  type RefundableResponse,
  type RefundDetail,
  refundableLine,
  refundableTenders,
  refundLineAmounts,
  type TaxClass,
  type VoidInvoiceInput,
  voidCheck,
} from '@repairos/contracts';
import {
  applyStockMovements,
  InsufficientStockError,
  nextCreditNoteNumber,
  type Payment,
  Prisma,
  recomputeInvoiceBalance,
  recomputeTicketPayment,
  type ScopedTx,
  sessionExpectedCash,
  TxRetryError,
} from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { apiError, notFound, validationFailed } from '../common/errors';
import { insufficientStock, rethrowStockRace } from '../inventory/stock-write';
import { PrismaService } from '../prisma/prisma.service';
import { ReceiptEmailService } from '../sales-print/sales-print.module';
import { lockCustomers, lockCustomersKeyShare, lockInvoices, lockRegisterSession, lockStatuses, lockTickets } from '../repair/locks';
import { loadShopInfo, refreshCustomerCounters, type ShopInfo } from '../repair/read';
import { ticketEvent } from './issue';
import { businessDay, documentNumber, fmtMoney, type GiveBackIn, methodText, moneyTx, receiptAddress, requireOpenSession, resolveGiveBack, salesSettings, storedValue } from './money';
import { invoiceDetail, invoiceListItems, invoiceVersion, loadInvoice, refundDetail, refundedByLine } from './sales-read';
import { hasAnyRows } from '../common/has-any';

type RefundData = ReturnType<typeof import('@repairos/contracts').CreateRefundInput.parse>;
type VoidData = ReturnType<typeof import('@repairos/contracts').VoidInvoiceInput.parse>;
type ListData = ReturnType<typeof import('@repairos/contracts').InvoiceListQuery.parse>;

const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString('base64url');
function decodeCursor(c: string | undefined): { at: Date; id: string } | null {
  if (!c) return null;
  const [at, id] = Buffer.from(c, 'base64url').toString().split('|');
  const d = new Date(at ?? '');
  if (!id || Number.isNaN(d.getTime())) throw validationFailed([{ path: ['cursor'], message: 'Invalid cursor' }]);
  return { at: d, id };
}

const normPrefix = (p: string) => p.replace(/[-#\s]/g, '').toUpperCase();
const prefixOf = (numberDisplay: string) => normPrefix(numberDisplay.replace(/\d+$/, ''));

/** Invoices / credit notes whose number matches a typed or scanned query (any prefix, E38). */
export async function documentsByNumber(tx: ScopedTx, q: string) {
  const parsed = parseDocumentNumberQuery(q);
  if (!parsed) return { invoices: [], creditNotes: [] };
  const [invoices, creditNotes] = await Promise.all([
    tx.invoice.findMany({ where: { number: parsed.number } }),
    tx.refund.findMany({ where: { number: parsed.number, kind: 'INVOICE' } }),
  ]);
  const ok = (display: string | null) => !parsed.prefix || (display !== null && prefixOf(display) === parsed.prefix);
  return { invoices: invoices.filter((i) => ok(i.numberDisplay)), creditNotes: creditNotes.filter((r) => ok(r.numberDisplay)), prefix: parsed.prefix };
}

interface DepositTender {
  paymentId: string;
  method: PaymentMethod;
  otherMethodId: string | null;
  label: string;
  cardLast4: string | null;
  refundableMinor: number;
  isDeposit: boolean;
  at: string;
}

/**
 * RF1.5: what can still go back by which tender, newest first — the sale tenders net of refunds by method, then the
 * deposits applied (newest first) for what the sale tenders can't cover.
 */
async function originalTenders(tx: ScopedTx, invoiceId: string, ticketIds: string[], depositEffectiveMinor: number, refunded: number): Promise<DepositTender[]> {
  const payments = await tx.payment.findMany({ where: { invoiceId, kind: { in: ['SALE', 'REFUND'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const sale = refundableTenders(payments as unknown as PaymentForRefund[]);
  const saleTotal = payments.filter((p) => p.kind === 'SALE').reduce((s, p) => s + p.amountMinor, 0);
  const at = new Map(payments.map((p) => [p.id, p.createdAt.toISOString()]));
  const out: DepositTender[] = sale.map((t) => ({
    paymentId: t.paymentId,
    method: t.method,
    otherMethodId: t.otherMethodId,
    label: t.methodLabel,
    cardLast4: t.cardLast4,
    refundableMinor: t.refundableMinor,
    isDeposit: false,
    at: at.get(t.paymentId)!,
  }));
  let pool = Math.max(0, depositEffectiveMinor - Math.max(0, refunded - saleTotal));
  if (pool > 0 && ticketIds.length) {
    const deposits = await tx.payment.findMany({ where: { ticketId: { in: ticketIds }, kind: 'DEPOSIT' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    for (const d of deposits) {
      if (pool <= 0) break;
      const take = Math.min(pool, d.amountMinor);
      out.push({ paymentId: d.id, method: d.method as PaymentMethod, otherMethodId: d.otherMethodId, label: d.methodLabel, cardLast4: d.cardLast4, refundableMinor: take, isDeposit: true, at: d.createdAt.toISOString() });
      pool -= take;
    }
  }
  return out.filter((t) => t.refundableMinor > 0);
}

/**
 * RF2 / SA1.5–SA1.6: what each invoice line can still put back on the shelf, decided from the stock the SALE took —
 * not from the product's tracking today (an archived or untracked product still accepts its returns, `allowUntracked`).
 * A retail line: −Σ SALE movements of the line; a ticket part line: the ticket item's net TICKET_USE / TICKET_RETURN.
 * Minus every SALE_RETURN already written for the line. The return's cost is the sale line's `unitCostMinor`.
 */
export async function restockableByLine(
  tx: ScopedTx,
  invoiceId: string,
  lines: readonly { id: string; productId: string | null; ticketItemId: string | null }[],
): Promise<Map<string, number>> {
  const stocked = lines.filter((l) => l.productId);
  if (stocked.length === 0) return new Map();
  const itemIds = stocked.map((l) => l.ticketItemId).filter((x): x is string => !!x);
  const [sales, ticketUse] = await Promise.all([
    tx.stockMovement.findMany({ where: { invoiceId, kind: { in: ['SALE', 'SALE_RETURN'] } }, select: { invoiceLineId: true, kind: true, quantity: true } }),
    itemIds.length
      ? tx.stockMovement.findMany({ where: { ticketItemId: { in: itemIds }, kind: { in: ['TICKET_USE', 'TICKET_RETURN'] } }, select: { ticketItemId: true, productId: true, quantity: true } })
      : [],
  ]);
  const out = new Map<string, number>();
  for (const l of stocked) {
    const own = sales.filter((m) => m.invoiceLineId === l.id);
    const sold = -own.filter((m) => m.kind === 'SALE').reduce((s, m) => s + m.quantity, 0);
    const usedOnTicket = l.ticketItemId ? -ticketUse.filter((m) => m.ticketItemId === l.ticketItemId && m.productId === l.productId).reduce((s, m) => s + m.quantity, 0) : 0;
    const returned = own.filter((m) => m.kind === 'SALE_RETURN').reduce((s, m) => s + m.quantity, 0);
    out.set(l.id, Math.max(0, sold + usedOnTicket - returned));
  }
  return out;
}

/**
 * Did this invoice collect the ticket? Collect at checkout and Collect-unpaid close the ticket in the transaction that
 * issues the invoice, with the same clock (`closedAt` = `issuedAt`); a ticket collected later (after a payment) or
 * reopened and collected again has another `closedAt`, and a void leaves it alone.
 */
function collectedBy(t: { closedAt: Date | null }, inv: { issuedAt: Date }): boolean {
  return t.closedAt !== null && t.closedAt.getTime() === inv.issuedAt.getTime();
}

async function ticketIdsOf(tx: ScopedTx, invoiceId: string): Promise<string[]> {
  const rows = await tx.invoiceLine.findMany({ where: { invoiceId, ticketId: { not: null } }, select: { ticketId: true } });
  return [...new Set(rows.map((r) => r.ticketId!))].sort();
}

@Injectable()
export class InvoicesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ReceiptEmailService) private readonly receipts: ReceiptEmailService,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  // ---------- Reads ----------

  async list(actor: Actor, query: InvoiceListQuery | ListData): Promise<InvoiceListResponse> {
    const q = query as ListData;
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const and: Prisma.InvoiceWhereInput[] = [];
      if (q.from) and.push({ businessDate: { gte: new Date(`${q.from}T00:00:00Z`) } });
      if (q.to) and.push({ businessDate: { lte: new Date(`${q.to}T00:00:00Z`) } });
      if (q.status === 'paid') and.push({ status: 'PAID' });
      if (q.status === 'balance_due') and.push({ balanceDueMinor: { gt: 0 }, voidedAt: null });
      if (q.status === 'refunded') and.push({ status: { in: ['REFUNDED', 'PARTIALLY_REFUNDED'] } });
      if (q.status === 'void') and.push({ voidedAt: { not: null } });
      if (q.registerId) and.push({ registerId: q.registerId });
      if (q.sessionId) and.push({ sessionId: q.sessionId });
      if (q.userId) and.push({ createdByUserId: q.userId });
      if (q.customerId) and.push({ customerId: q.customerId });
      if (q.method) {
        const ids = await tx.payment.findMany({ where: { method: q.method, kind: 'SALE' }, select: { invoiceId: true }, distinct: ['invoiceId'] });
        and.push({ id: { in: ids.map((p) => p.invoiceId!).filter(Boolean) } });
      }
      if (q.q) {
        const found = await documentsByNumber(tx, q.q);
        const ids = [...found.invoices.map((i) => i.id), ...found.creditNotes.map((r) => r.invoiceId!).filter(Boolean)];
        and.push({ OR: [{ id: { in: ids } }, { billToName: { contains: q.q, mode: 'insensitive' } }] });
      }
      const where: Prisma.InvoiceWhereInput = { AND: and };
      const cursor = decodeCursor(q.cursor);
      const rows = await tx.invoice.findMany({
        where: cursor ? { AND: [...and, { OR: [{ issuedAt: { lt: cursor.at } }, { issuedAt: cursor.at, id: { lt: cursor.id } }] }] } : where,
        orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      });
      const page = rows.slice(0, q.limit);
      const owed = await tx.invoice.aggregate({ where: { AND: [...and, { voidedAt: null }] }, _sum: { balanceDueMinor: true } });
      return {
        items: await invoiceListItems(tx, page, shop.prefix),
        nextCursor: rows.length > q.limit ? encodeCursor(page[page.length - 1]!.issuedAt, page[page.length - 1]!.id) : null,
        owedTotalMinor: owed._sum.balanceDueMinor ?? 0,
        // Sprint 6 (G17): voided invoices count (they were issued); credit notes always belong to an invoice.
        hasAny: await hasAnyRows({ itemCount: page.length, cursor: q.cursor }, () => tx.invoice.findFirst({ select: { id: true } })),
      };
    });
  }

  async detail(actor: Actor, id: string): Promise<InvoiceDetail> {
    return this.db(actor).tx(async (tx) => invoiceDetail(tx, actor, id, await loadShopInfo(tx)));
  }

  async lookup(actor: Actor, number: string): Promise<DocumentLookupResponse> {
    return this.db(actor).tx(async (tx) => {
      const found = await documentsByNumber(tx, number);
      const inv = found.invoices[0];
      const cn = found.creditNotes[0];
      // Both share the number: a typed prefix decides; without one the invoice wins.
      if (inv && (!cn || !found.prefix || prefixOf(inv.numberDisplay) === found.prefix)) return { kind: 'invoice', id: inv.id, numberDisplay: inv.numberDisplay };
      if (cn) return { kind: 'credit_note', id: cn.id, numberDisplay: cn.numberDisplay! };
      throw apiError('INVOICE_NOT_FOUND');
    });
  }

  async refund(actor: Actor, id: string): Promise<RefundDetail> {
    return this.db(actor).tx(async (tx) => refundDetail(tx, id, await loadShopInfo(tx)));
  }

  async refundable(actor: Actor, id: string, now = new Date()): Promise<RefundableResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      return this.refundableIn(tx, shop, id, now);
    });
  }

  private async refundableIn(tx: ScopedTx, shop: ShopInfo, id: string, now: Date): Promise<RefundableResponse> {
    const inv = await loadInvoice(tx, id);
    const lines = await tx.invoiceLine.findMany({ where: { invoiceId: id }, orderBy: { position: 'asc' } });
    const refunded = await refundedByLine(tx, lines.map((l) => l.id));
    const ticketIds = [...new Set(lines.map((l) => l.ticketId).filter((x): x is string => !!x))];
    const [tickets, restockable, depositReturns] = await Promise.all([
      ticketIds.length ? tx.ticket.findMany({ where: { id: { in: ticketIds } }, select: { id: true, number: true } }) : [],
      restockableByLine(tx, id, lines),
      tx.payment.aggregate({ where: { invoiceId: id, kind: 'DEPOSIT_RETURN' }, _sum: { amountMinor: true } }),
    ]);
    const ticketNo = new Map(tickets.map((t) => [t.id, t.number]));
    const today = businessDate(now, shop.timezone);
    const sold = inv.businessDate.toISOString().slice(0, 10);
    const depositEffective = inv.depositsAppliedMinor + (depositReturns._sum.amountMinor ?? 0);
    return {
      invoiceId: inv.id,
      numberDisplay: inv.numberDisplay,
      issuedAt: inv.issuedAt.toISOString(),
      daysSinceSale: Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${sold}T00:00:00Z`)) / 86_400_000),
      version: await invoiceVersion(tx, inv),
      lines: lines.map((l) => {
        const left = refundableLine(l, refunded.get(l.id) ?? []);
        // The line took stock when sold (SALE, or the ticket's use of the part), so it can go back — even if the
        // product was archived or stopped tracking since (story §6.2 edge cases, SA1.6).
        const isTracked = (restockable.get(l.id) ?? 0) > 0;
        const isTicketPart = !!l.ticketId && !!l.productId;
        return {
          invoiceLineId: l.id,
          description: l.description,
          ticketNumberLabel: l.ticketId ? formatTicketNumber(shop.prefix, ticketNo.get(l.ticketId) ?? 0) : null,
          quantity: l.quantity,
          refundedQuantity: left.quantityRefunded,
          remainingQty: left.quantityRemaining,
          totalMinor: l.totalMinor,
          remainingAmountMinor: left.totalRemainingMinor,
          quantityCreditsMinor: Array.from({ length: left.quantityRemaining }, (_, k) => {
            const r = refundLineAmounts(
              { id: l.id, quantity: l.quantity, netMinor: l.netMinor, taxMinor: l.taxMinor, totalMinor: l.totalMinor, taxClass: l.taxClass as TaxClass, rateMilliPct: l.rateMilliPct },
              refunded.get(l.id) ?? [],
              { quantity: k + 1 },
              inv.currency as CurrencyCode,
            );
            return r.ok ? r.totalMinor : 0;
          }),
          taxRateName: l.taxRateName,
          rateMilliPct: l.rateMilliPct,
          isTracked,
          isTicketPart,
          // RF2.2: retail stock goes back by default; parts fitted on a ticket don't (usually faulty or used).
          restockDefault: isTracked && !isTicketPart,
        };
      }),
      originalTenders: inv.voidedAt ? [] : await originalTenders(tx, id, ticketIds, depositEffective, inv.refundedMinor),
      maxPayOutMinor: inv.voidedAt ? 0 : Math.max(0, inv.paidMinor - inv.refundedMinor),
      balanceDueMinor: inv.balanceDueMinor,
    };
  }

  // ---------- Void (§6.1, E18, E19, G28) ----------

  async void(actor: Actor, id: string, input: VoidInvoiceInput | VoidData, key: string | undefined, now = new Date()) {
    const data = input as VoidData;
    return moneyTx<InvoiceDetail>(this.prisma, actor, 'sales.void', key, { invoiceId: id, ...data }, async (tx) => {
      const pre = await loadInvoice(tx, id);
      // G28: the void reverses money in the invoice's own session, which must still be open.
      const session = await lockRegisterSession(tx, pre.sessionId, 'share');
      const shop = await loadShopInfo(tx);
      const ticketIds = await ticketIdsOf(tx, id);
      const before = ticketIds.length
        ? await tx.ticket.findMany({ where: { id: { in: ticketIds } }, select: { id: true, statusId: true, statusIdBeforeClose: true, customerId: true, closedAt: true } })
        : [];
      await lockStatuses(tx, before.flatMap((t) => [t.statusId, t.statusIdBeforeClose]), 'share');
      // Level 3: FOR UPDATE when a ticket may be un-collected (its customer's counters are refreshed), else KEY SHARE
      // (the invoice only needs its customer FK to stay put against a concurrent erase).
      const mayUncollect = before.some((t) => collectedBy(t, pre));
      const customers = [pre.customerId, ...before.map((t) => t.customerId)];
      if (mayUncollect) await lockCustomers(tx, customers);
      else await lockCustomersKeyShare(tx, customers);
      await lockTickets(tx, ticketIds, 'update');
      await lockInvoices(tx, [id]);
      const inv = await loadInvoice(tx, id);
      const tickets = ticketIds.length ? await tx.ticket.findMany({ where: { id: { in: ticketIds } } }) : [];
      for (const t of tickets) {
        const b = before.find((x) => x.id === t.id);
        if (!b || b.statusId !== t.statusId || b.customerId !== t.customerId || collectedBy(b, inv) !== collectedBy(t, inv)) {
          throw new TxRetryError('ticket changed before its lock');
        }
      }
      const [refunds, payments] = await Promise.all([tx.refund.count({ where: { invoiceId: id } }), tx.payment.findMany({ where: { invoiceId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })]);
      const check = voidCheck({
        voided: inv.voidedAt !== null,
        sessionOpen: session?.status === 'OPEN',
        hasRefunds: refunds > 0,
        hasLaterPayments: payments.some((p) => p.kind === 'SALE' && p.createdAt.getTime() > inv.issuedAt.getTime()),
        canRefund: hasPermission(actor.role, 'pos.refund'),
        isCreator: inv.createdByUserId === actor.userId,
        issuedAt: inv.issuedAt,
        now,
      });
      if (!check.ok) throw apiError('VOID_NOT_ALLOWED', undefined, undefined, { reason: check.reason });

      // Un-collect only the tickets THIS invoice collected (PU1.3: collect at checkout, or Collect-unpaid issuing it):
      // back to the status they were in before, with the status history (`status_changed`) like any status move.
      const collected = new Set((await tx.ticketStatus.findMany({ where: { systemRole: 'COLLECTED' }, select: { id: true } })).map((s) => s.id));
      const undo: typeof tickets = [];
      for (const t of tickets.filter((x) => collected.has(x.statusId) && x.statusIdBeforeClose && collectedBy(x, inv))) {
        const back = await tx.ticketStatus.findFirst({ where: { id: t.statusIdBeforeClose! } });
        if (!back) continue;
        await tx.ticket.update({
          where: { id: t.id },
          data: { statusId: back.id, statusCategory: back.category, statusChangedAt: now, closedAt: null, statusIdBeforeClose: null, version: { increment: 1 } },
        });
        await ticketEvent(tx, actor, t.id, 'status_changed', { fromStatusId: t.statusId, toStatusId: back.id, notifyPending: false });
        undo.push(t);
      }

      // SA1.5: retail stock sold on this invoice goes back (SALE_RETURN, products → levels in the helper).
      const sales = await tx.stockMovement.findMany({ where: { invoiceId: id, kind: { in: ['SALE', 'SALE_RETURN'] } } });
      const lineCost = new Map((await tx.invoiceLine.findMany({ where: { invoiceId: id }, select: { id: true, unitCostMinor: true } })).map((l) => [l.id, l.unitCostMinor]));
      const net = new Map<string, { productId: string; quantity: number }>();
      for (const m of sales) {
        const cur = net.get(m.invoiceLineId!) ?? { productId: m.productId, quantity: 0 };
        cur.quantity += m.quantity;
        net.set(m.invoiceLineId!, cur);
      }
      const moves = [...net].filter(([, v]) => v.quantity < 0).map(([lineId, v]) => ({
        productId: v.productId,
        kind: 'SALE_RETURN' as const,
        quantity: -v.quantity,
        // SA1.6: the return carries the original sale line's cost (the average is not changed).
        unitCostMinor: lineCost.get(lineId) ?? null,
        invoiceId: id,
        invoiceLineId: lineId,
      }));
      if (moves.length) {
        try {
          await applyStockMovements(tx, { shopId: actor.shopId, userId: actor.userId, preventNegative: false, allowUntracked: true }, moves);
        } catch (e) {
          rethrowStockRace(e);
        }
      }

      await tx.invoice.update({ where: { id }, data: { voidedAt: now, voidedByUserId: actor.userId, voidReason: data.reason, voidNote: data.note ?? null } });
      await recomputeInvoiceBalance(tx, id);
      await recomputeTicketPayment(tx, ticketIds);
      if (undo.length) await refreshCustomerCounters(tx, [...new Set(undo.map((t) => t.customerId))]);
      const sale = payments.filter((p) => p.kind === 'SALE');
      const reversed = sale.reduce((s, p) => s + p.amountMinor, 0);
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'invoice.voided',
        entityId: id,
        after: { reason: data.reason, paymentIds: sale.map((p) => p.id), reversedMinor: reversed },
      });
      const undone = new Set(undo.map((t) => t.id));
      for (const t of tickets) {
        const after = await tx.ticket.findFirst({ where: { id: t.id }, select: { balanceDueMinor: true } });
        await ticketEvent(tx, actor, t.id, 'payment_recorded', {
          action: 'void',
          amountMinor: reversed,
          currency: inv.currency as CurrencyCode,
          invoice: { id, numberDisplay: inv.numberDisplay },
          creditNote: null,
          paymentIds: sale.map((p) => p.id),
          methods: sale.map((p) => methodText(p)),
          balanceDueMinor: after?.balanceDueMinor ?? 0,
          ...(undone.has(t.id) ? { collectionUndone: true } : {}),
        });
      }
      return { status: 200, resultId: id, body: await invoiceDetail(tx, actor, id, shop, now) };
    }, async (tx, invoiceId) => invoiceDetail(tx, actor, invoiceId, await loadShopInfo(tx), now));
  }

  // ---------- Refunds (§6.2, RF1–RF3) ----------

  async createRefund(actor: Actor, invoiceId: string, input: CreateRefundInput | RefundData, key: string | undefined, now = new Date()) {
    const data = input as RefundData;
    return moneyTx<RefundDetail>(this.prisma, actor, 'sales.refund', key, { invoiceId, ...data }, async (tx) => {
      const session = await requireOpenSession(tx, data.sessionId);
      const shop = await loadShopInfo(tx);
      const settings = await salesSettings(tx);
      const pre = await loadInvoice(tx, invoiceId);
      const ticketIds = await ticketIdsOf(tx, invoiceId);
      const before = ticketIds.length ? await tx.ticket.findMany({ where: { id: { in: ticketIds } }, select: { statusId: true, customerId: true } }) : [];
      await lockStatuses(tx, before.map((t) => t.statusId), 'share');
      // Level 3 KEY SHARE: the credit note and payments only reference the customer (erase waits, or goes first).
      await lockCustomersKeyShare(tx, [pre.customerId, ...before.map((t) => t.customerId)]);
      await lockTickets(tx, ticketIds, 'update');
      await lockInvoices(tx, [invoiceId]);
      const inv = await loadInvoice(tx, invoiceId);
      if (inv.voidedAt) throw apiError('INVOICE_VOID');
      if ((await invoiceVersion(tx, inv)) !== data.version) throw apiError('STALE_RECORD');
      const currency = inv.currency as CurrencyCode;
      const money = { currency, locale: shop.locale };
      const customerEmail = inv.customerId ? await tx.customer.findFirst({ where: { id: inv.customerId, erasedAt: null }, select: { email: true } }) : null;
      const emailTo = receiptAddress(data.email, inv.billToEmail ?? customerEmail?.email);

      const lines = await tx.invoiceLine.findMany({ where: { invoiceId }, orderBy: { position: 'asc' } });
      const lineBy = new Map(lines.map((l) => [l.id, l]));
      const earlier = await refundedByLine(tx, lines.map((l) => l.id));
      const products = await tx.product.findMany({ where: { id: { in: lines.map((l) => l.productId).filter((x): x is string => !!x) } }, select: { id: true, name: true } });
      const restockable = await restockableByLine(tx, invoiceId, lines);
      const seen = new Set<string>();
      const parts = data.lines.map((req, i) => {
        const l = lineBy.get(req.invoiceLineId);
        if (!l || seen.has(req.invoiceLineId)) throw validationFailed([{ path: ['lines', i, 'invoiceLineId'], message: 'Choose a line of this invoice' }]);
        seen.add(req.invoiceLineId);
        const r = refundLineAmounts(
          { id: l.id, quantity: l.quantity, netMinor: l.netMinor, taxMinor: l.taxMinor, totalMinor: l.totalMinor, taxClass: l.taxClass as TaxClass, rateMilliPct: l.rateMilliPct },
          earlier.get(l.id) ?? [],
          req.quantity !== undefined ? { quantity: req.quantity } : { amountMinor: req.amountMinor! },
          currency,
        );
        if (!r.ok) {
          if (r.code === 'REFUND_EXCEEDS') throw apiError('REFUND_EXCEEDS', undefined, undefined, { path: ['lines', i] });
          throw validationFailed([{ path: ['lines', i], message: 'Check the amount' }]);
        }
        // Restock is decided by the stock the sale took (not today's tracking flag); never on an amount-only refund.
        if (req.restock && (!l.productId || r.quantity === 0 || r.quantity > (restockable.get(l.id) ?? 0))) {
          throw validationFailed([{ path: ['lines', i, 'restock'], message: 'Only stocked items refunded by quantity go back to stock' }]);
        }
        return { line: l, amounts: r, restock: req.restock ? r.quantity : 0 };
      });
      const credit = parts.reduce((s, p) => s + p.amounts.totalMinor, 0);
      // A 0-price line (an included part) can be refunded for restocking only: a credit note of 0 (story §6.2).
      if (credit <= 0 && !parts.some((p) => p.restock > 0)) throw validationFailed([{ path: ['lines'], message: 'Choose something to refund' }]);

      // E20: the credit reduces the balance due first; the rest goes back, capped at what was received.
      const balanceReduced = Math.min(credit, inv.balanceDueMinor);
      const maxOut = Math.max(0, inv.paidMinor - inv.refundedMinor);
      const paidOut = Math.min(credit - balanceReduced, maxOut);
      const back = resolveGiveBack(data.tenders as GiveBackIn[], settings, money);
      if (back.totalMinor !== paidOut) throw apiError('REFUND_TENDER_MISMATCH', { amount: fmtMoney(paidOut, money) }, undefined, { paidOutMinor: paidOut });
      // R8 / G5: operators learn only whether the cash out is more than the drawer should hold.
      const cashOut = back.rows.filter((r) => r.method === 'CASH').reduce((s, r) => s - r.amountMinor, 0);
      const exceedsExpectedCash = cashOut > 0 && cashOut > (await sessionExpectedCash(tx, session.id));

      // RF2: restock through the ledger (products → levels); untracked lines never move.
      const refundId = randomUUID();
      const restock = parts.filter((p) => p.restock > 0);
      if (restock.length) {
        try {
          await applyStockMovements(
            tx,
            // SA1.6: untracked / archived products accept returns; the return carries the sale line's cost.
            { shopId: actor.shopId, userId: actor.userId, preventNegative: false, allowUntracked: true },
            restock.map((p) => ({
              productId: p.line.productId!,
              kind: 'SALE_RETURN' as const,
              quantity: p.restock,
              unitCostMinor: p.line.unitCostMinor,
              invoiceId,
              invoiceLineId: p.line.id,
              refundId,
            })),
          );
        } catch (e) {
          if (e instanceof InsufficientStockError) insufficientStock(e, new Map(products.map((p) => [p.id, p.name])));
          rethrowStockRace(e);
        }
      }

      // E1: the credit-note number LAST (6c).
      const { number, prefix } = await nextCreditNoteNumber(tx, actor.shopId);
      const numberDisplay = documentNumber(prefix, number);
      const day = businessDay(now, shop.timezone);
      const net = parts.reduce((s, p) => s + p.amounts.netMinor, 0);
      await tx.refund.create({
        data: {
          id: refundId,
          shopId: actor.shopId,
          kind: 'INVOICE',
          number,
          numberDisplay,
          invoiceId,
          ticketId: null,
          customerId: inv.customerId,
          billToName: inv.billToName,
          billToAddress: inv.billToAddress,
          billToEmail: inv.billToEmail,
          buyerTaxId: inv.buyerTaxId,
          reason: data.reason,
          note: data.note ?? null,
          netMinor: net,
          taxMinor: credit - net,
          totalMinor: credit,
          paidOutMinor: paidOut,
          balanceReducedMinor: balanceReduced,
          sessionId: session.id,
          registerId: session.registerId,
          businessDate: day.date,
          createdByUserId: actor.userId,
          createdAt: now,
        },
      });
      await tx.refundLine.createMany({
        data: parts.map((p) => ({
          shopId: actor.shopId,
          refundId,
          invoiceLineId: p.line.id,
          quantity: p.amounts.quantity,
          netMinor: p.amounts.netMinor,
          taxMinor: p.amounts.taxMinor,
          totalMinor: p.amounts.totalMinor,
          taxRateName: p.line.taxRateName,
          rateMilliPct: p.line.rateMilliPct,
          restockedQuantity: p.restock,
          createdAt: now,
        })),
      });
      const rows = back.rows.map((r) => ({
        ...r,
        id: randomUUID(),
        shopId: actor.shopId,
        kind: 'REFUND',
        invoiceId,
        refundId,
        ticketId: null,
        customerId: inv.customerId,
        sessionId: session.id,
        registerId: session.registerId,
        businessDate: day.date,
        createdByUserId: actor.userId,
        createdAt: now,
      }));
      if (rows.length) await tx.payment.createMany({ data: rows });
      const cached = await recomputeInvoiceBalance(tx, invoiceId);
      await recomputeTicketPayment(tx, ticketIds);
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'refund.issued',
        entityId: refundId,
        after: {
          number,
          totalMinor: credit,
          lineCount: parts.length,
          restockedUnits: parts.reduce((s, p) => s + p.restock, 0),
          methods: back.rows.map((r) => r.method),
          reason: data.reason,
        },
      });
      for (const tid of ticketIds) {
        await ticketEvent(tx, actor, tid, 'payment_recorded', {
          action: 'refund',
          amountMinor: paidOut,
          currency,
          invoice: { id: invoiceId, numberDisplay: inv.numberDisplay },
          creditNote: { id: refundId, numberDisplay },
          paymentIds: rows.map((r) => r.id),
          methods: back.rows.map(methodText),
          balanceDueMinor: cached.balanceDueMinor,
        });
      }
      if (emailTo) await this.receipts.queueInTx(tx, actor, { refundId }, { to: emailTo }, now);
      const detail = await refundDetail(tx, refundId, shop);
      const facts = { emailQueued: emailTo !== null, exceedsExpectedCash };
      return { status: 201, resultId: refundId, body: { ...detail, ...facts }, stored: facts };
    }, async (tx, refundId, stored) => ({
      ...(await refundDetail(tx, refundId, await loadShopInfo(tx))),
      emailQueued: storedValue(stored, 'emailQueued', false),
      exceedsExpectedCash: storedValue(stored, 'exceedsExpectedCash', false),
    }));
  }

  // ---------- Customer documents (G19, contract ask 7) ----------

  async customerDocuments(actor: Actor, customerId: string, cursor: string | undefined, limit = 25, now = new Date()): Promise<CustomerInvoicesResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const c = await tx.customer.findFirst({ where: { id: customerId }, select: { id: true } });
      if (!c) throw notFound();
      const cur = decodeCursor(cursor);
      const before = <T extends { id: string }>(at: Date, r: T) => !cur || at < cur.at || (at.getTime() === cur.at.getTime() && r.id < cur.id);
      const [invoices, deposits, refunds] = await Promise.all([
        tx.invoice.findMany({ where: { customerId }, orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }] }),
        tx.payment.findMany({ where: { customerId, kind: 'DEPOSIT' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
        tx.refund.findMany({ where: { customerId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      ]);
      const ticketIds = new Set<string>();
      for (const d of deposits) ticketIds.add(d.ticketId!);
      for (const r of refunds) if (r.ticketId) ticketIds.add(r.ticketId);
      const lineTickets = invoices.length
        ? await tx.invoiceLine.findMany({ where: { invoiceId: { in: invoices.map((i) => i.id) }, ticketId: { not: null } }, select: { invoiceId: true, ticketId: true } })
        : [];
      for (const l of lineTickets) ticketIds.add(l.ticketId!);
      const tickets = ticketIds.size ? await tx.ticket.findMany({ where: { id: { in: [...ticketIds] } }, select: { id: true, number: true } }) : [];
      const tref = (id: string) => ({ id, numberLabel: formatTicketNumber(shop.prefix, tickets.find((t) => t.id === id)?.number ?? 0) });
      const invTickets = (invoiceId: string) => [...new Set(lineTickets.filter((l) => l.invoiceId === invoiceId).map((l) => l.ticketId!))].map(tref);
      const docs: (CustomerInvoicesResponse['items'][number] & { sortAt: Date })[] = [
        ...invoices.map((i) => ({
          kind: 'INVOICE' as const,
          id: i.id,
          at: i.issuedAt.toISOString(),
          sortAt: i.issuedAt,
          label: i.numberDisplay,
          tickets: invTickets(i.id),
          totalMinor: i.totalMinor,
          balanceDueMinor: i.balanceDueMinor,
          status: i.status as InvoiceStatus,
        })),
        ...deposits.map((d: Payment) => ({
          kind: 'DEPOSIT' as const,
          id: d.id,
          at: d.createdAt.toISOString(),
          sortAt: d.createdAt,
          label: 'Deposit',
          tickets: [tref(d.ticketId!)],
          totalMinor: d.amountMinor,
          balanceDueMinor: null,
          status: null,
        })),
        ...refunds.map((r) => ({
          kind: 'CREDIT_NOTE' as const,
          id: r.id,
          at: r.createdAt.toISOString(),
          sortAt: r.createdAt,
          label: r.numberDisplay ?? 'Deposit refund',
          tickets: r.ticketId ? [tref(r.ticketId)] : [],
          totalMinor: r.kind === 'DEPOSIT' ? r.paidOutMinor : r.totalMinor,
          balanceDueMinor: null,
          status: null,
        })),
      ]
        .filter((d) => before(d.sortAt, d))
        .sort((a, b) => b.sortAt.getTime() - a.sortAt.getTime() || (a.id < b.id ? 1 : -1));
      const page = docs.slice(0, limit);
      const year = businessDate(now, shop.timezone).slice(0, 4);
      const paid = await tx.payment.aggregate({
        where: { customerId, businessDate: { gte: new Date(`${year}-01-01T00:00:00Z`), lte: new Date(`${year}-12-31T00:00:00Z`) } },
        _sum: { amountMinor: true },
      });
      const voided = new Set(invoices.filter((i) => i.voidedAt).map((i) => i.id));
      const voidedSales = await tx.payment.aggregate({
        where: { customerId, kind: 'SALE', invoiceId: { in: [...voided] }, businessDate: { gte: new Date(`${year}-01-01T00:00:00Z`), lte: new Date(`${year}-12-31T00:00:00Z`) } },
        _sum: { amountMinor: true },
      });
      return {
        items: page.map(({ sortAt: _s, ...d }) => d),
        nextCursor: docs.length > limit ? encodeCursor(page[page.length - 1]!.sortAt, page[page.length - 1]!.id) : null,
        owedMinor: invoices.filter((i) => !i.voidedAt).reduce((s, i) => s + i.balanceDueMinor, 0),
        paidThisYearMinor: (paid._sum.amountMinor ?? 0) - (voided.size ? (voidedSales._sum.amountMinor ?? 0) : 0),
        invoiceCount: invoices.filter((i) => !i.voidedAt).length,
      };
    });
  }
}

