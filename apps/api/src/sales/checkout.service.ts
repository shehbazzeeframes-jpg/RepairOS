/**
 * POST /sales/preview and POST /sales/checkout (story §3–§5, §7, E1–E6, E14–E17, E22, E25, E33).
 *
 * Checkout is ONE transaction in the README lock order: key (0c) → session FOR SHARE (1d) → statuses FOR SHARE →
 * customer → tickets (sorted) → products/levels (stock helper) → devices (collect) → invoice number (6c) → inserts.
 */
import { Inject, Injectable } from '@nestjs/common';
import {
  canTransition,
  type CheckoutInput,
  type CheckoutResponse,
  hasPermission,
  type SalesPreviewInput,
  type SalesPreviewResponse,
  signatureMissing,
  type StatusCategory,
} from '@repairos/contracts';
import { type ScopedTx, type Ticket, TxRetryError } from '@repairos/db';
import { AttachmentsService } from '../attachments/attachments.service';
import type { Actor } from '../auth/auth-context';
import { apiError, forbidden, notFound, validationFailed } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { ReceiptEmailService } from '../sales-print/sales-print.module';
import { lockCustomers, lockCustomersKeyShare, lockStatuses, lockTickets } from '../repair/locks';
import { deletePasscodeOnClose } from '../repair/passcode';
import { loadShopInfo, refreshCustomerCounters, type ShopInfo } from '../repair/read';
import { buildSale, type CartInput, throwProblem } from './cart';
import { allocateDepositReturn, issueInvoice, ticketEvent } from './issue';
import { fmtMoney, type GiveBackIn, moneyTx, receiptAddress, requireOpenSession, resolveGiveBack, resolveTenders, salesSettings, storedValue, type TenderIn } from './money';
import { assertPaidBeforeWithinImportedDeposit } from './paid-before';
import { invoiceDetail } from './sales-read';

type CheckoutData = ReturnType<typeof import('@repairos/contracts').CheckoutInput.parse>;
type PreviewData = ReturnType<typeof import('@repairos/contracts').SalesPreviewInput.parse>;

/**
 * Collects one READY ticket inside a money transaction (PU1, E25): COLLECTED system status, closedAt, the
 * `status_changed` event, the passcode rule (device lock, level 5) and the customer counters (customer already locked).
 */
export async function collectTicketInTx(
  tx: ScopedTx,
  actor: Actor,
  shop: ShopInfo,
  t: Ticket,
  collected: { id: string; category: string; notifyCustomer: boolean },
  now: Date,
): Promise<void> {
  await tx.ticket.update({
    where: { id: t.id },
    data: {
      statusId: collected.id,
      statusCategory: collected.category,
      statusChangedAt: now,
      closedAt: now,
      statusIdBeforeClose: t.statusId,
      version: { increment: 1 },
    },
  });
  await ticketEvent(tx, actor, t.id, 'status_changed', { fromStatusId: t.statusId, toStatusId: collected.id, notifyPending: collected.notifyCustomer });
  await deletePasscodeOnClose(tx, { shopId: actor.shopId, ticketId: t.id, deviceId: t.deviceId, settingOn: shop.deletePasscodeOnClose });
}

export async function collectedStatus(tx: ScopedTx) {
  const s = await tx.ticketStatus.findFirst({ where: { systemRole: 'COLLECTED' } });
  if (!s) throw apiError('NOT_FOUND');
  return s;
}

@Injectable()
export class CheckoutService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ReceiptEmailService) private readonly receipts: ReceiptEmailService,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
  ) {}

  /** Writes nothing; problems come back as data (CO2). */
  async preview(actor: Actor, input: SalesPreviewInput | PreviewData): Promise<SalesPreviewResponse> {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const settings = await salesSettings(tx);
      const draft = await buildSale(tx, actor, shop, settings, input as CartInput);
      return draft.preview;
    });
  }

  async checkout(actor: Actor, input: CheckoutInput | CheckoutData, key: string | undefined, now = new Date()) {
    const data = input as CheckoutData;
    return moneyTx<CheckoutResponse>(this.prisma, actor, 'sales.checkout', key, data, async (tx) => {
      const session = await requireOpenSession(tx, data.sessionId);
      const shop = await loadShopInfo(tx);
      const settings = await salesSettings(tx);
      const ticketIds = [...new Set(data.ticketIds)].sort();
      const collectIds = [...new Set(data.collect?.ticketIds ?? [])];

      // Statuses (FOR SHARE) → customer → tickets, then re-check nothing moved before the locks landed.
      const before = ticketIds.length ? await tx.ticket.findMany({ where: { id: { in: ticketIds } }, select: { id: true, statusId: true, customerId: true } }) : [];
      const collected = collectIds.length ? await collectedStatus(tx) : null;
      await lockStatuses(tx, [...before.map((t) => t.statusId), collected?.id], 'share');
      const customerId = before[0]?.customerId ?? data.customerId ?? null;
      // Level 3: FOR UPDATE when collecting (the customer's counters are refreshed), else KEY SHARE (the invoice and
      // payments only reference the customer; a concurrent erase waits for the sale, or the sale for the erase).
      const customers = [customerId, ...before.map((t) => t.customerId)];
      if (collectIds.length) await lockCustomers(tx, customers);
      else await lockCustomersKeyShare(tx, customers);
      await lockTickets(tx, ticketIds, 'update');
      const draft = await buildSale(tx, actor, shop, settings, data as CartInput);
      for (const t of draft.tickets) {
        const b = before.find((x) => x.id === t.id);
        if (!b || b.statusId !== t.statusId || b.customerId !== t.customerId) throw new TxRetryError('ticket changed before its lock');
      }
      const first = draft.preview.problems[0];
      if (first) throwProblem(first, shop.prefix);

      // E5: the cart the cashier saw (items versions + server total).
      // Every ticket of the sale needs the items version the cashier priced (the contract field defaults to {} for
      // retail-only carts; with tickets it is required here).
      const missing = draft.tickets.filter((t) => data.ticketItemsVersions[t.id] === undefined);
      if (missing.length) {
        throw validationFailed([{ path: ['ticketItemsVersions'], message: 'Send the items version of every ticket (from the preview)' }]);
      }
      const stale = draft.tickets.some((t) => data.ticketItemsVersions[t.id] !== t.itemsVersion);
      if (stale || data.expectedTotalMinor !== draft.preview.totals.totalMinor) {
        throw apiError('TOTALS_CHANGED', undefined, undefined, { preview: draft.preview });
      }

      const money = { currency: draft.currency, locale: shop.locale };
      const toPay = draft.preview.totals.amountToPayMinor;
      const tenders = resolveTenders(data.tenders as TenderIn[], toPay, settings, money, { rounding: true });
      // N6: "Paid before RepairOS" only against these tickets' imported deposits (tickets locked above).
      await assertPaidBeforeWithinImportedDeposit(tx, settings, tenders.rows, draft.tickets.map((t) => t.id), money);

      // PY4.5: deposits above the total go back now, through the given tenders.
      const returnDue = draft.preview.totals.depositReturnMinor;
      let depositReturns: ReturnType<typeof allocateDepositReturn> = [];
      if (returnDue > 0 || (data.depositReturn?.length ?? 0) > 0) {
        const back = resolveGiveBack((data.depositReturn ?? []) as GiveBackIn[], settings, money, 'depositReturn');
        if (back.totalMinor !== returnDue) throw apiError('REFUND_TENDER_MISMATCH', { amount: fmtMoney(returnDue, money) });
        depositReturns = allocateDepositReturn(back.rows, draft.depositsByTicket, draft.tickets.map((t) => t.id));
      }

      // E25/E26: a balance stays open only with pos.allow_unpaid, a reason and a customer.
      const balanceDue = Math.max(0, toPay - tenders.paidMinor);
      if (balanceDue > 0) {
        if (!data.leaveBalance) throw apiError('BALANCE_DUE_NOT_ALLOWED', { amount: fmtMoney(balanceDue, money) }, undefined, { balanceDueMinor: balanceDue });
        if (!hasPermission(actor.role, 'pos.allow_unpaid')) throw forbidden('Only an owner or manager can leave a balance due.');
        if (!draft.customer) throw apiError('CUSTOMER_REQUIRED');
      }

      // Collect at checkout (PU1.3): tickets of this sale, READY → COLLECTED, pickup signature rule.
      const toCollect: Ticket[] = [];
      if (collectIds.length) {
        for (const id of collectIds) {
          const t = draft.tickets.find((x) => x.id === id);
          if (!t) throw validationFailed([{ path: ['collect', 'ticketIds'], message: 'Collect tickets of this sale' }]);
          const r = canTransition({ category: t.statusCategory as StatusCategory, id: t.statusId }, { ...collected!, category: collected!.category as StatusCategory }, {
            role: actor.role,
            via: 'status',
            now,
          });
          if (!r.ok) throw r.code === 'FORBIDDEN' ? forbidden() : apiError(r.code, undefined, r.message);
          toCollect.push(t);
        }
      }
      // The pickup signature (PU1.3, SG2), as on the status route's Collect: a staged upload claimed here (level 4b,
      // after the tickets) and stored with context PICKUP on each collected ticket when the invoice is issued.
      const sigIn = data.collect?.pickupSignature;
      if (sigIn && !toCollect.length) throw validationFailed([{ path: ['collect', 'pickupSignature'], message: 'A pickup signature is captured when collecting' }]);
      let pickup: { staged: Awaited<ReturnType<AttachmentsService['claimStaged']>>[number]; terms: { id: string; number: number } } | null = null;
      if (toCollect.length) {
        if (signatureMissing(shop.signatureModes.pickup, !!sigIn)) throw apiError('SIGNATURE_REQUIRED');
        if (sigIn) {
          const terms = await tx.termsVersion.findFirst({ where: { id: sigIn.termsVersionId }, select: { id: true, number: true } });
          if (!terms) throw notFound('Terms version not found');
          const [staged] = await this.attachments.claimStaged(tx, actor, [sigIn.stagedId], 'SIGNATURE', now);
          pickup = { staged: staged!, terms };
        }
      }

      const email = receiptAddress(data.email, draft.preview.customer?.email);
      const issued = await issueInvoice(tx, actor, shop, settings, draft, {
        session,
        now,
        tenders: tenders.rows,
        depositReturns,
        unpaid: balanceDue > 0 && data.leaveBalance ? { reason: data.leaveBalance.reason, note: data.leaveBalance.note ?? null } : null,
        buyerTaxId: data.buyerTaxId ?? null,
        note: data.note ?? null,
        billToEmail: email,
        beforeNumber: async () => {
          for (const t of toCollect) {
            await collectTicketInTx(tx, actor, shop, t, collected!, now);
            if (pickup && sigIn) {
              // One customer signs once for the tickets handed back: each ticket gets its PICKUP row (same file).
              await this.attachments.insertSignature(
                tx,
                actor,
                t.id,
                AttachmentsService.stagedFile(pickup.staged),
                { context: 'PICKUP', termsVersionId: pickup.terms.id, termsNumber: pickup.terms.number, signerName: sigIn.signerName },
                now,
              );
            }
          }
          if (toCollect.length && customerId) await refreshCustomerCounters(tx, [customerId]);
        },
      });
      // E31: the receipt is queued in this transaction and sent after the commit (address checked up front).
      if (email) await this.receipts.queueInTx(tx, actor, { invoiceId: issued.invoiceId }, { to: email }, now);
      const invoice = await invoiceDetail(tx, actor, issued.invoiceId, shop, now);
      const facts = {
        changeMinor: tenders.changeMinor,
        cashRoundingMinor: tenders.roundingMinor,
        collectedTicketIds: toCollect.map((t) => t.id),
        emailQueued: email !== null,
        print: settings.afterCheckoutPrint,
      };
      return { status: 201, resultId: issued.invoiceId, body: { invoice, ...facts }, stored: facts };
    }, (tx, invoiceId, stored) => this.replayCheckout(tx, actor, invoiceId, stored, now));
  }

  /** R1 replay: the invoice re-rendered for the actor replaying the key (never the first caller's view). */
  private async replayCheckout(tx: ScopedTx, actor: Actor, invoiceId: string, stored: Record<string, unknown>, now: Date): Promise<CheckoutResponse> {
    const shop = await loadShopInfo(tx);
    return {
      invoice: await invoiceDetail(tx, actor, invoiceId, shop, now),
      changeMinor: storedValue(stored, 'changeMinor', 0),
      cashRoundingMinor: storedValue(stored, 'cashRoundingMinor', 0),
      collectedTicketIds: storedValue<string[]>(stored, 'collectedTicketIds', []),
      emailQueued: storedValue(stored, 'emailQueued', false),
      print: storedValue<CheckoutResponse['print']>(stored, 'print', (await salesSettings(tx)).afterCheckoutPrint),
    };
  }
}
