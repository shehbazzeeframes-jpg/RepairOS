/**
 * Money rules on ticket Collect and Cancel (story §5.4, E24–E28), called by TicketsService inside its transaction
 * (plain functions: no DI cycle between the tickets and sales modules).
 *
 * - Collect with money owed → 409 BALANCE_DUE, unless `unpaid` is given with `pos.allow_unpaid`: an existing invoice
 *   stays UNPAID / PARTIALLY_PAID; a ticket without an invoice gets an UNPAID invoice now (deposits applied).
 * - Cancel with an active invoice → 409 TICKET_INVOICED; with deposits → 409 TICKET_HAS_DEPOSIT unless
 *   `depositRefund` gives them back in the same transaction.
 */
import { BALANCE_DUE_COVERED_MESSAGE, type CancelDepositRefundInput, type CollectUnpaidInput, type CurrencyCode, formatTicketNumber, hasPermission } from '@repairos/contracts';
import type { ScopedTx, Ticket } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { apiError, forbidden } from '../common/errors';
import { deletePasscodeOnClose } from '../repair/passcode';
import type { ShopInfo } from '../repair/read';
import { buildSale, throwProblem } from './cart';
import { issueInvoice } from './issue';
import { fmtMoney, type GiveBackIn, type OpenSession, requireOpenSession, salesSettings } from './money';
import { refundDepositInTx, refuseInvoicedTicket } from './payments.service';

type UnpaidData = ReturnType<typeof import('@repairos/contracts').CollectUnpaidInput.parse>;

async function netDeposit(tx: ScopedTx, ticketId: string): Promise<number> {
  const agg = await tx.payment.aggregate({ where: { ticketId, kind: { in: ['DEPOSIT', 'DEPOSIT_RETURN'] } }, _sum: { amountMinor: true } });
  return Math.max(0, agg._sum.amountMinor ?? 0);
}

/** The session an UNPAID invoice would be issued in (FOR SHARE, before the ticket locks), or null. */
export async function collectUnpaidSession(tx: ScopedTx, unpaid: CollectUnpaidInput | undefined): Promise<OpenSession | null> {
  return unpaid?.sessionId ? requireOpenSession(tx, unpaid.sessionId) : null;
}

/** Collect guard (E25/E26). Runs under the ticket lock, before the status change. */
export async function collectMoneyGuard(
  tx: ScopedTx,
  actor: Actor,
  shop: ShopInfo,
  t: Ticket,
  unpaid: CollectUnpaidInput | undefined,
  session: OpenSession | null,
  now: Date,
): Promise<void> {
  const money = { currency: t.currency as CurrencyCode, locale: shop.locale };
  const label = formatTicketNumber(shop.prefix, t.number);
  const allowUnpaid = () => {
    if (!hasPermission(actor.role, 'pos.allow_unpaid')) throw forbidden('Only an owner or manager can let a ticket go unpaid.');
  };
  const u = unpaid as UnpaidData | undefined;
  const inv = t.invoiceId ? await tx.invoice.findFirst({ where: { id: t.invoiceId } }) : null;
  if (inv && !inv.voidedAt) {
    if (inv.balanceDueMinor <= 0) return;
    if (!u) throw apiError('BALANCE_DUE', { ticket: label, amount: fmtMoney(inv.balanceDueMinor, money) }, undefined, { balanceDueMinor: inv.balanceDueMinor });
    allowUnpaid();
    await writeAudit(tx, {
      shopId: actor.shopId,
      actorUserId: actor.userId,
      action: 'ticket.collected_unpaid',
      entityId: t.id,
      after: { invoiceId: inv.id, balanceDueMinor: inv.balanceDueMinor, reason: u.reason },
    });
    return;
  }
  const lines = await tx.ticketItem.aggregate({ where: { ticketId: t.id }, _sum: { totalMinor: true }, _count: { _all: true } });
  const total = lines._sum.totalMinor ?? 0;
  const deposits = await netDeposit(tx, t.id);
  if (total === 0) {
    // E36: a free repair collects without an invoice; a deposit on it must be decided first.
    if (deposits > 0) throw apiError('TICKET_HAS_DEPOSIT', { amount: fmtMoney(deposits, money) });
    return;
  }
  const due = Math.max(0, total - deposits);
  // Deposits that cover the whole price still need the invoice: check out (the excess goes back there).
  if (due === 0) throw apiError('BALANCE_DUE', { ticket: label }, BALANCE_DUE_COVERED_MESSAGE, { balanceDueMinor: 0, coveredByDeposits: true });
  if (!u) throw apiError('BALANCE_DUE', { ticket: label, amount: fmtMoney(due, money) }, undefined, { balanceDueMinor: due });
  allowUnpaid();
  if (!session) throw apiError('REGISTER_SESSION_REQUIRED');
  const settings = await salesSettings(tx);
  const draft = await buildSale(tx, actor, shop, settings, { ticketIds: [t.id], lines: [] });
  // READY is required to check out; collecting needs READY too, so the only problems here are real ones.
  const first = draft.preview.problems[0];
  if (first) throwProblem(first, shop.prefix);
  const issued = await issueInvoice(tx, actor, shop, settings, draft, {
    session,
    now,
    tenders: [],
    depositReturns: [],
    unpaid: { reason: u.reason, note: u.note ?? null },
    buyerTaxId: null,
    note: null,
    billToEmail: null,
    // Level 5 before the number (6c): the device passcode rule of the close.
    beforeNumber: async () => {
      await deletePasscodeOnClose(tx, { shopId: actor.shopId, ticketId: t.id, deviceId: t.deviceId, settingOn: shop.deletePasscodeOnClose });
    },
  });
  await writeAudit(tx, {
    shopId: actor.shopId,
    actorUserId: actor.userId,
    action: 'ticket.collected_unpaid',
    entityId: t.id,
    after: { invoiceId: issued.invoiceId, balanceDueMinor: issued.balanceDueMinor, reason: u.reason },
  });
}

/** Session for a Cancel that gives deposits back (FOR SHARE, before the ticket locks). */
export async function cancelDepositSession(tx: ScopedTx, refund: CancelDepositRefundInput | undefined): Promise<OpenSession | null> {
  return refund ? requireOpenSession(tx, refund.sessionId) : null;
}

/** Cancel guard (E24, E28). Runs under the ticket lock, before the status change. */
export async function cancelMoneyGuard(
  tx: ScopedTx,
  actor: Actor,
  shop: ShopInfo,
  t: Ticket,
  refund: CancelDepositRefundInput | undefined,
  session: OpenSession | null,
  now: Date,
): Promise<void> {
  await refuseInvoicedTicket(tx, t);
  const deposits = await netDeposit(tx, t.id);
  if (deposits === 0) return;
  if (!refund || !session) throw apiError('TICKET_HAS_DEPOSIT', { amount: fmtMoney(deposits, { currency: t.currency as CurrencyCode, locale: shop.locale }) });
  await refundDepositInTx(tx, actor, shop, t, session, { tenders: refund.tenders as GiveBackIn[], reason: 'CHANGED_MIND', note: null }, { full: true, methodCheck: true, now });
}
