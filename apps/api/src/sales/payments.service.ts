/**
 * Deposits (§4 PY4, E22–E24, E28), later payments on an invoice balance (PY3) and deposit refunds, including the
 * one inside ticket Cancel. Every write: Idempotency-Key, open session FOR SHARE, README lock order, audit.
 */
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type CurrencyCode,
  type DepositRefundInput,
  type DepositResponse,
  hasPermission,
  type InvoicePaymentResponse,
  maxDepositMinor,
  type RefundDetail,
  type RefundReason,
  type TakeDepositInput,
  type TakeInvoicePaymentInput,
  type TicketPaymentState,
} from '@repairos/contracts';
import { recomputeInvoiceBalance, recomputeTicketPayment, type ScopedTx, type Ticket, TxRetryError } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { apiError, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { ReceiptEmailService } from '../sales-print/sales-print.module';
import { lockCustomersKeyShare, lockInvoices, lockTickets } from '../repair/locks';
import { loadShopInfo, type ShopInfo } from '../repair/read';
import { billToSnapshot, ticketEvent } from './issue';
import {
  businessDay,
  fmtMoney,
  type GiveBackIn,
  methodText,
  moneyTx,
  type OpenSession,
  receiptAddress,
  requireOpenSession,
  resolveGiveBack,
  resolveTenders,
  salesSettings,
  storedValue,
  type TenderIn,
} from './money';
import { assertPaidBeforeWithinImportedDeposit } from './paid-before';
import { invoiceDetail, loadInvoice, paymentDtos, refundDetail } from './sales-read';

type DepositData = ReturnType<typeof import('@repairos/contracts').TakeDepositInput.parse>;
type InvoicePaymentData = ReturnType<typeof import('@repairos/contracts').TakeInvoicePaymentInput.parse>;
type DepositRefundData = ReturnType<typeof import('@repairos/contracts').DepositRefundInput.parse>;

async function netDepositOf(tx: ScopedTx, ticketId: string) {
  const rows = await tx.payment.findMany({ where: { ticketId, kind: { in: ['DEPOSIT', 'DEPOSIT_RETURN'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  return { rows, net: rows.reduce((s, p) => s + p.amountMinor, 0) };
}

/**
 * Level 3 → 4: KEY SHARE on the ticket's customer (the deposit / deposit refund references it; an erase takes it FOR
 * UPDATE, so the FK lock must not come after the ticket lock), then the ticket FOR NO KEY UPDATE, re-read.
 */
async function lockedTicket(tx: ScopedTx, id: string): Promise<Ticket> {
  const pre = await tx.ticket.findFirst({ where: { id }, select: { customerId: true } });
  if (!pre) throw notFound();
  await lockCustomersKeyShare(tx, [pre.customerId]);
  await lockTickets(tx, [id], 'update');
  const t = await tx.ticket.findFirst({ where: { id } });
  if (!t) throw notFound();
  if (t.customerId !== pre.customerId) throw new TxRetryError('ticket customer changed before its lock');
  return t;
}

/** 409 TICKET_INVOICED when the ticket has a non-void invoice. */
export async function refuseInvoicedTicket(tx: ScopedTx, t: Pick<Ticket, 'invoiceId'>): Promise<void> {
  if (!t.invoiceId) return;
  const inv = await tx.invoice.findFirst({ where: { id: t.invoiceId }, select: { numberDisplay: true, voidedAt: true } });
  if (inv && !inv.voidedAt) throw apiError('TICKET_INVOICED', { invoice: inv.numberDisplay });
}

/**
 * Gives a ticket's deposits back (kind DEPOSIT credit record, no number, E28): DEPOSIT_RETURN rows linked to the
 * refund. `full`: the whole net deposit must go back (ticket Cancel). `methodCheck`: without `pos.refund`, each method can
 * give back at most the net deposit taken by that method (E24).
 */
export async function refundDepositInTx(
  tx: ScopedTx,
  actor: Actor,
  shop: ShopInfo,
  t: Ticket,
  session: OpenSession,
  input: { tenders: GiveBackIn[]; reason: RefundReason; note: string | null },
  opts: { full: boolean; methodCheck: boolean; now: Date },
): Promise<{ refundId: string; paymentIds: string[]; paidOutMinor: number }> {
  const settings = await salesSettings(tx);
  const money = { currency: t.currency as CurrencyCode, locale: shop.locale };
  const { rows: deposits, net } = await netDepositOf(tx, t.id);
  if (net <= 0) throw apiError('REFUND_TENDER_MISMATCH', { amount: fmtMoney(0, money) });
  const back = resolveGiveBack(input.tenders, settings, money);
  if (back.totalMinor > net || (opts.full && back.totalMinor !== net) || back.totalMinor <= 0) {
    throw apiError('REFUND_TENDER_MISMATCH', { amount: fmtMoney(net, money) });
  }
  if (opts.methodCheck && !hasPermission(actor.role, 'pos.refund')) {
    // Per method (method + custom method id): deposits taken − earlier give-backs. Each give-back row must stay within
    // what is left on that method, so a card deposit can't leave the drawer as cash (E24).
    const key = (r: { method: string; otherMethodId: string | null }) => `${r.method}:${r.otherMethodId ?? ''}`;
    const left = new Map<string, number>();
    for (const d of deposits) left.set(key(d), (left.get(key(d)) ?? 0) + d.amountMinor);
    for (const r of back.rows) {
      const k = key(r);
      const remaining = (left.get(k) ?? 0) + r.amountMinor; // r.amountMinor is negative (money out)
      if (remaining < 0) throw forbidden('Only an owner or manager can give a deposit back by another method.');
      left.set(k, remaining);
    }
  }
  const customer = t.customerId ? await tx.customer.findFirst({ where: { id: t.customerId } }) : null;
  const bill = billToSnapshot(customer);
  const day = businessDay(opts.now, shop.timezone);
  const refundId = randomUUID();
  await tx.refund.create({
    data: {
      id: refundId,
      shopId: actor.shopId,
      kind: 'DEPOSIT',
      ticketId: t.id,
      customerId: t.customerId,
      billToName: bill.billToName,
      billToAddress: bill.billToAddress,
      reason: input.reason,
      note: input.note,
      netMinor: 0,
      taxMinor: 0,
      totalMinor: 0,
      paidOutMinor: back.totalMinor,
      balanceReducedMinor: 0,
      sessionId: session.id,
      registerId: session.registerId,
      businessDate: day.date,
      createdByUserId: actor.userId,
      createdAt: opts.now,
    },
  });
  const rows = back.rows.map((r) => ({
    ...r,
    id: randomUUID(),
    shopId: actor.shopId,
    kind: 'DEPOSIT_RETURN',
    ticketId: t.id,
    refundId,
    invoiceId: null,
    customerId: t.customerId,
    sessionId: session.id,
    registerId: session.registerId,
    businessDate: day.date,
    createdByUserId: actor.userId,
    createdAt: opts.now,
  }));
  await tx.payment.createMany({ data: rows });
  await recomputeTicketPayment(tx, [t.id]);
  await writeAudit(tx, {
    shopId: actor.shopId,
    actorUserId: actor.userId,
    action: 'deposit.refunded',
    entityId: refundId,
    after: { number: null, totalMinor: back.totalMinor, methods: back.rows.map((r) => r.method), reason: input.reason },
  });
  const after = await tx.ticket.findFirst({ where: { id: t.id }, select: { balanceDueMinor: true } });
  await ticketEvent(tx, actor, t.id, 'payment_recorded', {
    action: 'deposit_refund',
    amountMinor: back.totalMinor,
    currency: t.currency as CurrencyCode,
    invoice: null,
    creditNote: null,
    paymentIds: rows.map((r) => r.id),
    methods: back.rows.map(methodText),
    balanceDueMinor: after?.balanceDueMinor ?? 0,
  });
  return { refundId, paymentIds: rows.map((r) => r.id), paidOutMinor: back.totalMinor };
}

@Injectable()
export class PaymentsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ReceiptEmailService) private readonly receipts: ReceiptEmailService,
  ) {}

  private async customerEmail(tx: ScopedTx, customerId: string | null): Promise<string | null> {
    if (!customerId) return null;
    const c = await tx.customer.findFirst({ where: { id: customerId }, select: { email: true, erasedAt: true } });
    return c && !c.erasedAt ? c.email : null;
  }

  /** POST /tickets/:id/deposits (PY4): key → session → ticket. */
  async takeDeposit(actor: Actor, ticketId: string, input: TakeDepositInput | DepositData, key: string | undefined, now = new Date()) {
    const data = input as DepositData;
    return moneyTx<DepositResponse>(this.prisma, actor, 'sales.deposit', key, { ticketId, ...data }, async (tx) => {
      const session = await requireOpenSession(tx, data.sessionId);
      const shop = await loadShopInfo(tx);
      const settings = await salesSettings(tx);
      const t = await lockedTicket(tx, ticketId);
      if (t.statusCategory === 'CLOSED') throw apiError('TICKET_CLOSED');
      await refuseInvoicedTicket(tx, t);
      const money = { currency: t.currency as CurrencyCode, locale: shop.locale };
      const emailTo = receiptAddress(data.email, await this.customerEmail(tx, t.customerId));
      const { net } = await netDepositOf(tx, t.id);
      const max = maxDepositMinor(t.quoteTotalMinor, Math.max(0, net), money.currency);
      const tender = data.tender as TenderIn;
      if (tender.amountMinor > max) {
        throw apiError('DEPOSIT_EXCEEDS_QUOTE', { quote: fmtMoney(t.quoteTotalMinor ?? max + net, money), paid: fmtMoney(Math.max(0, net), money) }, undefined, { maxMinor: max });
      }
      // Deposits are never rounded (E22): the amount is what is recorded; cash change is tendered − amount.
      const r = resolveTenders([tender], tender.amountMinor, settings, money, { rounding: false });
      // N6: "Paid before RepairOS" only up to this ticket's imported deposit (ticket locked above).
      await assertPaidBeforeWithinImportedDeposit(tx, settings, r.rows, [t.id], money);
      const row = r.rows[0]!;
      const day = businessDay(now, shop.timezone);
      const payment = await tx.payment.create({
        data: {
          ...row,
          id: randomUUID(),
          shopId: actor.shopId,
          kind: 'DEPOSIT',
          ticketId: t.id,
          invoiceId: null,
          refundId: null,
          customerId: t.customerId,
          sessionId: session.id,
          registerId: session.registerId,
          businessDate: day.date,
          createdByUserId: actor.userId,
          createdAt: now,
        },
      });
      await recomputeTicketPayment(tx, [t.id]);
      const after = (await tx.ticket.findFirst({ where: { id: t.id } }))!;
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'deposit.recorded',
        entityId: payment.id,
        after: { ticketId: t.id, method: row.method, amountMinor: row.amountMinor },
      });
      await ticketEvent(tx, actor, t.id, 'payment_recorded', {
        action: 'deposit',
        amountMinor: row.amountMinor,
        currency: money.currency,
        invoice: null,
        creditNote: null,
        paymentIds: [payment.id],
        methods: [methodText(row)],
        balanceDueMinor: after.balanceDueMinor,
      });
      if (emailTo) await this.receipts.queueInTx(tx, actor, { paymentId: payment.id }, { to: emailTo }, now);
      const [dto] = await paymentDtos(tx, [payment]);
      const facts = {
        changeMinor: r.changeMinor,
        depositNetMinor: after.depositMinor,
        ticketPaymentState: after.paymentState as TicketPaymentState,
        emailQueued: emailTo !== null,
      };
      return { status: 201, resultId: payment.id, body: { payment: dto!, ...facts }, stored: facts };
    }, async (tx, paymentId, stored) => {
      const payment = await tx.payment.findFirst({ where: { id: paymentId } });
      if (!payment) throw notFound();
      const [dto] = await paymentDtos(tx, [payment]);
      const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { depositMinor: true, paymentState: true } });
      return {
        payment: dto!,
        changeMinor: storedValue(stored, 'changeMinor', 0),
        depositNetMinor: storedValue(stored, 'depositNetMinor', t?.depositMinor ?? 0),
        ticketPaymentState: storedValue(stored, 'ticketPaymentState', (t?.paymentState ?? 'NONE') as TicketPaymentState),
        emailQueued: storedValue(stored, 'emailQueued', false),
      };
    });
  }

  /** POST /invoices/:id/payments (PY3): key → session → the invoice's tickets → invoice. */
  async takeInvoicePayment(actor: Actor, invoiceId: string, input: TakeInvoicePaymentInput | InvoicePaymentData, key: string | undefined, now = new Date()) {
    const data = input as InvoicePaymentData;
    return moneyTx<InvoicePaymentResponse>(this.prisma, actor, 'sales.payment', key, { invoiceId, ...data }, async (tx) => {
      const session = await requireOpenSession(tx, data.sessionId);
      const shop = await loadShopInfo(tx);
      const settings = await salesSettings(tx);
      const pre = await loadInvoice(tx, invoiceId);
      // Level 3 KEY SHARE on the invoice's customer (the payments reference it) before the tickets (level 4).
      await lockCustomersKeyShare(tx, [pre.customerId]);
      const ticketIds = [
        ...new Set(
          (await tx.invoiceLine.findMany({ where: { invoiceId, ticketId: { not: null } }, select: { ticketId: true } })).map((l) => l.ticketId!),
        ),
      ].sort();
      await lockTickets(tx, ticketIds, 'update');
      await lockInvoices(tx, [invoiceId]);
      const inv = await loadInvoice(tx, invoiceId);
      if (inv.voidedAt) throw apiError('INVOICE_VOID');
      const money = { currency: inv.currency as CurrencyCode, locale: shop.locale };
      const emailTo = receiptAddress(data.email, inv.billToEmail ?? (await this.customerEmail(tx, inv.customerId)));
      if (inv.balanceDueMinor <= 0) throw apiError('PAYMENT_EXCEEDS_BALANCE', { balance: fmtMoney(0, money) }, undefined, { balanceDueMinor: 0 });
      const r = resolveTenders(data.tenders as TenderIn[], inv.balanceDueMinor, settings, money, { rounding: true });
      // N6: "Paid before RepairOS" only up to the imported deposits of the invoice's tickets (locked above).
      await assertPaidBeforeWithinImportedDeposit(tx, settings, r.rows, ticketIds, money);
      const day = businessDay(now, shop.timezone);
      const rows = r.rows.map((row) => ({
        ...row,
        id: randomUUID(),
        shopId: actor.shopId,
        kind: 'SALE',
        invoiceId,
        ticketId: null,
        refundId: null,
        customerId: inv.customerId,
        sessionId: session.id,
        registerId: session.registerId,
        businessDate: day.date,
        createdByUserId: actor.userId,
        createdAt: now,
      }));
      await tx.payment.createMany({ data: rows });
      const cached = await recomputeInvoiceBalance(tx, invoiceId);
      await recomputeTicketPayment(tx, ticketIds);
      for (const row of rows) {
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'payment.recorded',
          entityId: row.id,
          after: { invoiceId, method: row.method, amountMinor: row.amountMinor },
        });
      }
      for (const tid of ticketIds) {
        await ticketEvent(tx, actor, tid, 'payment_recorded', {
          action: 'payment',
          amountMinor: r.paidMinor,
          currency: money.currency,
          invoice: { id: invoiceId, numberDisplay: inv.numberDisplay },
          creditNote: null,
          paymentIds: rows.map((x) => x.id),
          methods: r.rows.map(methodText),
          balanceDueMinor: cached.balanceDueMinor,
        });
      }
      // One receipt per payment request (the first tender row; the receipt shows the invoice's payments).
      if (emailTo) await this.receipts.queueInTx(tx, actor, { paymentId: rows[0]!.id }, { to: emailTo }, now);
      const payments = await tx.payment.findMany({ where: { id: { in: rows.map((x) => x.id) } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      const facts = { paymentIds: rows.map((x) => x.id), changeMinor: r.changeMinor, emailQueued: emailTo !== null };
      return {
        status: 201,
        resultId: rows[0]!.id,
        body: { payments: await paymentDtos(tx, payments), changeMinor: r.changeMinor, invoice: await invoiceDetail(tx, actor, invoiceId, shop, now), emailQueued: facts.emailQueued },
        stored: facts,
      };
    }, async (tx, firstPaymentId, stored) => {
      // Older keys stored the whole body: their payment ids are in `payments[].id`.
      const legacy = Array.isArray(stored.payments) ? (stored.payments as { id: string }[]).map((p) => p.id) : [firstPaymentId];
      const ids = storedValue<string[]>(stored, 'paymentIds', legacy);
      const payments = await tx.payment.findMany({ where: { id: { in: ids } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      return {
        payments: await paymentDtos(tx, payments),
        changeMinor: storedValue(stored, 'changeMinor', 0),
        invoice: await invoiceDetail(tx, actor, invoiceId, await loadShopInfo(tx), now),
        emailQueued: storedValue(stored, 'emailQueued', false),
      };
    });
  }

  /** POST /tickets/:id/deposits/refund (pos.refund): key → session → ticket. */
  async refundDeposit(actor: Actor, ticketId: string, input: DepositRefundInput | DepositRefundData, key: string | undefined, now = new Date()) {
    const data = input as DepositRefundData;
    return moneyTx<RefundDetail>(this.prisma, actor, 'sales.deposit_refund', key, { ticketId, ...data }, async (tx) => {
      const session = await requireOpenSession(tx, data.sessionId);
      const shop = await loadShopInfo(tx);
      const t = await lockedTicket(tx, ticketId);
      await refuseInvoicedTicket(tx, t);
      const done = await refundDepositInTx(
        tx,
        actor,
        shop,
        t,
        session,
        { tenders: data.tenders as GiveBackIn[], reason: data.reason, note: data.note ?? null },
        { full: false, methodCheck: false, now },
      );
      return { status: 201, resultId: done.refundId, body: await refundDetail(tx, done.refundId, shop) };
    }, async (tx, refundId) => refundDetail(tx, refundId, await loadShopInfo(tx)));
  }
}
