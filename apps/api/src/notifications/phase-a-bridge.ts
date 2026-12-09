/**
 * Sprint 3 merge: the messaging/public side (phase B) plugged into phase A's seams, and phase A's quote, photo and
 * logo data behind the public page's port.
 *
 * - `PUBLIC_LINKS` → `NotificationsPublicLinks`: real `/s/{token}` links for the receipt QR (`?v=p`) and the quote
 *   approval URL after a send (`?v=c&q={n}#quote`).
 * - `CUSTOMER_MESSAGING_DATA` → `NotificationsCustomerMessagingData`: messages in the export ZIP, erase-dialog counts.
 * - `QUOTE_SEND_HOOKS` → `NotificationsQuoteSendHooks`: explicit channel checks before a quote send, and the
 *   `approval_requested` hand-off processed right after the commit (no wait for the worker's tick).
 * - `PublicTicketPort` → `QuotesPublicTicketPort`: latest revision, link decision (A's decision rules and status
 *   move), customer-visible photos, shop logo.
 */
import { Inject, Injectable } from '@nestjs/common';
import {
  type CustomerExportJson,
  type MessageChannel,
  type MessageDirection,
  type MessageStatus,
  type PublicStatusPage,
  publicStatusUrl,
  type QuoteDecisionValue,
  type QuoteSendPreview,
  type QuoteSendPreviewQuery,
  type QuoteRevisionState,
  type SignedFileUrl,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import { ensureStatusLink, eraseMessagingPreview, exclusionError, loadCustomerCtx, loadShopCtx, sendWithFallbacks } from '@repairos/notifications';
import { CONFIG, type AppConfig } from '../config';
import type { CustomerMessagingData } from '../customers/customer-files.service';
import { FileStorageService } from '../files/storage.service';
import { PrismaService } from '../prisma/prisma.service';
import type { PublicLinkProvider, QuoteSendHooks } from '../quotes/public-links';
import { revisionDtos, snapshotLine } from '../quotes/quote-read';
import type { Actor } from '../auth/auth-context';
import { apiError } from '../common/errors';
import { TicketMessagingService } from './ticket-messaging.service';
import { QuotesService } from '../quotes/quotes.service';
import { toApiException } from './common';
import { NotifyService } from './notify.service';
import { type LinkDecisionInput, PublicTicketPort, type PublicRevision } from './public-ticket.port';

@Injectable()
export class NotificationsPublicLinks implements PublicLinkProvider {
  constructor(@Inject(CONFIG) private readonly config: AppConfig) {}

  async statusUrl(tx: ScopedTx, ticketId: string, opts: { create: boolean; quoteRevisionNumber?: number }): Promise<string | null> {
    const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { shopId: true } });
    if (!t) return null;
    if (!opts.create) {
      const existing = await tx.publicTicketLink.findFirst({ where: { ticketId, purpose: 'STATUS', revokedAt: null }, select: { id: true } });
      if (!existing) return null;
    }
    const link = await ensureStatusLink(tx, this.config.notify.keyring, t.shopId, ticketId);
    return opts.quoteRevisionNumber
      ? publicStatusUrl(this.config.notify.appUrl, link.token, { via: 'c', quote: true, revisionNumber: opts.quoteRevisionNumber })
      : publicStatusUrl(this.config.notify.appUrl, link.token, { via: 'p' });
  }
}

@Injectable()
export class NotificationsCustomerMessagingData implements CustomerMessagingData {
  async exportMessages(tx: ScopedTx, customerId: string, ticketNumberById: Map<string, string>): Promise<CustomerExportJson['messages']> {
    const rows = await tx.message.findMany({ where: { customerId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return rows.map((r) => ({
      ticketNumber: r.ticketId ? (ticketNumberById.get(r.ticketId) ?? null) : null,
      direction: r.direction as MessageDirection,
      channel: r.channel as MessageChannel,
      to: r.to,
      from: r.from,
      subject: r.subject,
      body: r.body,
      status: r.status as MessageStatus,
      createdAt: r.createdAt.toISOString(),
      sentAt: r.sentAt?.toISOString() ?? null,
      deliveredAt: r.deliveredAt?.toISOString() ?? null,
    }));
  }

  previewCounts(tx: ScopedTx, customerId: string): Promise<{ messages: number; activePublicLinks: number }> {
    return eraseMessagingPreview(tx, customerId);
  }
}

@Injectable()
export class NotificationsQuoteSendHooks implements QuoteSendHooks {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotifyService) private readonly notify: NotifyService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** An explicitly chosen channel must be usable now (same rules the message will meet). Copy-only skips. */
  async beforeSend(actor: { shopId: string; userId: string }, ticketId: string, input: { channel?: string | null; copyOnly?: boolean }): Promise<void> {
    if (input.copyOnly || !input.channel) return;
    const channel = input.channel as MessageChannel;
    try {
      await this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx(async (tx) => {
        const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { customerId: true } });
        if (!t) return; // A answers 404
        const shop = await loadShopCtx(tx, this.config.notify);
        const customer = await loadCustomerCtx(tx, t.customerId);
        if (!customer || customer.erased) return;
        const pick = await this.notify.engine.pick(tx, shop, customer, { purpose: 'automatic', content: 'template', key: 'quote_ready', now: new Date() });
        if (pick.usable.some((u) => u.channel === channel)) return;
        const ex = pick.excluded.find((e) => e.channel === channel);
        throw exclusionError(channel, ex?.reason ?? 'CHANNEL_OFF');
      });
    } catch (err) {
      throw toApiException(err);
    }
  }

  /** Processes the ticket's pending outbox rows now (the worker would otherwise pick them up within 15 s). */
  async afterSend(shopId: string, ticketId: string): Promise<void> {
    try {
      const rows = await this.prisma.forShop({ shopId }).client.notificationOutbox.findMany({ where: { ticketId, processedAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true } });
      for (const r of rows) {
        const result = await this.notify.engine.processOutboxRow(shopId, r.id);
        if (this.config.messageDispatch === 'sync') for (const id of result.toSend) await sendWithFallbacks(this.notify.engine, shopId, id);
        else await this.notify.dispatch(shopId, result.toSend);
      }
    } catch {
      // Best effort: the worker's scheduler processes anything left.
    }
  }
}

/** The public page's view of phase A data. */
@Injectable()
export class QuotesPublicTicketPort extends PublicTicketPort {
  constructor(
    @Inject(QuotesService) private readonly quotes: QuotesService,
    @Inject(FileStorageService) private readonly storage: FileStorageService,
  ) {
    super();
  }

  async lockForDecision(tx: ScopedTx, ticketId: string, decision: QuoteDecisionValue): Promise<{ statusCategory: string }> {
    return this.quotes.lockForLinkDecision(tx, ticketId, decision);
  }

  async latestRevision(tx: ScopedTx, ticketId: string): Promise<PublicRevision | null> {
    const [r] = await revisionDtos(tx, ticketId, new Date(), { latestOnly: true });
    if (!r) return null;
    const row = await tx.quoteRevision.findFirstOrThrow({ where: { id: r.id }, select: { state: true, expiresAt: true, termsVersionId: true } });
    const terms = row.termsVersionId ? await tx.termsVersion.findFirst({ where: { id: row.termsVersionId }, select: { number: true, body: true } }) : null;
    return {
      id: r.id,
      number: r.number,
      state: row.state as QuoteRevisionState,
      expiresAt: row.expiresAt,
      lines: r.lines.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor,
        discountMinor: l.discountMinor,
        discountPercentBp: l.discountPercentBp,
        totalMinor: l.totalMinor,
        warrantyDays: l.warrantyDays,
        chargeMode: l.chargeMode,
      })),
      totals: r.totals,
      terms: terms ? { number: terms.number, body: terms.body } : null,
      decision: r.decision ? { decision: r.decision.decision, decidedAt: new Date(r.decision.createdAt) } : null,
    };
  }

  async revisionBelongsTo(tx: ScopedTx, ticketId: string, revisionId: string): Promise<boolean> {
    return (await tx.quoteRevision.count({ where: { id: revisionId, ticketId } })) > 0;
  }

  async decideByLink(tx: ScopedTx, input: LinkDecisionInput): Promise<void> {
    const t = await tx.ticket.findFirstOrThrow({ where: { id: input.ticketId } });
    await this.quotes.applyLinkDecision(
      tx,
      t.shopId,
      t,
      { revisionId: input.revisionId, decision: input.decision, signerName: input.signerName, reason: input.reason, ip: input.ip, userAgent: input.userAgent, via: input.via },
      input.now,
    );
  }

  async customerPhotos(tx: ScopedTx, ticketId: string): Promise<PublicStatusPage['photos']> {
    const rows = await tx.attachment.findMany({
      where: { ticketId, kind: 'PHOTO', visibility: 'CUSTOMER', deletedAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return Promise.all(
      rows.map(async (a) => ({
        id: a.id,
        caption: a.caption,
        thumb: await this.storage.signedUrl(a.shopId, a.thumbKey ?? a.storageKey),
        full: await this.storage.signedUrl(a.shopId, a.storageKey),
        createdAt: a.createdAt.toISOString(),
      })),
    );
  }

  async shopLogo(tx: ScopedTx): Promise<SignedFileUrl | null> {
    const settings = await tx.shopPrintSettings.findFirst({ select: { logoAttachmentId: true } });
    if (!settings?.logoAttachmentId) return null;
    const a = await tx.attachment.findFirst({ where: { id: settings.logoAttachmentId, deletedAt: null } });
    return a ? this.storage.signedUrl(a.shopId, a.storageKey) : null;
  }
}

/** GET /api/tickets/:id/quote/send-preview (QA1.1 Send quote dialog). */
@Injectable()
export class QuoteSendPreviewService {
  constructor(
    @Inject(QuotesService) private readonly quotes: QuotesService,
    @Inject(TicketMessagingService) private readonly messaging: TicketMessagingService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  async preview(actor: Actor, ticketId: string, channel: QuoteSendPreviewQuery['channel'], now = new Date()): Promise<QuoteSendPreview> {
    const items = await this.quotes.items(actor, ticketId);
    const ticket = await this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).client.ticket.findFirst({ where: { id: ticketId }, select: { statusCategory: true } });
    if (ticket?.statusCategory === 'CLOSED') throw apiError('TICKET_CLOSED');
    const settings = await this.quotes.getSettings(actor);
    const compose = await this.messaging.compose(actor, ticketId, { templateKey: 'quote_ready', channel }, now, 'automatic');
    const canSend = items.quote.source === 'lines' && items.totals.totalMinor > 0;
    return {
      itemsVersion: items.itemsVersion,
      source: items.quote.source,
      lines: items.items.map(snapshotLine),
      totals: items.totals,
      validUntil: new Date(now.getTime() + settings.quoteValidityDays * 86_400_000).toISOString(),
      compose,
      canSend,
      blockedBy: canSend ? null : 'QUOTE_EMPTY',
    };
  }
}
