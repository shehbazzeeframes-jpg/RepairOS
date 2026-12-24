import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  type AddTicketItemInput,
  canDecideRevision,
  canEditLines,
  DEFAULT_QUOTE_VALIDITY_DAYS,
  ESTIMATE_LINE_DESCRIPTION,
  type FromEstimateInput,
  hasPermission,
  linePermissionProblems,
  type QuoteRevisionListResponse,
  type QuoteRevisionState,
  type QuoteSettings,
  quoteStatusTarget,
  type RecordDecisionResponse,
  type RecordQuoteDecisionInput,
  type SendQuoteResponse,
  type SignatureMode,
  type StatusCategory,
  type TaxClass,
  type StockWarning,
  type TicketItemsResponse,
  type UpdateQuoteSettingsInput,
  type UpdateTicketItemInput,
} from '@repairos/contracts';
import { type ScopedTx, type Ticket, type TicketItem, TxRetryError } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { changedFields, writeAudit } from '../common/audit';
import { apiError, notFound, validationFailed } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { AttachmentsService } from '../attachments/attachments.service';
import { PrismaService } from '../prisma/prisma.service';
import { currentTerms } from '../print/print-defaults';
import { lockCustomers, lockStatuses, lockTickets } from '../repair/locks';
import { loadShopInfo } from '../repair/read';
import { mapStatusRace } from '../tickets/tickets.service';
import {
  addLines,
  applyLineStock,
  forbiddenFields,
  amountsData,
  compute,
  discountFields,
  finishLineWrite,
  lineContext,
  nextPosition,
  assertLinesEditable,
  staleQuote,
  stripUndef,
} from './lines';
import { PUBLIC_LINKS, type PublicLinkProvider, QUOTE_SEND_HOOKS, type QuoteSendHooks, fallbackApprovalUrl } from './public-links';
import { applyTicketStock, preventNegativeStock, requireUseParts } from '../inventory/ticket-stock';
import { lineViewer, quoteSummary, revisionDtos, snapshotLine, ticketItems, totalsOf } from './quote-read';

export type AddItemData = ReturnType<typeof import('@repairos/contracts').AddTicketItemInput.parse>;
export type UpdateItemData = ReturnType<typeof import('@repairos/contracts').UpdateTicketItemInput.parse>;
export type SendQuoteData = ReturnType<typeof import('@repairos/contracts').SendQuoteInput.parse>;
export type RecordDecisionData = ReturnType<typeof import('@repairos/contracts').RecordQuoteDecisionInput.parse>;
export type { AddTicketItemInput, FromEstimateInput, RecordQuoteDecisionInput, UpdateTicketItemInput };


/**
 * Ticket lines (LI1–LI5), quote revisions and staff decisions (QA1, QA3, QA4), quote settings. Lock order:
 * statuses (FOR SHARE, quote status moves) → customer → ticket (FOR NO KEY UPDATE) → ticket items / revisions /
 * decisions / attachments / staged uploads (level 4b, only while holding the ticket) → … (packages/db/README.md).
 * Messaging is never called: a send writes `approval_requested`, which the messaging side delivers.
 */
@Injectable()
export class QuotesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    @Inject(PUBLIC_LINKS) private readonly links: PublicLinkProvider,
    @Optional() @Inject(QUOTE_SEND_HOOKS) private readonly sendHooks?: QuoteSendHooks,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  // ---------- Read ----------

  async itemsResponse(tx: ScopedTx, actor: Actor, ticketId: string, now = new Date(), extra: Partial<TicketItemsResponse> = {}): Promise<TicketItemsResponse> {
    const t = await tx.ticket.findFirst({ where: { id: ticketId } });
    if (!t) throw notFound();
    const items = await ticketItems(tx, ticketId);
    const quote = await quoteSummary(tx, t, items, now, lineViewer(actor));
    return {
      ticketId,
      itemsVersion: t.itemsVersion,
      currency: t.currency,
      pricesIncludeTax: t.pricesIncludeTax,
      items: quote.items,
      totals: quote.totals ?? totalsOf([], t.currency, t.pricesIncludeTax),
      quote,
      canEdit: hasPermission(actor.role, 'tickets.edit') && canEditLines({ statusCategory: t.statusCategory as StatusCategory, hasInvoice: t.invoiceId !== null }).ok,
      canDiscount: hasPermission(actor.role, 'pos.discount'),
      ...extra,
    };
  }

  async items(actor: Actor, ticketId: string): Promise<TicketItemsResponse> {
    return this.db(actor).tx((tx) => this.itemsResponse(tx, actor, ticketId));
  }

  async revisions(actor: Actor, ticketId: string, now = new Date()): Promise<QuoteRevisionListResponse> {
    return this.db(actor).tx(async (tx) => {
      const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { id: true } });
      if (!t) throw notFound();
      return { items: await revisionDtos(tx, ticketId, now) };
    });
  }

  // ---------- Line writes ----------

  /** Ticket lock, LI4 lock (closed → 409 TICKET_CLOSED), `itemsVersion` (409 STALE_RECORD), then `fn`, then totals. */
  private lineWrite<T>(actor: Actor, ticketId: string, itemsVersion: number, fn: (tx: ScopedTx, t: Ticket) => Promise<T>): Promise<T> {
    return this.db(actor).tx(async (tx) => {
      await lockTickets(tx, [ticketId], 'update');
      const t = await tx.ticket.findFirst({ where: { id: ticketId } });
      if (!t) throw notFound();
      await assertLinesEditable(tx, t);
      if (t.itemsVersion !== itemsVersion) throw staleQuote();
      const out = await fn(tx, t);
      await finishLineWrite(tx, t);
      return out;
    });
  }

  async addItem(actor: Actor, ticketId: string, input: AddItemData, now = new Date()): Promise<TicketItemsResponse> {
    const problems = linePermissionProblems(
      { kind: input.item.kind, priceOverride: input.priceOverride, discount: input.discount, taxClass: input.item.kind === 'CUSTOM' ? input.item.taxClass : undefined },
      hasPermission(actor.role, 'pos.discount'),
    );
    if (problems.length) throw forbiddenFields(problems.map((f) => (f === 'taxClass' ? 'item.taxClass' : f)));
    return this.lineWrite(actor, ticketId, input.itemsVersion, async (tx, t) => {
      const ctx = await lineContext(tx, actor, t, now);
      const r = await addLines(tx, ctx, input, await nextPosition(tx, ticketId));
      const warnings = await applyLineStock(tx, ctx, [r]);
      return { skippedParts: r.skippedParts, warnings };
    }).then(async ({ skippedParts, warnings }) =>
      this.db(actor).tx((tx) => this.itemsResponse(tx, actor, ticketId, now, { skippedParts, ...(warnings.length ? { warnings } : {}) })),
    );
  }

  async updateItem(actor: Actor, ticketId: string, itemId: string, input: UpdateItemData, now = new Date()): Promise<TicketItemsResponse> {
    const warnings = await this.lineWrite(actor, ticketId, input.itemsVersion, async (tx, t): Promise<StockWarning[]> => {
      const item = await tx.ticketItem.findFirst({ where: { id: itemId, ticketId } });
      if (!item) throw notFound();
      const problems = linePermissionProblems(
        { kind: item.kind, priceOverride: input.priceOverride, unitPriceMinor: input.unitPriceMinor, discount: input.discount },
        hasPermission(actor.role, 'pos.discount'),
      );
      if (problems.length) throw forbiddenFields(problems);
      if (input.unitPriceMinor !== undefined && item.kind !== 'CUSTOM') {
        throw validationFailed([{ path: ['unitPriceMinor'], message: 'Use priceOverride to change the price of a service or part' }]);
      }
      if (input.priceOverride && item.kind === 'CUSTOM') {
        throw validationFailed([{ path: ['priceOverride'], message: 'Set the price of a custom line directly' }]);
      }
      if (input.warrantyDays !== undefined && item.kind !== 'CUSTOM') {
        throw validationFailed([{ path: ['warrantyDays'], message: 'Only a custom line’s warranty can be changed here' }]);
      }
      const ctx = await lineContext(tx, actor, t, now);
      let unit = item.unitPriceMinor;
      let overrideReason = item.priceOverrideReason;
      let overrideNote = item.priceOverrideNote;
      if (input.unitPriceMinor !== undefined) unit = input.unitPriceMinor;
      if (input.priceOverride === null) {
        unit = item.listUnitPriceMinor ?? item.unitPriceMinor;
        overrideReason = null;
        overrideNote = null;
      } else if (input.priceOverride) {
        unit = input.priceOverride.unitPriceMinor;
        overrideReason = input.priceOverride.reason.code;
        overrideNote = input.priceOverride.reason.note;
      }
      const quantity = input.quantity ?? item.quantity;
      // Discount: replaced, removed, or kept (a percentage follows the new gross; an amount stays).
      let discount: { discountMinor?: number; discountPercentBp?: number } = {};
      let discountReason = item.discountReason;
      let discountNote = item.discountNote;
      if (input.discount === null) {
        discountReason = null;
        discountNote = null;
      } else if (input.discount) {
        discount = stripUndef(discountFields(input.discount));
        discountReason = input.discount.reason.code;
        discountNote = input.discount.reason.note;
      } else if (item.discountMinor > 0 || item.discountPercentBp) {
        discount = item.discountPercentBp ? { discountPercentBp: item.discountPercentBp } : { discountMinor: item.discountMinor };
      }
      const amounts = compute(ctx, { quantity, unitPriceMinor: unit, ...discount, taxClass: item.taxClass as TaxClass, rateMilliPct: item.rateMilliPct }, input.discount ? ['discount'] : ['quantity']);
      const description = input.description ?? item.description;
      const changes: { field: string; before: unknown; after: unknown }[] = [];
      const track = (field: string, before: unknown, after: unknown) => {
        if (before !== after) changes.push({ field, before, after });
      };
      track('quantity', item.quantity, quantity);
      track('description', item.description, description);
      track('unitPriceMinor', item.unitPriceMinor, unit);
      track('discountMinor', item.discountMinor, amounts.discountMinor);
      track('totalMinor', item.totalMinor, amounts.totalMinor);
      const warrantyDays = input.warrantyDays === undefined ? item.warrantyDays : input.warrantyDays || null;
      track('warrantyDays', item.warrantyDays, warrantyDays);
      if (changes.length === 0) return [];
      // Sprint 4 TP2.2: a quantity change on a line that took stock moves the difference (more → TICKET_USE; less →
      // TICKET_RETURN, or written off with returnToStock false). Products/levels are locked last (after the ticket).
      const stock = await this.quantityStock(tx, actor, t, item, quantity, input.returnToStock);
      await tx.ticketItem.update({
        where: { id: itemId },
        data: {
          quantity,
          description,
          unitPriceMinor: unit,
          priceOverrideReason: overrideReason,
          priceOverrideNote: overrideNote,
          discountPercentBp: input.discount === null ? null : (discount.discountPercentBp ?? (input.discount ? null : item.discountPercentBp)),
          discountReason,
          discountNote,
          stockedQuantity: stock.stockedQuantity,
          warrantyDays,
          ...amountsData(amounts),
        },
      });
      const reason = (input.priceOverride ?? input.discount)?.reason.code ?? null;
      await tx.ticketEvent.create({
        data: {
          shopId: actor.shopId,
          ticketId,
          actorUserId: actor.userId,
          type: 'item_changed',
          data: {
            itemId,
            description,
            changes,
            reason,
            ...(stock.delta !== 0 ? { stockDelta: stock.delta } : {}),
            ...(stock.notReturned ? { stockNotReturned: true } : {}),
          },
        },
      });
      if (input.priceOverride !== undefined && unit !== item.unitPriceMinor) {
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'ticket_item.price_overridden',
          entityId: itemId,
          before: { unitPriceMinor: item.unitPriceMinor },
          after: { ticketId, itemId, reason: input.priceOverride?.reason.code ?? 'RESTORED', unitPriceMinor: unit },
        });
      }
      if (item.kind === 'CUSTOM' && unit !== item.unitPriceMinor) {
        // Review L4: a custom line's price is set with tickets.edit, so every change is audited.
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'ticket_item.price_changed',
          entityId: itemId,
          before: { unitPriceMinor: item.unitPriceMinor },
          after: { ticketId, itemId, unitPriceMinor: unit },
        });
      }
      if (input.discount !== undefined && amounts.discountMinor !== item.discountMinor) {
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'ticket_item.discounted',
          entityId: itemId,
          before: { discountMinor: item.discountMinor },
          after: { ticketId, itemId, reason: input.discount?.reason.code ?? 'REMOVED', discountPercentBp: discount.discountPercentBp ?? null, discountMinor: amounts.discountMinor },
        });
      }
      return stock.warnings;
    });
    return this.db(actor).tx((tx) => this.itemsResponse(tx, actor, ticketId, now, warnings.length ? { warnings } : {}));
  }

  /**
   * TP2.2 stock side of a quantity change. Only lines that took stock (CONSUMED) move: an increase deducts more when
   * the product is still tracked ("Prevent selling below zero" applies); a decrease returns up to what the line holds,
   * or writes it off (`returnToStock` false: the units stay used, `stockedQuantity` follows the new quantity).
   */
  private async quantityStock(
    tx: ScopedTx,
    actor: Actor,
    t: Ticket,
    item: TicketItem,
    quantity: number,
    returnToStock: boolean,
  ): Promise<{ stockedQuantity: number; delta: number; notReturned: boolean; warnings: StockWarning[] }> {
    const none = { stockedQuantity: item.stockedQuantity, delta: 0, notReturned: false, warnings: [] };
    if (!item.productId || item.stockState !== 'CONSUMED' || quantity === item.quantity) return none;
    requireUseParts(actor);
    const ctx = { shopId: actor.shopId, userId: actor.userId, ticketId: t.id };
    const names = new Map([[item.productId, item.description]]);
    if (quantity > item.quantity) {
      const p = await tx.product.findFirst({ where: { id: item.productId }, select: { trackStock: true } });
      if (!p?.trackStock) return none;
      const more = quantity - item.quantity;
      const { warnings } = await applyTicketStock(tx, { ...ctx, preventNegative: await preventNegativeStock(tx), allowUntracked: false }, [{ itemId: item.id, productId: item.productId, quantity: -more }], names);
      return { stockedQuantity: item.stockedQuantity + more, delta: -more, notReturned: false, warnings };
    }
    // Review S4-1: return only what the line holds beyond the new quantity. A line whose increase did not take stock
    // (tracking off by then) holds fewer units than its quantity; those units were never taken, so they never return.
    const back = Math.max(0, item.stockedQuantity - quantity);
    if (back <= 0) return none;
    if (!returnToStock) return { stockedQuantity: item.stockedQuantity - back, delta: 0, notReturned: true, warnings: [] };
    await applyTicketStock(tx, { ...ctx, preventNegative: false, allowUntracked: true }, [{ itemId: item.id, productId: item.productId, quantity: back }], names);
    return { stockedQuantity: item.stockedQuantity - back, delta: back, notReturned: false, warnings: [] };
  }

  async removeItem(
    actor: Actor,
    ticketId: string,
    itemId: string,
    itemsVersion: number,
    withIncluded: boolean,
    now = new Date(),
    stockChoice: { returnToStock: boolean; returnLineIds?: string[] } = { returnToStock: true },
  ): Promise<TicketItemsResponse> {
    await this.lineWrite(actor, ticketId, itemsVersion, async (tx, t) => {
      const item = await tx.ticketItem.findFirst({ where: { id: itemId, ticketId } });
      if (!item) throw notFound();
      const included = withIncluded ? await tx.ticketItem.findMany({ where: { ticketId, parentItemId: itemId, chargeMode: 'INCLUDED' } }) : [];
      const removed: TicketItem[] = [item, ...included];
      // Sprint 4 TP2.2/TP2.3: consumed lines return their stock (all, none, or exactly `returnLineIds`).
      const removedIds = new Set(removed.map((r) => r.id));
      const strays = (stockChoice.returnLineIds ?? []).filter((id) => !removedIds.has(id));
      if (strays.length) throw validationFailed([{ path: ['returnLineIds'], message: 'Only lines being removed can be returned to stock' }]);
      const holds = (r: TicketItem) => !!r.productId && r.stockState === 'CONSUMED' && r.stockedQuantity > 0;
      const returns = (r: TicketItem) => (stockChoice.returnLineIds ? stockChoice.returnLineIds.includes(r.id) : stockChoice.returnToStock);
      if (removed.some(holds)) requireUseParts(actor);
      const back = removed.filter((r) => holds(r) && returns(r));
      await tx.ticketItem.deleteMany({ where: { id: { in: removed.map((r) => r.id) } } });
      if (back.length) {
        await applyTicketStock(
          tx,
          { shopId: actor.shopId, userId: actor.userId, ticketId, preventNegative: false, allowUntracked: true },
          back.map((r) => ({ itemId: r.id, productId: r.productId!, quantity: r.stockedQuantity })),
          new Map(back.map((r) => [r.productId!, r.description])),
        );
      }
      for (const r of removed) {
        await tx.ticketEvent.create({
          data: {
            shopId: actor.shopId,
            ticketId,
            actorUserId: actor.userId,
            type: 'item_removed',
            data: {
              itemId: r.id,
              kind: r.kind,
              description: r.description,
              total: { amountMinor: r.totalMinor, currency: t.currency },
              removedIncludedCount: r.id === item.id ? included.length : 0,
              ...(holds(r) ? (returns(r) ? { stockDelta: r.stockedQuantity } : { stockNotReturned: true }) : {}),
            },
          },
        });
      }
    });
    return this.db(actor).tx((tx) => this.itemsResponse(tx, actor, ticketId, now));
  }

  /** LI5.4 "Turn estimate into a line": one custom SERVICES line at the estimate; the estimate stays as history. */
  async fromEstimate(actor: Actor, ticketId: string, itemsVersion: number, now = new Date()): Promise<TicketItemsResponse> {
    await this.lineWrite(actor, ticketId, itemsVersion, async (tx, t) => {
      const count = await tx.ticketItem.count({ where: { ticketId } });
      if (t.estimateMinor === null || count > 0) throw apiError('ESTIMATE_NOT_CONVERTIBLE');
      const ctx = await lineContext(tx, actor, t, now);
      await addLines(
        tx,
        ctx,
        { item: { kind: 'CUSTOM', description: ESTIMATE_LINE_DESCRIPTION, unitPrice: { amountMinor: t.estimateMinor, currency: t.currency }, taxClass: 'SERVICES' }, quantity: 1 },
        { position: 0, count: 0 },
      );
    });
    return this.db(actor).tx((tx) => this.itemsResponse(tx, actor, ticketId, now));
  }

  // ---------- Quote send / decision ----------

  private async quoteSettingsRow(tx: ScopedTx) {
    const s = await tx.shopTicketSettings.findFirst();
    if (!s) throw new Error('Shop has no ticket settings');
    return s;
  }

  /** A status target usable now (exists, not hidden, not closed), else null ("Don't change status"). */
  private async usableTarget(tx: ScopedTx, id: string | null) {
    if (!id) return null;
    const s = await tx.ticketStatus.findFirst({ where: { id } });
    return s && !s.isHidden && s.category !== 'CLOSED' ? s : null;
  }

  /**
   * Locks for a quote write that may move the ticket's status: the target and current status (FOR SHARE) → the
   * customer → the ticket. Re-reads the ticket; reruns the transaction if it moved meanwhile.
   */
  private async lockForQuote(tx: ScopedTx, ticketId: string, targetOf: (t: Ticket) => string | null): Promise<Ticket> {
    const pre = await tx.ticket.findFirst({ where: { id: ticketId } });
    if (!pre) throw notFound();
    const target = targetOf(pre);
    await lockStatuses(tx, [pre.statusId, target], 'share');
    await lockCustomers(tx, [pre.customerId]);
    await lockTickets(tx, [ticketId], 'update');
    const t = await tx.ticket.findFirst({ where: { id: ticketId } });
    if (!t) throw notFound();
    if (t.statusId !== pre.statusId || t.customerId !== pre.customerId || targetOf(t) !== target) throw new TxRetryError(`ticket ${ticketId} changed before it was locked`);
    return t;
  }

  /**
   * Sprint 3 B (public page, QA2): the lock order of a quote decision (statuses → customer → ticket) for a decision by
   * link, inside the caller's transaction. Returns the locked ticket.
   */
  async lockForLinkDecision(tx: ScopedTx, ticketId: string, decision: 'APPROVED' | 'DECLINED'): Promise<Ticket> {
    const settings = await this.quoteSettingsRow(tx);
    const event = decision === 'APPROVED' ? 'approved' : 'declined';
    return this.lockForQuote(tx, ticketId, (row) => quoteStatusTarget(event, { statusId: row.statusId, statusCategory: row.statusCategory as StatusCategory }, settings));
  }

  /**
   * Sprint 3 B: records the customer's decision by link (channel LINK, via, typed name, reason, IP, user agent; no actor)
   * exactly like a staff decision: revision state, declined badge, `approval_decided`, status rule (QA2.4).
   */
  async applyLinkDecision(
    tx: ScopedTx,
    shopId: string,
    t: Ticket,
    input: { revisionId: string; decision: 'APPROVED' | 'DECLINED'; signerName: string | null; reason: string | null; ip: string | null; userAgent: string | null; via: string | null },
    now: Date,
  ): Promise<string | null> {
    const rev = await tx.quoteRevision.findFirstOrThrow({ where: { id: input.revisionId, ticketId: t.id } });
    await tx.quoteDecision.create({
      data: {
        shopId,
        ticketId: t.id,
        revisionId: rev.id,
        decision: input.decision,
        channel: 'LINK',
        via: input.via,
        signerName: input.signerName,
        reason: input.reason,
        ip: input.ip,
        userAgent: input.userAgent,
        recordedByUserId: null,
        createdAt: now,
      },
    });
    await tx.quoteRevision.update({ where: { id: rev.id }, data: { state: input.decision } });
    await tx.ticket.update({ where: { id: t.id }, data: { quoteDeclinedAt: input.decision === 'DECLINED' ? now : null } });
    await tx.ticketEvent.create({
      data: {
        shopId,
        ticketId: t.id,
        actorUserId: null,
        type: 'approval_decided',
        data: { revisionId: rev.id, revisionNumber: rev.number, decision: input.decision, channel: 'LINK', via: input.via, reason: input.reason, signerName: input.signerName },
        createdAt: now,
      },
    });
    const settings = await this.quoteSettingsRow(tx);
    const target = quoteStatusTarget(input.decision === 'APPROVED' ? 'approved' : 'declined', { statusId: t.statusId, statusCategory: t.statusCategory as StatusCategory }, settings);
    return this.systemMove(tx, { shopId } as Actor, t, target, input.decision === 'APPROVED' ? 'quote_approved' : 'quote_declined', now);
  }

  /** Moves the ticket into `targetId` as a SYSTEM change (actor null) with `reason`. */
  private async systemMove(tx: ScopedTx, actor: Actor, t: Ticket, targetId: string | null, reason: 'quote_sent' | 'quote_approved' | 'quote_declined', now: Date): Promise<string | null> {
    const target = await this.usableTarget(tx, targetId);
    if (!target || target.id === t.statusId) return null;
    await tx.ticket.update({ where: { id: t.id }, data: { statusId: target.id, statusCategory: target.category, statusChangedAt: now, version: { increment: 1 } } });
    await tx.ticketEvent.create({
      data: { shopId: actor.shopId, ticketId: t.id, actorUserId: null, type: 'status_changed', data: { fromStatusId: t.statusId, toStatusId: target.id, notifyPending: target.notifyCustomer, reason }, createdAt: now },
    });
    return target.id;
  }

  /** New revision n+1 from the current lines; supersedes any PENDING one and clears the declined badge. */
  private async createRevision(tx: ScopedTx, actor: Actor, t: Ticket, sentVia: 'COPIED' | 'NONE' | null, requestedChannel: string | null, now: Date) {
    const items = await ticketItems(tx, t.id);
    const totals = totalsOf(items, t.currency, t.pricesIncludeTax);
    if (items.length === 0 || totals.totalMinor <= 0) throw apiError('QUOTE_EMPTY');
    const shop = await loadShopInfo(tx);
    const terms = await currentTerms(tx, shop);
    const settings = await this.quoteSettingsRow(tx);
    const last = await tx.quoteRevision.findFirst({ where: { ticketId: t.id }, orderBy: { number: 'desc' }, select: { number: true } });
    await tx.quoteRevision.updateMany({ where: { ticketId: t.id, state: 'PENDING' }, data: { state: 'SUPERSEDED' } });
    const rev = await tx.quoteRevision.create({
      data: {
        shopId: actor.shopId,
        ticketId: t.id,
        number: (last?.number ?? 0) + 1,
        snapshot: { lines: items.map(snapshotLine), totals } as object,
        totalMinor: totals.totalMinor,
        currency: t.currency,
        pricesIncludeTax: t.pricesIncludeTax,
        termsVersionId: terms.id,
        sentVia,
        requestedChannel,
        sentAt: sentVia === 'COPIED' ? now : null,
        expiresAt: new Date(now.getTime() + (settings.quoteValidityDays ?? DEFAULT_QUOTE_VALIDITY_DAYS) * 86_400_000),
        createdByUserId: actor.userId,
        createdAt: now,
      },
    });
    await tx.ticket.update({ where: { id: t.id }, data: { quoteDeclinedAt: null } });
    return { rev, settings };
  }

  /**
   * QA1: revision + `approval_requested` (the hand-off to the messaging side: `channel` requested, `copyOnly`,
   * `sendAt`) + the "quote sent" status move. Needs `source = lines` and a total > 0 (409 QUOTE_EMPTY).
   */
  async send(actor: Actor, ticketId: string, input: SendQuoteData, now = new Date()): Promise<SendQuoteResponse> {
    await this.sendHooks?.beforeSend(actor, ticketId, input);
    const result = await this.db(actor)
      .tx(async (tx) => {
        const settings = await this.quoteSettingsRow(tx);
        const target = (row: Ticket) => quoteStatusTarget('sent', { statusId: row.statusId, statusCategory: row.statusCategory as StatusCategory }, settings);
        const t = await this.lockForQuote(tx, ticketId, target);
        await assertLinesEditable(tx, t);
        if (t.itemsVersion !== input.itemsVersion) throw staleQuote();
        const { rev } = await this.createRevision(tx, actor, t, input.copyOnly ? 'COPIED' : null, input.channel ?? null, now);
        await tx.ticketEvent.create({
          data: {
            shopId: actor.shopId,
            ticketId,
            actorUserId: actor.userId,
            type: 'approval_requested',
            data: {
              revisionId: rev.id,
              revisionNumber: rev.number,
              total: { amountMinor: rev.totalMinor, currency: t.currency },
              sentVia: rev.sentVia,
              channel: input.channel ?? null,
              messageId: null,
              expiresAt: rev.expiresAt.toISOString(),
              copyOnly: input.copyOnly,
              sendAt: input.sendAt,
            },
            createdAt: now,
          },
        });
        const movedToStatusId = await this.systemMove(tx, actor, t, target(t), 'quote_sent', now);
        const url = await this.links.statusUrl(tx, ticketId, { create: true, quoteRevisionNumber: rev.number });
        const [revision] = await revisionDtos(tx, ticketId, now, { latestOnly: true });
        return { revision: revision!, movedToStatusId, approvalUrl: url ?? fallbackApprovalUrl(this.config.appUrl, ticketId) };
      })
      .catch(mapStatusRace);
    await this.sendHooks?.afterSend(actor.shopId, ticketId);
    const items = await this.db(actor).tx((tx) => this.itemsResponse(tx, actor, ticketId, now));
    const latest = await this.db(actor).client.quoteRevision.findFirst({ where: { id: result.revision.id }, select: { messageId: true } });
    return { ...result, messageId: latest?.messageId ?? null, items };
  }

  /** QA3: phone / in-person decision (optionally first creating a revision from the current lines). */
  async decide(actor: Actor, ticketId: string, input: RecordDecisionData, now = new Date()): Promise<RecordDecisionResponse> {
    const result = await this.db(actor)
      .tx(async (tx) => {
        const settings = await this.quoteSettingsRow(tx);
        const event = input.decision === 'APPROVED' ? 'approved' : 'declined';
        const target = (row: Ticket) => quoteStatusTarget(event, { statusId: row.statusId, statusCategory: row.statusCategory as StatusCategory }, settings);
        const t = await this.lockForQuote(tx, ticketId, target);
        let rev;
        if (input.revisionId) {
          rev = await tx.quoteRevision.findFirst({ where: { id: input.revisionId, ticketId } });
          if (!rev) throw notFound();
          const decided = await tx.quoteDecision.findFirst({ where: { revisionId: rev.id }, select: { id: true } });
          if (decided || !canDecideRevision({ state: rev.state as QuoteRevisionState, expiresAt: rev.expiresAt }, { statusCategory: t.statusCategory as StatusCategory }, now)) {
            throw apiError('QUOTE_NOT_PENDING');
          }
        } else {
          if (t.statusCategory === 'CLOSED') throw apiError('QUOTE_NOT_PENDING');
          if (t.itemsVersion !== input.itemsVersion) throw staleQuote();
          rev = (await this.createRevision(tx, actor, t, 'NONE', null, now)).rev;
        }
        let signatureAttachmentId: string | null = null;
        if (input.signature) {
          const [staged] = await this.attachments.claimStaged(tx, actor, [input.signature.stagedId], 'SIGNATURE', now);
          const termsNumber = rev.termsVersionId ? ((await tx.termsVersion.findFirst({ where: { id: rev.termsVersionId } }))?.number ?? null) : null;
          const att = await this.attachments.insertSignature(
            tx,
            actor,
            ticketId,
            AttachmentsService.stagedFile(staged!),
            { context: 'QUOTE', termsVersionId: rev.termsVersionId, termsNumber, signerName: input.signature.signerName },
            now,
          );
          signatureAttachmentId = att.id;
        }
        await tx.quoteDecision.create({
          data: {
            shopId: actor.shopId,
            ticketId,
            revisionId: rev.id,
            decision: input.decision,
            channel: input.channel,
            via: null,
            signerName: input.signature?.signerName ?? null,
            reason: input.note,
            signatureAttachmentId,
            recordedByUserId: actor.userId,
            createdAt: now,
          },
        });
        await tx.quoteRevision.update({ where: { id: rev.id }, data: { state: input.decision } });
        await tx.ticket.update({ where: { id: ticketId }, data: { quoteDeclinedAt: input.decision === 'DECLINED' ? now : null } });
        await tx.ticketEvent.create({
          data: {
            shopId: actor.shopId,
            ticketId,
            actorUserId: actor.userId,
            type: 'approval_decided',
            data: { revisionId: rev.id, revisionNumber: rev.number, decision: input.decision, channel: input.channel, via: null, reason: input.note, signerName: input.signature?.signerName ?? null },
            createdAt: now,
          },
        });
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'quote.decision_recorded',
          entityId: ticketId,
          after: { revisionId: rev.id, revisionNumber: rev.number, decision: input.decision, channel: input.channel },
        });
        const movedToStatusId = await this.systemMove(tx, actor, t, target(t), input.decision === 'APPROVED' ? 'quote_approved' : 'quote_declined', now);
        const revision = (await revisionDtos(tx, ticketId, now)).find((r) => r.id === rev.id)!;
        return { revision, movedToStatusId };
      })
      .catch(mapStatusRace);
    const items = await this.db(actor).tx((tx) => this.itemsResponse(tx, actor, ticketId, now));
    return { ...result, items };
  }

  // ---------- Settings → Tickets: quote & signature settings ----------

  private async settingsDto(tx: ScopedTx): Promise<QuoteSettings> {
    const s = await this.quoteSettingsRow(tx);
    const ids = [s.quoteSentStatusId, s.quoteApprovedStatusId, s.quoteDeclinedStatusId];
    const statuses = new Map((await tx.ticketStatus.findMany({ where: { id: { in: ids.filter((x): x is string => !!x) } } })).map((r) => [r.id, r]));
    const visible = (id: string | null) => (id && statuses.get(id) && !statuses.get(id)!.isHidden && statuses.get(id)!.category !== 'CLOSED' ? id : null);
    return {
      quoteValidityDays: s.quoteValidityDays,
      quoteSentStatusId: visible(s.quoteSentStatusId),
      quoteApprovedStatusId: visible(s.quoteApprovedStatusId),
      quoteDeclinedStatusId: visible(s.quoteDeclinedStatusId),
      intakeSignature: s.intakeSignature as SignatureMode,
      pickupSignature: s.pickupSignature as SignatureMode,
      hiddenTargetWarning: ids.some((id) => id !== null && visible(id) === null),
      updatedAt: s.updatedAt.toISOString(),
    };
  }

  async getSettings(actor: Actor): Promise<QuoteSettings> {
    return this.db(actor).tx((tx) => this.settingsDto(tx));
  }

  async updateSettings(actor: Actor, input: UpdateQuoteSettingsInput): Promise<QuoteSettings> {
    return this.db(actor).tx(async (tx) => {
      const before = await this.settingsDto(tx);
      for (const field of ['quoteSentStatusId', 'quoteApprovedStatusId', 'quoteDeclinedStatusId'] as const) {
        const id = input[field];
        if (!id) continue;
        const s = await tx.ticketStatus.findFirst({ where: { id } });
        if (!s) throw validationFailed([{ path: [field], message: 'Choose one of your statuses' }]);
        if (s.isHidden || s.category === 'CLOSED') throw validationFailed([{ path: [field], message: 'Choose a visible status that is not closed' }]);
      }
      const row = await this.quoteSettingsRow(tx);
      await tx.shopTicketSettings.update({ where: { id: row.id }, data: { ...input } });
      const after = await this.settingsDto(tx);
      const pick = (s: QuoteSettings) => {
        const { updatedAt: _u, hiddenTargetWarning: _h, ...rest } = s;
        return rest as Record<string, unknown>;
      };
      const diff = changedFields(pick(before), pick(after));
      if (diff) await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'shop.ticket_settings_updated', entityId: actor.shopId, ...diff });
      return after;
    });
  }

}
