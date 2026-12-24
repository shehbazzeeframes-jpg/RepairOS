import {
  automaticSendSkipReason,
  blockedReasonText,
  type ChannelExclusionReason,
  type ChannelPick,
  chargeSmsWithCredits,
  FAILED_MESSAGE_STATUSES,
  HELP_REPLY_TEMPLATE,
  MAX_AUTO_MESSAGES_PER_SHOP_PER_HOUR,
  type MessageChannel,
  type MessageSkipReason,
  type MessageStatus,
  type MessageTrigger,
  optOutEffects,
  type OptOutEvent,
  pickChannels,
  publicStatusUrl,
  RECEIPT_MESSAGE_TRIGGERS,
  sendTiming,
  statusTemplateKey,
  TEMPORARY_RETRY_DELAYS_SECONDS,
  US_FIRST_SMS_STOP_NOTICE,
  formatPhone,
  isQuietHours,
  nextQuietEnd,
  usageMonth,
  type UsableChannel,
} from '@repairos/contracts';
import { escapeHtml } from '@repairos/email';
import {
  afterCommit,
  consumeSmsCredits,
  lockSmsCredits,
  type PrismaClient,
  Prisma,
  returnSmsCredits,
  type ScopedTx,
  tenantDb,
} from '@repairos/db';
import {
  MessagingSendError,
  toGsmFriendly,
  type InboundMessageEvent,
  type MessagingProvider,
  type StatusUpdateEvent,
  type WhatsAppTemplateRef,
} from '@repairos/messaging';
import type { NotifyConfig } from './config';
import {
  channelContext,
  channelShop,
  type CustomerCtx,
  ensureMessagingDefaults,
  loadCustomerCtx,
  loadQuota,
  loadShopCtx,
  loadTemplate,
  loadTicketCtx,
  quietOf,
  type ShopCtx,
  type TicketCtx,
  ticketValues,
  whatsappTemplateState,
} from './context';
import { ensureOptOutLink, ensureStatusLink } from './links';
import type { ProviderRegistry } from './providers';
import { renderText, smsCount, type TemplateValues } from './render';

/**
 * Customer notification engine shared by the API (manual sends, previews, webhooks) and the worker (outbox
 * consumer, scheduler, sending). Every database step runs in a `tenantDb(shop).tx`; provider calls never run inside
 * a transaction (at-most-once: a message is claimed — `sendStartedAt` — and committed before the provider call).
 *
 * Lock order (packages/db/README.md): customers (3) → tickets (4) → … → public_ticket_links (7) → messages (8) →
 * ticket_notification_states (9) → sms_usage_months (10). notification_outbox rows are taken FOR UPDATE SKIP LOCKED
 * (never waits) before anything else.
 */

export interface EngineLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface EngineDeps {
  prisma: PrismaClient;
  config: NotifyConfig;
  providers: ProviderRegistry;
  logger?: EngineLogger;
}

/** Outbound statuses that count as "sent" for the per-ticket/per-shop automatic limits and the US first-SMS rule. */
const HANDED_OVER: MessageStatus[] = ['QUEUED', 'SENT', 'DELIVERED', 'READ', 'UNDELIVERED', 'TO_SEND', 'SENT_MANUALLY'];
const STATUS_RANK: Partial<Record<MessageStatus, number>> = { QUEUED: 1, SENT: 2, DELIVERED: 3, READ: 4, UNDELIVERED: 5, FAILED: 5 };
/** Provider error code → plain words for the timeline (§6.6.2). */
const ERROR_WORDS: Record<string, string> = {
  INVALID_RECIPIENT: "Number can't receive this message",
  RECIPIENT_OPTED_OUT: 'The customer opted out (replied STOP)',
  OUTSIDE_SESSION_WINDOW: 'Outside the WhatsApp 24-hour window',
  TEMPLATE_ERROR: 'WhatsApp template not accepted',
  AUTH: 'Messaging account not working',
  RATE_LIMITED: 'Provider busy',
  PROVIDER_UNAVAILABLE: 'Provider unavailable',
  BAD_REQUEST: 'Message rejected',
  UNKNOWN: 'Sending failed',
  INTERRUPTED: 'Sending was interrupted; check before retrying',
};

/**
 * Review M4: a provider webhook event is recorded (idempotency row, `app_record_webhook_event`) in the SAME transaction
 * that applies it. If applying fails, the record rolls back too and the provider's retry is processed, not dropped as
 * a duplicate. A duplicate waits on the unique index until the first delivery commits (lock level 0, before customers).
 */
export interface WebhookEventRef {
  provider: 'TWILIO' | 'RESEND';
  eventId: string;
  providerMessageId: string | null;
  /** Status payload kept for a status callback that arrives before its message has a provider id. */
  payload: string | null;
}

async function recordWebhookEvent(tx: ScopedTx, shopId: string, e: WebhookEventRef): Promise<boolean> {
  const rows = await tx.$queryRaw<{ fresh: boolean }[]>`
    SELECT app_record_webhook_event(${e.provider}, ${e.eventId}, ${shopId}, ${e.providerMessageId}, ${e.payload}::jsonb) AS "fresh"`;
  return rows[0]?.fresh === true;
}

export interface PlanResult {
  /** Messages ready to be handed to the provider now (QUEUED). */
  toSend: string[];
  created: string[];
}

export type MessageRow = Prisma.MessageGetPayload<object>;

export class ApiLikeError extends Error {
  constructor(
    readonly code:
      | 'CHANNEL_NOT_AVAILABLE'
      | 'CUSTOMER_OPTED_OUT'
      | 'NO_CONTACT_ADDRESS'
      | 'OUTSIDE_WHATSAPP_WINDOW'
      | 'SMS_QUOTA_EXCEEDED'
      | 'MESSAGE_TOO_LONG'
      | 'MESSAGE_NOT_ACTIONABLE'
      | 'NOT_FOUND'
      | 'TEMPLATE_INVALID',
    message: string,
  ) {
    super(message);
    this.name = 'ApiLikeError';
  }
}

const EXCLUSION_ERROR: Record<ChannelExclusionReason, ApiLikeError['code']> = {
  CUSTOMER_ERASED: 'NOT_FOUND',
  CHANNEL_OFF: 'CHANNEL_NOT_AVAILABLE',
  CHANNEL_PENDING: 'CHANNEL_NOT_AVAILABLE',
  SMS_NOT_OFFERED: 'CHANNEL_NOT_AVAILABLE',
  OPTED_OUT: 'CUSTOMER_OPTED_OUT',
  NO_MOBILE: 'NO_CONTACT_ADDRESS',
  INTERNATIONAL_NUMBER: 'NO_CONTACT_ADDRESS',
  NO_WHATSAPP_NUMBER: 'NO_CONTACT_ADDRESS',
  NO_EMAIL: 'NO_CONTACT_ADDRESS',
  EMAIL_BOUNCED: 'NO_CONTACT_ADDRESS',
  QUOTA_USED_UP: 'SMS_QUOTA_EXCEEDED',
  OUTSIDE_WHATSAPP_WINDOW: 'OUTSIDE_WHATSAPP_WINDOW',
  TEMPLATE_NOT_APPROVED: 'CHANNEL_NOT_AVAILABLE',
};

export function exclusionError(channel: MessageChannel, reason: ChannelExclusionReason): ApiLikeError {
  const words: Partial<Record<ChannelExclusionReason, string>> = {
    OPTED_OUT: `The customer opted out of ${channel === 'WHATSAPP' ? 'WhatsApp' : channel === 'SMS' ? 'SMS' : 'email'} updates`,
    QUOTA_USED_UP: "This month's SMS allowance and extra SMS are used up",
    OUTSIDE_WHATSAPP_WINDOW: "Outside WhatsApp's 24-hour window: send with the 'General update' template",
  };
  return new ApiLikeError(EXCLUSION_ERROR[reason], words[reason] ?? `This channel can't be used: ${reason.toLowerCase().replace(/_/g, ' ')}`);
}

interface Rendered {
  body: string;
  subject: string | null;
  segments: number | null;
  encoding: 'GSM7' | 'UCS2' | null;
  stopNoticeAppended: boolean;
  /** WhatsApp API outside the window: the approved library template. */
  template: WhatsAppTemplateRef | null;
  html: string | null;
  unsubscribeToken: string | null;
}

export class NotificationEngine {
  constructor(private readonly deps: EngineDeps) {}

  get config(): NotifyConfig {
    return this.deps.config;
  }

  db(shopId: string, userId: string | null = null) {
    return tenantDb(this.deps.prisma, { shopId, userId });
  }

  // ======================================================================================== outbox consumer

  /**
   * Consumes one notification_outbox row exactly once: under `FOR UPDATE SKIP LOCKED` (a second worker skips it), it
   * plans at most one message per event (`messages.sourceEventId` unique) and sets `processedAt` in the same commit.
   * A crash before the commit leaves the row pending; a crash after it leaves nothing to redo.
   */
  async processOutboxRow(shopId: string, outboxId: string, now = new Date()): Promise<PlanResult> {
    try {
      return await this.db(shopId).tx(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string; type: string; data: Prisma.JsonValue; ticketId: string; ticketEventId: string; createdAt: Date }[]>`
          SELECT "id", "type", "data", "ticketId", "ticketEventId", "createdAt" FROM "notification_outbox"
          WHERE "id" = ${outboxId} AND "processedAt" IS NULL FOR UPDATE SKIP LOCKED`;
        const row = rows[0];
        if (!row) return { toSend: [], created: [] };
        const result = await this.planFromEvent(tx, row, now);
        await tx.notificationOutbox.update({ where: { id: row.id }, data: { processedAt: now, attempts: { increment: 1 } } });
        return result;
      });
    } catch (err) {
      await this.db(shopId)
        .client.notificationOutbox.update({ where: { id: outboxId }, data: { attempts: { increment: 1 }, lastError: String(err instanceof Error ? err.message : err).slice(0, 300) } })
        .catch(() => undefined);
      throw err;
    }
  }

  private async planFromEvent(
    tx: ScopedTx,
    row: { id: string; type: string; data: Prisma.JsonValue; ticketId: string; createdAt: Date },
    now: Date,
  ): Promise<PlanResult> {
    const d = (row.data ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
    const shop = await loadShopCtx(tx, this.config);
    const ticket = await loadTicketCtx(tx, shop, row.ticketId);
    if (!ticket) return { toSend: [], created: [] };

    if (row.type === 'approval_requested') return this.planQuoteMessage(tx, shop, ticket, row, d, now);

    const statusId = row.type === 'status_changed' || row.type === 'reopened' ? str(d.toStatusId) : str(d.statusId);
    if (!statusId) return { toSend: [], created: [] };
    if (row.type === 'status_changed' && d.notifyPending === false) return { toSend: [], created: [] };
    const status = await tx.ticketStatus.findFirst({ where: { id: statusId }, select: { id: true, notifyCustomer: true } });
    // NT1.1: muted tickets and shops with automatic updates off plan nothing.
    if (!status?.notifyCustomer || ticket.muted || !shop.settings.autoUpdatesEnabled) return { toSend: [], created: [] };
    const customer = await loadCustomerCtx(tx, ticket.customerId);
    if (!customer) return { toSend: [], created: [] };

    // NT1.6: a quote message for this ticket in the same minute wins; the status message is skipped (superseded).
    const quoteRecent = await tx.message.findFirst({
      where: { ticketId: ticket.id, trigger: 'QUOTE', createdAt: { gte: new Date(row.createdAt.getTime() - this.config.graceSeconds * 1000) } },
      select: { id: true },
    });
    const key = statusTemplateKey(statusId);
    const pick = await this.pick(tx, shop, customer, { purpose: 'automatic', content: 'template', key, now });
    const first = pick.usable[0];
    const base = {
      ticketId: ticket.id,
      customerId: customer.id,
      direction: 'OUTBOUND',
      trigger: 'STATUS' as MessageTrigger,
      templateKey: key,
      statusId,
      sourceEventId: row.id,
      createdAt: row.createdAt,
    };
    if (quoteRecent) {
      const id = await this.insertMessage(tx, shop, { ...base, channel: first?.channel ?? 'SMS', status: 'SKIPPED', skipReason: 'SUPERSEDED' });
      return { toSend: [], created: [id] };
    }
    if (!first) {
      const id = await this.insertMessage(tx, shop, { ...base, channel: pick.excluded[0]?.channel ?? 'SMS', status: 'BLOCKED', blockedReasons: pick.excluded });
      await this.refreshTicketFlags(tx, ticket.id);
      return { toSend: [], created: [id] };
    }
    // B27: 60-second grace delay from the status change; re-checked when due.
    const id = await this.insertMessage(tx, shop, {
      ...base,
      channel: first.channel,
      delivery: first.delivery,
      to: first.to,
      status: 'PLANNED',
      scheduledFor: new Date(row.createdAt.getTime() + this.config.graceSeconds * 1000),
    });
    return { toSend: [], created: [id] };
  }

  /**
   * `approval_requested` (written by the quote send, phase A): plans the "Quote ready" message through the requested
   * channel (`data.channel`, else the first usable one). COPIED / NONE (copy link only, counter) plan nothing.
   * Status messages of this ticket still in their grace delay are skipped as superseded (NT1.6).
   */
  private async planQuoteMessage(tx: ScopedTx, shop: ShopCtx, ticket: TicketCtx, row: { id: string; createdAt: Date }, d: Record<string, unknown>, now: Date): Promise<PlanResult> {
    const sentVia = typeof d.sentVia === 'string' ? d.sentVia : null;
    const requested = (typeof d.channel === 'string' ? d.channel : Array.isArray(d.channels) && typeof d.channels[0] === 'string' ? d.channels[0] : null) as MessageChannel | null;
    if (sentVia === 'COPIED' || sentVia === 'NONE' || (!requested && sentVia === null && d.copyOnly === true)) return { toSend: [], created: [] };
    const customer = await loadCustomerCtx(tx, ticket.customerId);
    if (!customer) return { toSend: [], created: [] };
    await tx.message.updateMany({
      where: { ticketId: ticket.id, trigger: 'STATUS', status: 'PLANNED', createdAt: { gte: new Date(row.createdAt.getTime() - this.config.graceSeconds * 1000) } },
      data: { status: 'SKIPPED', skipReason: 'SUPERSEDED', scheduledFor: null },
    });
    // Quote messages are charged like automatic ones (no overflow: chargeSmsSegments('QUOTE')).
    const pick = await this.pick(tx, shop, customer, { purpose: 'automatic', content: 'template', key: 'quote_ready', now });
    const chosen = (requested && pick.usable.find((u) => u.channel === requested)) || pick.usable[0];
    const totalMinor = numberOf(d.totalMinor) ?? numberOf((d.total as { amountMinor?: unknown } | undefined)?.amountMinor);
    const base = {
      ticketId: ticket.id,
      customerId: customer.id,
      direction: 'OUTBOUND',
      trigger: 'QUOTE' as MessageTrigger,
      templateKey: 'quote_ready',
      sourceEventId: row.id,
      quoteRevisionId: typeof d.revisionId === 'string' ? d.revisionId : null,
      quoteRevisionNumber: numberOf(d.revisionNumber),
      quoteTotalMinor: totalMinor,
      sendAt: d.sendAt === 'now' ? 'now' : 'quiet_end',
      createdAt: row.createdAt,
    };
    if (!chosen) {
      const id = await this.insertMessage(tx, shop, { ...base, channel: requested ?? pick.excluded[0]?.channel ?? 'EMAIL', status: 'BLOCKED', blockedReasons: pick.excluded });
      await this.refreshTicketFlags(tx, ticket.id);
      return { toSend: [], created: [id] };
    }
    const id = await this.insertMessage(tx, shop, { ...base, channel: chosen.channel, delivery: chosen.delivery, to: chosen.to, status: 'PLANNED', scheduledFor: row.createdAt });
    // quote_revisions.sentVia / messageId (phase A table); sentAt is set when the message is handed over.
    if (base.quoteRevisionId) {
      await tx.quoteRevision.updateMany({ where: { id: base.quoteRevisionId, ticketId: ticket.id }, data: { sentVia: chosen.channel, messageId: id } });
    }
    const r = await this.advanceInTx(tx, id, now);
    return { toSend: r === 'send' ? [id] : [], created: [id] };
  }

  // ======================================================================================== scheduler

  /**
   * Work the scheduler found due for a message: 'due' (grace delay / quiet hours over → re-check and queue), 'send'
   * (QUEUED, waiting for an attempt), 'stale' (claimed > 10 min without a provider id → FAILED, never resent
   * automatically), 'expire' (click-to-chat task not opened in 24 h → SKIPPED NOT_SENT).
   */
  async advance(shopId: string, messageId: string, kind: 'due' | 'send' | 'stale' | 'expire', now = new Date()): Promise<'send' | 'done'> {
    if (kind === 'send') return 'send';
    return this.db(shopId).tx(async (tx) => {
      if (kind === 'stale') {
        const n = await tx.message.updateMany({
          where: { id: messageId, status: 'QUEUED', providerMessageId: null, sendStartedAt: { lt: new Date(now.getTime() - 10 * 60_000) } },
          data: { status: 'FAILED', failedAt: now, errorCode: 'INTERRUPTED', errorMessage: ERROR_WORDS.INTERRUPTED },
        });
        if (n.count) await this.refreshFlagsForMessage(tx, messageId);
        return 'done';
      }
      if (kind === 'expire') {
        await tx.message.updateMany({
          where: { id: messageId, status: 'TO_SEND', createdAt: { lt: new Date(now.getTime() - 24 * 3_600_000) } },
          data: { status: 'SKIPPED', skipReason: 'NOT_SENT' },
        });
        return 'done';
      }
      return this.advanceInTx(tx, messageId, now);
    });
  }

  /**
   * PLANNED/SCHEDULED message reached its time: §6.2.3 re-check, channel re-selection, quiet hours, quota charge,
   * render with the CURRENT template, then QUEUED (provider) or TO_SEND (click-to-chat).
   */
  async advanceInTx(tx: ScopedTx, messageId: string, now: Date): Promise<'send' | 'done'> {
    const [m] = await tx.$queryRaw<MessageRow[]>`SELECT * FROM "messages" WHERE "id" = ${messageId} FOR UPDATE`;
    if (!m || (m.status !== 'PLANNED' && m.status !== 'SCHEDULED')) return 'done';
    if (m.scheduledFor && m.scheduledFor.getTime() > now.getTime()) return 'done';
    const shop = await loadShopCtx(tx, this.config);
    const ticket = m.ticketId ? await loadTicketCtx(tx, shop, m.ticketId) : null;
    const customer = m.customerId ? await loadCustomerCtx(tx, m.customerId) : null;
    const skip = async (reason: MessageSkipReason) => {
      await tx.message.update({ where: { id: m.id }, data: { status: 'SKIPPED', skipReason: reason, scheduledFor: null } });
      return 'done' as const;
    };
    if (!customer || customer.erased) return skip('CUSTOMER_ERASED');
    // Sprint 6 (B6.5): a read-only shop sends no customer messages; planned and scheduled ones are not sent either.
    if (
      shop.accessMode === 'READ_ONLY' &&
      m.trigger !== 'KEYWORD_REPLY' &&
      !isReceiptTrigger(m.trigger)
    )
      return skip('SHOP_READ_ONLY');

    if (m.trigger === 'STATUS' && ticket) {
      const status = m.statusId ? await tx.ticketStatus.findFirst({ where: { id: m.statusId }, select: { category: true } }) : null;
      const dayAgo = new Date(now.getTime() - 24 * 3_600_000);
      const hourAgo = new Date(now.getTime() - 3_600_000);
      const [sentToday, sentHour] = await Promise.all([
        tx.message.count({ where: { ticketId: ticket.id, trigger: 'STATUS', status: { in: HANDED_OVER }, sentAt: { gte: dayAgo } } }),
        tx.message.count({ where: { trigger: { in: ['STATUS', 'QUOTE'] }, status: { in: HANDED_OVER }, sentAt: { gte: hourAgo } } }),
      ]);
      const reason = automaticSendSkipReason({
        messageStatusId: m.statusId,
        messageStatusIsClosed: status?.category === 'CLOSED',
        ticket: { statusId: ticket.statusId, closed: ticket.statusCategory === 'CLOSED', muted: ticket.muted },
        customerErased: customer.erased,
        autoUpdatesEnabled: shop.settings.autoUpdatesEnabled,
        sentTodayForTicket: sentToday,
        sentThisHourForShop: Math.min(sentHour, MAX_AUTO_MESSAGES_PER_SHOP_PER_HOUR),
      });
      if (reason) return skip(reason);
    }

    const purpose = m.trigger === 'STATUS' ? 'automatic' : 'manual';
    const content = m.customBody ? 'custom' : 'template';
    const key = m.templateKey ?? 'general_update';
    let pick = await this.pick(tx, shop, customer, { purpose, content, key, now });
    // Manual sends keep the channel staff chose while it is still usable; automatic ones take the first usable.
    let chosen = (m.trigger !== 'STATUS' ? pick.usable.find((u) => u.channel === m.channel) : undefined) ?? pick.usable[0];
    if (!chosen) return this.block(tx, m, pick.excluded);

    const timing = sendTiming({
      now,
      timeZone: shop.timezone,
      quiet: quietOf(shop),
      channel: chosen.channel,
      delivery: chosen.delivery,
      trigger: (m.trigger ?? 'MANUAL') as MessageTrigger,
      sendAt: (m.sendAt as 'now' | 'quiet_end' | null) ?? undefined,
      plannedAt: m.trigger === 'STATUS' && m.scheduledFor ? new Date(m.scheduledFor.getTime() - this.config.graceSeconds * 1000) : undefined,
      graceSeconds: this.config.graceSeconds,
    });
    if (timing.action === 'wait') {
      await tx.message.update({ where: { id: m.id }, data: { status: timing.status, scheduledFor: timing.until, channel: chosen.channel, delivery: chosen.delivery } });
      return 'done';
    }

    let rendered = await this.render(tx, shop, ticket, customer, m, chosen, now, { createLinks: true });
    if (chosen.channel === 'SMS' && chosen.delivery === 'AUTOMATIC') {
      const charge = await this.chargeSms(tx, shop, m, rendered.segments ?? 0, now);
      if (!charge.ok && m.trigger === 'MANUAL') {
        // Manual SMS over allowance + overflow (409 at request time; here only when a scheduled send became due).
        return this.block(tx, m, [...pick.excluded, { channel: 'SMS', reason: 'QUOTA_USED_UP' }]);
      }
      if (!charge.ok) {
        // §6.9.4: at 100 % automatic SMS falls back to the next channel ("SMS allowance used up").
        pick = { ...pick, usable: pick.usable.filter((u) => u.channel !== 'SMS'), excluded: [...pick.excluded, { channel: 'SMS', reason: 'QUOTA_USED_UP' }] };
        chosen = pick.usable[0];
        if (!chosen) return this.block(tx, m, pick.excluded);
        rendered = await this.render(tx, shop, ticket, customer, m, chosen, now, { createLinks: true });
      } else if (charge.overQuota) {
        await tx.message.update({ where: { id: m.id }, data: { overQuota: true } });
      }
    }
    await this.toQueued(tx, m, chosen, rendered, timing.quietHoursOverride, now);
    return chosen.delivery === 'MANUAL' ? 'done' : 'send';
  }

  private async block(tx: ScopedTx, m: MessageRow, excluded: ChannelPick['excluded']): Promise<'done'> {
    await tx.message.update({ where: { id: m.id }, data: { status: 'BLOCKED', blockedReasons: excluded as unknown as Prisma.InputJsonValue, scheduledFor: null } });
    if (m.ticketId) await this.refreshTicketFlags(tx, m.ticketId);
    return 'done';
  }

  private async toQueued(tx: ScopedTx, m: MessageRow, chosen: UsableChannel, r: Rendered, quietHoursOverride: boolean, now: Date): Promise<void> {
    const manual = chosen.delivery === 'MANUAL';
    if (m.trigger === 'QUOTE' && m.quoteRevisionId) {
      await tx.quoteRevision.updateMany({ where: { id: m.quoteRevisionId }, data: { sentVia: chosen.channel, sentAt: now, messageId: m.fallbackOfMessageId ? m.id : undefined } });
    }
    await tx.message.update({
      where: { id: m.id },
      data: {
        channel: chosen.channel,
        delivery: chosen.delivery,
        to: chosen.to,
        body: r.body,
        subject: r.subject,
        segments: r.segments,
        encoding: r.encoding,
        useApprovedTemplate: r.template !== null,
        status: manual ? 'TO_SEND' : 'QUEUED',
        scheduledFor: null,
        quietHoursOverride: m.quietHoursOverride || quietHoursOverride,
        nextAttemptAt: manual ? null : now,
        createdAt: manual ? now : undefined,
      },
    });
  }

  // ======================================================================================== quota

  /**
   * Charges SMS segments under the month's row lock (level 10): parallel workers can't overspend (§6.12). Sprint 6
   * (F31): what the monthly allowance doesn't cover is taken from SMS bundle credits (`shop_sms_credits`, locked after
   * the usage month, README lock level 11) before the manual-only overflow; read-only shops (allowance 0) never spend
   * credits. Credits taken are recorded on the message (`creditCharged`) and the month (`creditSegments`), so a failed
   * send gives back exactly those (`refundSms`).
   */
  async chargeSms(
    tx: ScopedTx,
    shop: ShopCtx,
    m: Pick<MessageRow, 'id' | 'trigger'>,
    segments: number,
    now: Date,
  ) {
    const month = usageMonth(now, shop.timezone);
    await tx.$executeRaw`
      INSERT INTO "sms_usage_months" ("id", "shopId", "month", "updatedAt") VALUES (${`smu_${shop.id}_${month}`}, ${shop.id}, ${month}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("shopId", "month") DO NOTHING`;
    const [row] = await tx.$queryRaw<{ segments: number; overflowSegments: number }[]>`
      SELECT "segments", "overflowSegments" FROM "sms_usage_months" WHERE "shopId" = ${shop.id} AND "month" = ${month} FOR UPDATE`;
    const used = row?.segments ?? 0;
    const trigger = (m.trigger ?? 'MANUAL') as MessageTrigger;
    // Lock the credits row only when the allowance can't cover this message (most sends never touch it).
    const needsCredits =
      shop.accessMode === 'FULL' &&
      trigger !== 'KEYWORD_REPLY' &&
      segments > Math.max(0, shop.smsAllowance - used);
    const credits = needsCredits ? await lockSmsCredits(tx, shop.id) : 0;
    const charge = chargeSmsWithCredits(
      {
        used,
        overflowUsed: row?.overflowSegments ?? 0,
        allowance: shop.smsAllowance,
        overflowAllowance: shop.settings.smsOverflowAllowance,
        credits,
      },
      segments,
      trigger,
    );
    if (!charge.ok) return charge;
    const fromCredits =
      charge.fromCredits > 0 ? await consumeSmsCredits(tx, shop.id, charge.fromCredits) : 0;
    if (charge.fromAllowance || charge.fromOverflow || fromCredits) {
      await tx.$executeRaw`
        UPDATE "sms_usage_months" SET "segments" = "segments" + ${charge.fromAllowance}, "overflowSegments" = "overflowSegments" + ${charge.fromOverflow},
               "creditSegments" = "creditSegments" + ${fromCredits}, "updatedAt" = now() AT TIME ZONE 'UTC'
        WHERE "shopId" = ${shop.id} AND "month" = ${month}`;
      await tx.message.update({
        where: { id: m.id },
        data: {
          segmentsCharged: charge.fromAllowance,
          overflowCharged: charge.fromOverflow,
          creditCharged: fromCredits,
          usageMonth: month,
        },
      });
      if (charge.fromAllowance || charge.fromOverflow)
        await this.usageAlerts(
          tx,
          shop,
          month,
          used + charge.fromAllowance,
          charge.fromOverflow > 0,
        );
    }
    return { ...charge, fromCredits };
  }

  /**
   * Backlog (§6.9): email the shop's owners when the month's SMS allowance reaches 80 % and 100 %, once per month per
   * threshold (`sms_usage_months.warnedAt` / `usedUpAt`, set under the month's row lock). Sent after the commit,
   * best effort (a failed email is logged, never undoes the charge).
   */
  private async usageAlerts(tx: ScopedTx, shop: ShopCtx, month: string, used: number, overflowUsed: boolean): Promise<void> {
    const allowance = shop.smsAllowance;
    if (allowance <= 0) return;
    const due: (80 | 100)[] = [];
    if (used >= Math.ceil(allowance * 0.8)) {
      const n = await tx.$executeRaw`
        UPDATE "sms_usage_months" SET "warnedAt" = now() AT TIME ZONE 'UTC' WHERE "shopId" = ${shop.id} AND "month" = ${month} AND "warnedAt" IS NULL`;
      if (n) due.push(80);
    }
    if (used >= allowance || overflowUsed) {
      const n = await tx.$executeRaw`
        UPDATE "sms_usage_months" SET "usedUpAt" = now() AT TIME ZONE 'UTC' WHERE "shopId" = ${shop.id} AND "month" = ${month} AND "usedUpAt" IS NULL`;
      if (n) due.push(100);
    }
    if (!due.length) return;
    const owners = await tx.membership.findMany({ where: { role: 'OWNER', status: 'ACTIVE' }, select: { userId: true } });
    const users = owners.length ? await tx.user.findMany({ where: { id: { in: owners.map((o) => o.userId) } }, select: { email: true, name: true } }) : [];
    const threshold = due.includes(100) ? 100 : 80; // both at once (a big send): one email, the stronger one
    const email = smsUsageEmail(shop.name, threshold, allowance, month, this.config.appUrl);
    await afterCommit(async () => {
      for (const u of users) {
        try {
          await this.deps.providers.email.send({ to: u.email, ...email }, { shopId: shop.id });
        } catch (err) {
          this.deps.logger?.warn({ shopId: shop.id, threshold, err: err instanceof Error ? err.message : String(err) }, 'SMS usage email failed');
        }
      }
      this.deps.logger?.info({ shopId: shop.id, threshold, owners: users.length }, 'SMS usage email sent');
    });
  }

  private async refundSms(tx: ScopedTx, m: MessageRow): Promise<void> {
    const credit = m.creditCharged ?? 0;
    if (!m.usageMonth || (m.segmentsCharged === 0 && m.overflowCharged === 0 && credit === 0))
      return;
    await tx.$executeRaw`
      UPDATE "sms_usage_months" SET "segments" = GREATEST(0, "segments" - ${m.segmentsCharged}),
             "overflowSegments" = GREATEST(0, "overflowSegments" - ${m.overflowCharged}),
             "creditSegments" = GREATEST(0, "creditSegments" - ${credit}), "updatedAt" = now() AT TIME ZONE 'UTC'
      WHERE "shopId" = ${m.shopId} AND "month" = ${m.usageMonth}`;
    // Lock order: the usage month (above) before the credits row (level 11).
    if (credit > 0) await returnSmsCredits(tx, m.shopId, credit);
    await tx.message.update({
      where: { id: m.id },
      data: { segmentsCharged: 0, overflowCharged: 0, creditCharged: 0 },
    });
  }

  // ======================================================================================== sending

  /**
   * Hands a QUEUED message to its provider, at most once: (1) claim (`sendStartedAt`, attempts + 1) and commit;
   * (2) provider call outside any transaction; (3) record the result. A crash between (1) and (3) leaves a claimed
   * message that the scheduler marks FAILED ("interrupted") after 10 minutes instead of sending it twice.
   * Returns the ids of fallback messages created (to send next).
   */
  async sendMessage(shopId: string, messageId: string, now = new Date()): Promise<string[]> {
    const db = this.db(shopId);
    const claimed = await db.tx(async (tx) => {
      // Lock order: the customer (3) before the message (8): a STOP / address change either committed before this
      // re-check (and is seen) or waits until the claim is committed.
      const [peek] = await tx.$queryRaw<{ customerId: string | null }[]>`SELECT "customerId" FROM "messages" WHERE "id" = ${messageId}`;
      if (peek?.customerId) await tx.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ${peek.customerId} FOR SHARE`;
      const [m] = await tx.$queryRaw<MessageRow[]>`SELECT * FROM "messages" WHERE "id" = ${messageId} FOR UPDATE`;
      if (!m || m.status !== 'QUEUED' || m.sendStartedAt || (m.nextAttemptAt && m.nextAttemptAt.getTime() > now.getTime())) return null;
      if (m.customerId !== (peek?.customerId ?? null)) return null; // changed between the two reads (erase): next tick
      const shop = await loadShopCtx(tx, this.config);
      if (await this.recheckAtSend(tx, shop, m, now)) return null;
      await tx.message.update({ where: { id: m.id }, data: { sendStartedAt: now, attempts: { increment: 1 } } });
      return { m: { ...m, attempts: m.attempts + 1 }, shop };
    });
    if (!claimed) return [];
    const { m, shop } = claimed;
    let result: { providerMessageId: string; provider: string; status: string; segments?: number } | null = null;
    let error: MessagingSendError | null = null;
    try {
      result = await this.callProvider(shop, m);
    } catch (err) {
      // Review M2: an unexpected error may have happened after the request went out: never retried automatically.
      error = err instanceof MessagingSendError ? err : new MessagingSendError(err instanceof Error ? err.message : String(err), 'INTERRUPTED');
    }
    const out = await db.tx(async (tx) => {
      if (result) {
        const status: MessageStatus = result.status === 'queued' || result.status === 'accepted' || result.status === 'sending' ? 'QUEUED' : 'SENT';
        await tx.message.update({
          where: { id: m.id },
          data: { status, provider: result.provider, providerMessageId: result.providerMessageId, sentAt: now, errorCode: null, errorMessage: null },
        });
        // Status callbacks that arrived before we stored the provider id are applied now (§6.11 race).
        const pending = await tx.$queryRaw<{ eventId: string; payload: Prisma.JsonValue }[]>`
          SELECT * FROM app_take_pending_webhook_events(${shop.id}, ${providerKind(m.channel)}, ${result.providerMessageId})`;
        const fallbacks: string[] = [];
        for (const p of pending) {
          const r = await this.applyStatusInTx(tx, m.id, p.payload as unknown as StoredStatus, now);
          if (r.fallback) fallbacks.push(r.fallback);
        }
        if (m.ticketId) await this.refreshTicketFlags(tx, m.ticketId);
        this.deps.logger?.info({ messageId: m.id, channel: m.channel, provider: result.provider }, 'message sent');
        return { fallbacks, optOut: null };
      }
      const e = error as MessagingSendError;
      const [current] = await tx.$queryRaw<MessageRow[]>`SELECT * FROM "messages" WHERE "id" = ${m.id} FOR UPDATE`;
      if (!current) return { fallbacks: [], optOut: null };
      if (e.retryable && current.attempts <= TEMPORARY_RETRY_DELAYS_SECONDS.length) {
        const delay = TEMPORARY_RETRY_DELAYS_SECONDS[current.attempts - 1] ?? 600;
        await tx.message.update({
          where: { id: m.id },
          data: { sendStartedAt: null, nextAttemptAt: new Date(now.getTime() + delay * 1000), errorCode: e.code, errorMessage: ERROR_WORDS[e.code] ?? e.message },
        });
        this.deps.logger?.warn({ messageId: m.id, code: e.code, attempt: current.attempts }, 'message send failed (will retry)');
        return { fallbacks: [], optOut: null };
      }
      // Review M2: a failure after the request may have reached the provider (timeout/reset, or a 5xx other than 503)
      // is INTERRUPTED: FAILED with no automatic resend, no channel fallback and no SMS refund (it may have gone out).
      const ambiguous = e.code === 'INTERRUPTED' || (e.code === 'PROVIDER_UNAVAILABLE' && !e.retryable);
      const code = ambiguous ? 'INTERRUPTED' : e.code;
      this.deps.logger?.warn({ messageId: m.id, code, providerCode: e.code }, 'message send failed');
      if (!ambiguous) await this.refundSms(tx, current);
      await tx.message.update({
        where: { id: m.id },
        data: { status: 'FAILED', failedAt: now, errorCode: code, errorMessage: ERROR_WORDS[code] ?? 'Sending failed' },
      });
      // Review L1: the provider says the customer opted out. Recording it locks the customer (level 3), which must not
      // happen while this transaction holds the message (level 8): it is applied in its own transaction below, and
      // the fallback channel is planned there too (after the opt-out, so the opted-out channel is never picked).
      const optOut =
        e.code === 'RECIPIENT_OPTED_OUT' && current.customerId && (current.channel === 'SMS' || current.channel === 'WHATSAPP')
          ? { customerId: current.customerId, channel: current.channel as 'SMS' | 'WHATSAPP' }
          : null;
      const fallback = e.retryable || ambiguous || optOut ? null : await this.fallback(tx, shop, current, now);
      if (current.ticketId) await this.refreshTicketFlags(tx, current.ticketId);
      return { fallbacks: fallback ? [fallback] : [], optOut };
    });
    if (!out.optOut) return out.fallbacks;
    const { customerId, channel } = out.optOut;
    return db.tx(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ${customerId} FOR UPDATE`;
      await this.applyOptOutToCustomers(tx, shop.id, [customerId], { kind: 'keyword', keyword: 'STOP', channel }, now);
      const [failed] = await tx.$queryRaw<MessageRow[]>`SELECT * FROM "messages" WHERE "id" = ${m.id} FOR UPDATE`;
      if (!failed || failed.status !== 'FAILED') return [];
      const fallback = await this.fallback(tx, shop, failed, now);
      if (failed.ticketId) await this.refreshTicketFlags(tx, failed.ticketId);
      return fallback ? [fallback] : [];
    });
  }

  /**
   * Review M3: re-check a QUEUED message right before it is handed to the provider (it may have waited for a retry or
   * the queue): the customer may have replied STOP, changed or removed the address, or the channel may be off; quiet
   * hours may have started since a retry was planned. Returns true when the message is not sent now: SKIPPED (with
   * the SMS segments refunded) or rescheduled to the end of quiet hours (refunded; charged again when it is due).
   * HELP auto-replies (KEYWORD_REPLY) are answers to the customer and are not re-checked.
   */
  private async recheckAtSend(tx: ScopedTx, shop: ShopCtx, m: MessageRow, now: Date): Promise<boolean> {
    if (m.trigger === 'KEYWORD_REPLY' || !m.customerId) return false;
    if (isReceiptTrigger(m.trigger)) {
      // Receipts are transactional and go to the address typed or confirmed at the counter (E31): no opt-out, channel
      // or address re-check; only an erased customer stops them (the address was redacted).
      const c = await loadCustomerCtx(tx, m.customerId);
      if (c && !c.erased) return false;
      await tx.message.update({ where: { id: m.id }, data: { status: 'SKIPPED', skipReason: 'CUSTOMER_ERASED', scheduledFor: null, nextAttemptAt: null } });
      return true;
    }
    const finish = async (data: Prisma.MessageUpdateInput) => {
      await this.refundSms(tx, m);
      await tx.message.update({ where: { id: m.id }, data });
      if (m.ticketId) await this.refreshTicketFlags(tx, m.ticketId);
      this.deps.logger?.info({ messageId: m.id, status: data.status, skipReason: data.skipReason ?? null }, 'message re-checked at send time: not sent');
      return true;
    };
    const skip = (reason: MessageSkipReason) =>
      finish({ status: 'SKIPPED', skipReason: reason, scheduledFor: null, nextAttemptAt: null });
    // Sprint 6 (B6.5): queued customer messages of a read-only shop are not sent (credits and allowance given back).
    if (shop.accessMode === 'READ_ONLY') return skip('SHOP_READ_ONLY');
    const customer = await loadCustomerCtx(tx, m.customerId);
    if (!customer || customer.erased) return skip('CUSTOMER_ERASED');
    const pick = await this.pick(tx, shop, customer, {
      purpose: m.trigger === 'STATUS' ? 'automatic' : 'manual',
      content: m.customBody ? 'custom' : 'template',
      key: m.templateKey ?? 'general_update',
      now,
    });
    const usable = pick.usable.find((u) => u.channel === m.channel);
    const excluded = pick.excluded.find((e) => e.channel === m.channel)?.reason;
    // Already charged / already rendered: the quota and the WhatsApp window/template were settled when it was queued.
    const settled = excluded === 'QUOTA_USED_UP' || excluded === 'OUTSIDE_WHATSAPP_WINDOW' || excluded === 'TEMPLATE_NOT_APPROVED';
    if (!usable && excluded && !settled) {
      if (excluded === 'OPTED_OUT') return skip('OPTED_OUT');
      if (excluded === 'CUSTOMER_ERASED') return skip('CUSTOMER_ERASED');
      if (excluded === 'CHANNEL_OFF' || excluded === 'CHANNEL_PENDING' || excluded === 'SMS_NOT_OFFERED') return skip('CHANNEL_OFF');
      return skip('CONTACT_CHANGED');
    }
    if (usable && usable.to !== m.to) return skip('CONTACT_CHANGED');
    if (m.channel !== 'EMAIL' && m.delivery === 'AUTOMATIC' && !m.quietHoursOverride && isQuietHours(now, shop.timezone, quietOf(shop))) {
      return finish({ status: 'SCHEDULED', scheduledFor: nextQuietEnd(now, shop.timezone, quietOf(shop)), nextAttemptAt: null });
    }
    return false;
  }

  /** §6.3.3: after a PERMANENT failure of an automatic/quote message, the next usable channel is tried once. */
  private async fallback(tx: ScopedTx, shop: ShopCtx, failed: MessageRow, now: Date): Promise<string | null> {
    if (failed.fallbackOfMessageId || (failed.trigger !== 'STATUS' && failed.trigger !== 'QUOTE') || !failed.customerId) return null;
    const customer = await loadCustomerCtx(tx, failed.customerId);
    if (!customer || customer.erased) return null;
    const pick = await this.pick(tx, shop, customer, { purpose: 'automatic', content: 'template', key: failed.templateKey ?? 'general_update', now });
    const next = pick.usable.find((u) => u.channel !== failed.channel);
    if (!next) return null;
    const id = await this.insertMessage(tx, shop, {
      ticketId: failed.ticketId,
      customerId: failed.customerId,
      direction: 'OUTBOUND',
      trigger: failed.trigger as MessageTrigger,
      templateKey: failed.templateKey,
      statusId: failed.statusId,
      quoteRevisionId: failed.quoteRevisionId,
      channel: next.channel,
      delivery: next.delivery,
      to: next.to,
      status: 'PLANNED',
      scheduledFor: now,
      fallbackOfMessageId: failed.id,
      sendAt: 'now',
    });
    const r = await this.advanceFallback(tx, id, now);
    return r === 'send' ? id : null;
  }

  private async advanceFallback(tx: ScopedTx, id: string, now: Date): Promise<'send' | 'done'> {
    // The grace delay already passed for the original: set scheduledFor so `plannedAt` is in the past.
    await tx.message.update({ where: { id }, data: { scheduledFor: new Date(now.getTime()) } });
    const [m] = await tx.$queryRaw<MessageRow[]>`SELECT * FROM "messages" WHERE "id" = ${id}`;
    if (!m) return 'done';
    return this.advanceInTx(tx, id, now);
  }

  private async callProvider(shop: ShopCtx, m: MessageRow): Promise<{ providerMessageId: string; provider: string; status: string; segments?: number }> {
    if (!m.to || !m.body) throw new MessagingSendError('Message has no recipient or body', 'BAD_REQUEST');
    if (m.channel === 'EMAIL' && isReceiptTrigger(m.trigger)) {
      // Sprint 5 receipts (PR3.3): the HTML rendered at queue time, no unsubscribe footer or List-Unsubscribe header
      // (transactional, PR3.5).
      try {
        const r = await this.deps.providers.email.send(
          {
            to: m.to,
            subject: m.subject ?? shop.name,
            text: m.body,
            html: m.html ?? emailHtml(m.body, null),
            replyTo: shop.settings.replyToEmail ?? undefined,
            fromName: `${shop.name} via RepairOS`,
            idempotencyKey: m.id,
          },
          { shopId: shop.id },
        );
        return { providerMessageId: r.id, provider: this.deps.providers.email.name === 'resend' ? 'RESEND' : 'EMAIL_OUTBOX', status: 'sent' };
      } catch (err) {
        throw emailSendError(err);
      }
    }
    if (m.channel === 'EMAIL') {
      const footerToken = m.customerId ? await this.db(shop.id).tx((tx) => ensureOptOutLink(tx, this.config.keyring, shop.id, m.customerId as string)) : null;
      const html = emailHtml(m.body, footerToken ? `${this.config.appUrl}/u/${footerToken}` : null);
      const headers: Record<string, string> = footerToken
        ? { 'List-Unsubscribe': `<${this.config.publicApiUrl}/api/public/unsubscribe/${footerToken}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
        : {};
      try {
        const r = await this.deps.providers.email.send({
          to: m.to,
          subject: m.subject ?? shop.name,
          text: footerToken ? `${m.body}\n\nStop repair updates by email: ${this.config.appUrl}/u/${footerToken}` : m.body,
          html,
          replyTo: shop.settings.replyToEmail ?? undefined,
          fromName: `${shop.name} via RepairOS`,
          headers,
          // Review M2: Resend drops a second request with the same key (24 h).
          idempotencyKey: m.id,
        }, { shopId: shop.id });
        return { providerMessageId: r.id, provider: this.deps.providers.email.name === 'resend' ? 'RESEND' : 'EMAIL_OUTBOX', status: 'sent' };
      } catch (err) {
        throw emailSendError(err);
      }
    }
    const provider: MessagingProvider | null = m.channel === 'SMS' ? this.deps.providers.sms(shop.smsAccount) : this.deps.providers.whatsapp(shop.whatsappAccount);
    if (!provider) throw new MessagingSendError('Messaging is not set up for this shop', 'AUTH');
    let template: WhatsAppTemplateRef | undefined;
    if (m.channel === 'WHATSAPP' && m.useApprovedTemplate) {
      template = await this.db(shop.id).tx(async (tx) => {
        const r = await this.render(tx, shop, m.ticketId ? await loadTicketCtx(tx, shop, m.ticketId) : null, m.customerId ? await loadCustomerCtx(tx, m.customerId) : null, m, {
          channel: 'WHATSAPP',
          to: m.to as string,
          delivery: 'AUTOMATIC',
          useApprovedTemplate: true,
          overQuota: false,
          isPreferred: false,
        }, new Date(), { createLinks: true });
        return r.template ?? undefined;
      });
    }
    const r = await provider.send({ channel: m.channel === 'SMS' ? 'sms' : 'whatsapp', to: m.to, body: template ? undefined : m.body, template, reference: m.id });
    return { providerMessageId: r.providerMessageId, provider: r.provider, status: r.status, segments: r.segments };
  }

  // ======================================================================================== rendering

  async render(
    tx: ScopedTx,
    shop: ShopCtx,
    ticket: TicketCtx | null,
    customer: CustomerCtx | null,
    m: Pick<MessageRow, 'id' | 'templateKey' | 'customBody' | 'channel' | 'customerId' | 'statusId' | 'quoteRevisionId' | 'quoteRevisionNumber' | 'quoteTotalMinor'>,
    chosen: UsableChannel,
    now: Date,
    opts: { createLinks: boolean },
  ): Promise<Rendered> {
    const via = chosen.channel === 'SMS' ? 's' : chosen.channel === 'WHATSAPP' ? 'w' : 'e';
    let token = 'xxxxxxxxxxxxxxxxxxxxxx';
    if (ticket && opts.createLinks) token = (await ensureStatusLink(tx, this.config.keyring, shop.id, ticket.id)).token;
    const statusUrl = ticket ? publicStatusUrl(this.config.appUrl, token, { via }) : null;
    const approvalUrl = ticket ? publicStatusUrl(this.config.appUrl, token, { via, quote: true, revisionNumber: m.quoteRevisionNumber ?? undefined }) : null;
    const statusName = m.statusId ? ((await tx.ticketStatus.findFirst({ where: { id: m.statusId }, select: { name: true } }))?.name ?? undefined) : undefined;
    const raw: TemplateValues = ticketValues(shop, ticket, customer, {
      statusName,
      quoteTotalMinor: m.quoteTotalMinor,
      statusUrl,
      approvalUrl,
      now,
    });
    // SMS: substituted values use GSM-7 look-alikes ("9:00–18:00" → "9:00-18:00"), so our own formatting never forces
    // UCS-2 (twice the segments). The shop's template text is left as written (the editor highlights it).
    const values: TemplateValues =
      chosen.channel === 'SMS' ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'string' ? toGsmFriendly(v) : v])) : raw;
    const key = m.templateKey ?? 'general_update';
    const tpl = m.customBody ? null : await loadTemplate(tx, shop, key, chosen.channel);
    let body = m.customBody ?? renderText(tpl!.body, values);
    const subject = chosen.channel === 'EMAIL' ? renderText(tpl?.subject ?? '{{shop.name}}: update on your {{device.name}} ({{ticket.number}})', values) : null;
    let stopNoticeAppended = false;
    if (chosen.channel === 'SMS' && shop.country === 'US' && customer && (await this.isFirstSms(tx, customer.id, m.id))) {
      body += US_FIRST_SMS_STOP_NOTICE;
      stopNoticeAppended = true;
    }
    let template: WhatsAppTemplateRef | null = null;
    if (chosen.channel === 'WHATSAPP' && chosen.useApprovedTemplate) {
      const name = tpl?.whatsappTemplateName ?? 'repair_general_update';
      const lib = await tx.$queryRaw<{ name: string; language: string; bodyText: string; params: string[]; buttonUrlParam: string | null }[]>`
        SELECT "name", "language", "bodyText", "params", "buttonUrlParam" FROM "whatsapp_template_library" WHERE "name" = ${name}`;
      const t = lib[0];
      if (t) {
        const params = t.params.map((v) => renderText(`{{${v}}}`, values) || '-');
        const state = await whatsappTemplateState(tx, t.name);
        template = {
          name: t.name,
          language: t.language,
          bodyParams: params,
          urlButtonParams: t.buttonUrlParam ? [{ index: 0, text: token }] : undefined,
          twilioContentSid: state.contentSid ?? undefined,
        };
        body = t.bodyText.replace(/\{\{(\d+)\}\}/g, (_x, n: string) => params[Number(n) - 1] ?? '');
      }
    }
    const count = chosen.channel === 'SMS' ? smsCount(body) : null;
    return {
      body,
      subject,
      segments: count?.segments ?? null,
      encoding: count?.encoding ?? null,
      stopNoticeAppended,
      template,
      html: null,
      unsubscribeToken: null,
    };
  }

  private async isFirstSms(tx: ScopedTx, customerId: string, excludeId: string): Promise<boolean> {
    const prior = await tx.message.findFirst({
      where: { customerId, channel: 'SMS', direction: 'OUTBOUND', status: { in: ['QUEUED', 'SENT', 'DELIVERED', 'UNDELIVERED'] }, id: { not: excludeId } },
      select: { id: true },
    });
    return prior === null;
  }

  // ======================================================================================== channel selection

  async pick(
    tx: ScopedTx,
    shop: ShopCtx,
    customer: CustomerCtx,
    o: { purpose: 'automatic' | 'manual'; content: 'template' | 'custom'; key: string; now: Date },
  ): Promise<ChannelPick> {
    const quota = await loadQuota(tx, shop, o.now);
    const tpl = await loadTemplate(tx, shop, o.key, 'WHATSAPP');
    const ctx = await channelContext(tx, shop, customer, quota, { purpose: o.purpose, content: o.content, whatsappTemplateName: tpl.whatsappTemplateName, now: o.now });
    return pickChannels(customer, channelShop(shop), ctx);
  }

  // ======================================================================================== message rows

  async insertMessage(
    tx: ScopedTx,
    shop: Pick<ShopCtx, 'id'>,
    data: {
      ticketId: string | null;
      customerId: string | null;
      direction: string;
      trigger: MessageTrigger | null;
      templateKey?: string | null;
      customBody?: string | null;
      statusId?: string | null;
      sourceEventId?: string | null;
      quoteRevisionId?: string | null;
      quoteRevisionNumber?: number | null;
      quoteTotalMinor?: number | null;
      channel: MessageChannel;
      delivery?: 'AUTOMATIC' | 'MANUAL';
      to?: string | null;
      status: MessageStatus;
      skipReason?: MessageSkipReason | null;
      blockedReasons?: ChannelPick['excluded'];
      scheduledFor?: Date | null;
      sendAt?: string | null;
      fallbackOfMessageId?: string | null;
      sentByUserId?: string | null;
      quietHoursOverride?: boolean;
      createdAt?: Date;
      actorUserId?: string | null;
    },
  ): Promise<string> {
    const created = await tx.message.create({
      data: {
        shopId: shop.id,
        ticketId: data.ticketId,
        customerId: data.customerId,
        direction: data.direction,
        trigger: data.trigger,
        templateKey: data.templateKey ?? null,
        customBody: data.customBody ?? null,
        statusId: data.statusId ?? null,
        sourceEventId: data.sourceEventId ?? null,
        quoteRevisionId: data.quoteRevisionId ?? null,
        quoteRevisionNumber: data.quoteRevisionNumber ?? null,
        quoteTotalMinor: data.quoteTotalMinor ?? null,
        channel: data.channel,
        delivery: data.delivery ?? 'AUTOMATIC',
        to: data.to ?? null,
        status: data.status,
        skipReason: data.skipReason ?? null,
        blockedReasons: (data.blockedReasons ?? []) as unknown as Prisma.InputJsonValue,
        scheduledFor: data.scheduledFor ?? null,
        sendAt: data.sendAt ?? null,
        fallbackOfMessageId: data.fallbackOfMessageId ?? null,
        sentByUserId: data.sentByUserId ?? null,
        quietHoursOverride: data.quietHoursOverride ?? false,
        ...(data.createdAt ? { createdAt: data.createdAt } : {}),
      },
    });
    if (data.ticketId) {
      await tx.ticketEvent.create({
        data: {
          shopId: shop.id,
          ticketId: data.ticketId,
          actorUserId: data.actorUserId ?? data.sentByUserId ?? null,
          type: data.direction === 'INBOUND' ? 'message_received' : 'message_sent',
          data: { messageId: created.id },
        },
      });
    }
    return created.id;
  }

  /** "Message failed" badge: the ticket's latest outbound message (not skipped) failed / was blocked. */
  async refreshTicketFlags(tx: ScopedTx, ticketId: string): Promise<void> {
    const last = await tx.message.findFirst({
      where: { ticketId, direction: 'OUTBOUND', status: { notIn: ['SKIPPED', 'PLANNED', 'SCHEDULED'] } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { status: true },
    });
    const failed = !!last && FAILED_MESSAGE_STATUSES.includes(last.status as MessageStatus);
    await upsertTicketState(tx, ticketId, { lastMessageFailed: failed });
  }

  private async refreshFlagsForMessage(tx: ScopedTx, messageId: string): Promise<void> {
    const m = await tx.message.findFirst({ where: { id: messageId }, select: { ticketId: true } });
    if (m?.ticketId) await this.refreshTicketFlags(tx, m.ticketId);
  }

  // ======================================================================================== webhooks

  /**
   * Twilio status callback for a shop (already signature-checked and recorded once). Out-of-order callbacks never
   * move a message backwards; a callback for an unknown provider id is kept and applied when the id is stored.
   */
  /**
   * Twilio status callback. Review M4: recorded and applied in one transaction (`event`). Review L2: returns the
   * fallback messages it created (to send next) instead of keeping them in module state.
   */
  async applyProviderStatus(
    shopId: string,
    ev: StatusUpdateEvent,
    event: WebhookEventRef,
    now = new Date(),
  ): Promise<{ result: 'applied' | 'pending' | 'ignored' | 'duplicate'; fallbacks: string[] }> {
    return this.db(shopId).tx(async (tx) => {
      if (!(await recordWebhookEvent(tx, shopId, event))) return { result: 'duplicate' as const, fallbacks: [] };
      const m = await tx.message.findFirst({ where: { providerMessageId: ev.providerMessageId, direction: 'OUTBOUND' }, select: { id: true } });
      const stored: StoredStatus = { status: ev.status, errorCode: ev.errorCode ?? null, at: (ev.occurredAt ?? now).toISOString() };
      // Not ours yet (callback before our commit): the recorded event keeps its payload; sendMessage applies it.
      if (!m) return { result: 'pending' as const, fallbacks: [] };
      const r = await this.applyStatusInTx(tx, m.id, stored, now);
      await tx.$executeRaw`SELECT app_mark_webhook_event_processed('TWILIO', ${event.eventId})`;
      return { result: r.changed ? ('applied' as const) : ('ignored' as const), fallbacks: r.fallback ? [r.fallback] : [] };
    });
  }

  private async applyStatusInTx(tx: ScopedTx, messageId: string, s: StoredStatus, now: Date): Promise<{ changed: boolean; fallback: string | null }> {
    const none = { changed: false, fallback: null };
    const [m] = await tx.$queryRaw<MessageRow[]>`SELECT * FROM "messages" WHERE "id" = ${messageId} FOR UPDATE`;
    if (!m) return none;
    const map: Record<string, MessageStatus | null> = {
      queued: 'QUEUED',
      accepted: 'QUEUED',
      sending: 'QUEUED',
      sent: 'SENT',
      delivered: 'DELIVERED',
      read: 'READ',
      undelivered: 'UNDELIVERED',
      failed: 'FAILED',
      canceled: 'FAILED',
      received: null,
    };
    const next = map[s.status] ?? null;
    if (!next) return none;
    const cur = m.status as MessageStatus;
    // Delivered/read are final (only WhatsApp delivered → read moves on); otherwise only forward moves apply.
    if (cur === 'DELIVERED' || cur === 'READ') {
      if (!(cur === 'DELIVERED' && next === 'READ')) return none;
    } else if ((STATUS_RANK[next] ?? 0) <= (STATUS_RANK[cur] ?? 0)) return none;
    if (!(cur in STATUS_RANK)) return none; // SKIPPED/BLOCKED/TO_SEND… never change through callbacks
    const at = new Date(s.at);
    const failedNow = next === 'FAILED' || next === 'UNDELIVERED';
    await tx.message.update({
      where: { id: m.id },
      data: {
        status: next,
        ...(next === 'DELIVERED' || next === 'READ' ? { deliveredAt: m.deliveredAt ?? at } : {}),
        ...(next === 'SENT' && !m.sentAt ? { sentAt: at } : {}),
        ...(failedNow ? { failedAt: at, errorCode: s.errorCode, errorMessage: twilioErrorWords(s.errorCode) } : {}),
      },
    });
    // §6.3.3: WhatsApp "not on WhatsApp / unreachable" (permanent) falls back once; SMS "undelivered" never does.
    let fallback: string | null = null;
    if (failedNow && m.channel === 'WHATSAPP' && s.errorCode && ['63003', '63024', '63032'].includes(s.errorCode)) {
      const shop = await loadShopCtx(tx, this.config);
      fallback = await this.fallback(tx, shop, { ...m, status: next }, now);
    }
    if (m.ticketId) await this.refreshTicketFlags(tx, m.ticketId);
    return { changed: true, fallback };
  }

  /**
   * Inbound SMS/WhatsApp (OP1, OP2): keyword effects on every customer of the shop with that number (shared numbers:
   * all), HELP auto-reply (SMS, not counted), then the message is attached to the matched customer's most recent
   * non-closed ticket (else most recent ticket) with "New reply"; unknown senders go to Unmatched messages.
   * Returns a HELP reply message id to send.
   */
  async handleInbound(
    shopId: string,
    ev: InboundMessageEvent,
    channel: 'SMS' | 'WHATSAPP',
    keyword: 'opt_out' | 'opt_in' | 'help' | null,
    now = new Date(),
    event?: WebhookEventRef,
  ): Promise<{ messageId: string; replyId: string | null; matched: boolean } | null> {
    return this.db(shopId).tx(async (tx) => {
      // Review M4: recorded in this transaction (null = duplicate); marked processed below, before the commit.
      if (event && !(await recordWebhookEvent(tx, shopId, event))) return null;
      const phones = await tx.customerPhone.findMany({ where: { e164: ev.from }, select: { customerId: true } });
      const ids = [...new Set(phones.map((p) => p.customerId))].sort();
      // Level 3 before anything else.
      if (ids.length) await tx.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id() ORDER BY "id" COLLATE "C" FOR UPDATE`;
      const customers = ids.length ? await tx.customer.findMany({ where: { id: { in: ids }, erasedAt: null }, select: { id: true } }) : [];
      const live = customers.map((c) => c.id);
      const shop = await loadShopCtx(tx, this.config);
      let replyId: string | null = null;
      if (keyword && live.length) {
        const kw = keyword === 'opt_out' ? 'STOP' : keyword === 'opt_in' ? 'START' : 'HELP';
        const effect = optOutEffects({ kind: 'keyword', keyword: kw, channel });
        if (kw !== 'HELP') await this.applyOptOutToCustomers(tx, shop.id, live, { kind: 'keyword', keyword: kw, channel }, now);
        if (effect.autoReply) {
          const text = HELP_REPLY_TEMPLATE.replace('{shop}', shop.name).replace('{phone}', shop.phone ? formatPhone(shop.phone, shop.country) : 'the shop');
          replyId = await this.insertMessage(tx, shop, {
            ticketId: null,
            customerId: live[0] ?? null,
            direction: 'OUTBOUND',
            trigger: 'KEYWORD_REPLY',
            customBody: text,
            channel: 'SMS',
            to: ev.from,
            status: 'QUEUED',
          });
          await tx.message.update({ where: { id: replyId }, data: { body: text, segments: smsCount(text).segments, encoding: smsCount(text).encoding, nextAttemptAt: now } });
        }
      }
      // Match to a ticket (OP2.1–2): most recently updated non-closed ticket among the matched customers, else the most recent.
      const open = live.length
        ? await tx.ticket.findFirst({ where: { customerId: { in: live }, statusCategory: { not: 'CLOSED' } }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], select: { id: true, customerId: true } })
        : null;
      const ticket = open ?? (live.length ? await tx.ticket.findFirst({ where: { customerId: { in: live } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, customerId: true } }) : null);
      const id = await this.insertMessage(tx, shop, {
        ticketId: ticket?.id ?? null,
        customerId: ticket?.customerId ?? live[0] ?? null,
        direction: 'INBOUND',
        trigger: null,
        channel,
        status: 'RECEIVED',
        createdAt: ev.receivedAt ?? now,
      });
      await tx.message.update({
        where: { id },
        data: {
          from: ev.from,
          to: ev.to ?? null,
          body: ev.body,
          provider: providerKind(channel),
          providerMessageId: ev.providerMessageId,
          hasMedia: ev.mediaCount > 0,
          sharedNumberCount: Math.max(0, live.length - 1),
        },
      });
      if (ticket) await upsertTicketState(tx, ticket.id, { hasUnreadReply: true });
      if (event) await tx.$executeRaw`SELECT app_mark_webhook_event_processed(${event.provider}, ${event.eventId})`;
      return { messageId: id, replyId, matched: !!ticket };
    });
  }

  /** Applies `optOutEffects` to customers (caller holds their row locks): flags, consent events, marketing columns. */
  async applyOptOutToCustomers(tx: ScopedTx, shopId: string, customerIds: string[], e: OptOutEvent, now: Date): Promise<void> {
    const effect = optOutEffects(e);
    if (!customerIds.length) return;
    const marketingColumn: Record<string, string> = { SMS: 'marketingSmsAt', EMAIL: 'marketingEmailAt', WHATSAPP: 'marketingWhatsappAt' };
    const data: Record<string, unknown> = { ...effect.set };
    for (const ce of effect.consentEvents) if (ce.purpose === 'MARKETING' && ce.state === 'WITHDRAWN') data[marketingColumn[ce.channel] as string] = null;
    await tx.customer.updateMany({ where: { id: { in: customerIds } }, data });
    // Review M3: QUEUED messages of the opted-out channel(s) not yet handed to the provider (waiting for a retry or
    // the queue) are skipped now, SMS segments refunded. (PLANNED/SCHEDULED ones are re-checked when due.)
    const stopped = (['SMS', 'WHATSAPP', 'EMAIL'] as const).filter(
      (ch) => (effect.set as Record<string, unknown>)[ch === 'SMS' ? 'serviceOptOutSms' : ch === 'WHATSAPP' ? 'serviceOptOutWhatsapp' : 'serviceOptOutEmail'] === true,
    );
    if (stopped.length) {
      const pending = await tx.$queryRaw<MessageRow[]>`
        SELECT * FROM "messages"
        WHERE "customerId" = ANY(${customerIds}::text[]) AND "channel" = ANY(${stopped}::text[]) AND "status" = 'QUEUED'
          AND "sendStartedAt" IS NULL AND "direction" = 'OUTBOUND' AND ("trigger" IS NULL OR "trigger" <> 'KEYWORD_REPLY')
        ORDER BY "id" COLLATE "C" FOR UPDATE`;
      for (const p of pending) {
        await this.refundSms(tx, p);
        await tx.message.update({ where: { id: p.id }, data: { status: 'SKIPPED', skipReason: 'OPTED_OUT', scheduledFor: null, nextAttemptAt: null } });
      }
      for (const ticketId of new Set(pending.map((p) => p.ticketId).filter((x): x is string => !!x))) await this.refreshTicketFlags(tx, ticketId);
    }
    if (effect.consentEvents.length) {
      await tx.customerConsentEvent.createMany({
        data: customerIds.flatMap((customerId) =>
          effect.consentEvents.map((ce) => ({ shopId, customerId, channel: ce.channel, purpose: ce.purpose, state: ce.state, source: ce.source, recordedByUserId: null, createdAt: now })),
        ),
      });
    }
  }

  /** Resend event for an email message (Svix-verified by the caller). Bounce → email unusable; complaint → opt-out. */
  async applyEmailEvent(
    shopId: string,
    messageId: string,
    kind: 'sent' | 'delivered' | 'bounced' | 'complained',
    detail: string | null,
    event: WebhookEventRef,
    now = new Date(),
  ): Promise<boolean> {
    return this.db(shopId).tx(async (tx) => {
      // Review M4: recorded and applied in one transaction.
      if (!(await recordWebhookEvent(tx, shopId, event))) return false;
      const eventId = event.eventId;
      const m = await tx.message.findFirst({ where: { id: messageId }, select: { id: true, customerId: true, ticketId: true, trigger: true, to: true } });
      if (!m) return true;
      // A receipt sent to an address typed at the counter says nothing about the customer's stored email (E31).
      const aboutStoredEmail =
        !isReceiptTrigger(m.trigger) ||
        (m.customerId !== null && (await tx.customer.findFirst({ where: { id: m.customerId }, select: { email: true } }))?.email?.toLowerCase() === m.to?.toLowerCase());
      if ((kind === 'bounced' || kind === 'complained') && m.customerId && aboutStoredEmail) {
        await tx.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ${m.customerId} AND "shopId" = app_current_shop_id() FOR UPDATE`;
        if (kind === 'bounced') await tx.customer.updateMany({ where: { id: m.customerId, erasedAt: null }, data: { emailBouncedAt: now } });
        else await this.applyOptOutToCustomers(tx, shopId, [m.customerId], { kind: 'email_complaint' }, now);
      }
      if (kind === 'delivered' || kind === 'sent') {
        await this.applyStatusInTx(tx, m.id, { status: kind, errorCode: null, at: now.toISOString() }, now);
      } else if (kind === 'bounced') {
        await this.applyStatusInTx(tx, m.id, { status: 'undelivered', errorCode: 'BOUNCED', at: now.toISOString() }, now);
        await tx.message.update({ where: { id: m.id }, data: { errorMessage: detail ?? 'Email bounced' } });
      }
      await tx.$executeRaw`SELECT app_mark_webhook_event_processed('RESEND', ${eventId})`;
      return true;
    });
  }

  /** Shop ensure helper for new shops (ShopsService.create) and the seed. */
  async ensureDefaults(tx: ScopedTx, shopId: string, country: ShopCtx['country']): Promise<void> {
    await ensureMessagingDefaults(tx, shopId, country);
  }
}

// ---------- helpers ----------

/** Sprint 5 receipt emails (INVOICE / CREDIT_NOTE / DEPOSIT_RECEIPT / PAYMENT_RECEIPT). */
export function isReceiptTrigger(trigger: string | null): boolean {
  return trigger !== null && (RECEIPT_MESSAGE_TRIGGERS as readonly string[]).includes(trigger);
}

interface StoredStatus {
  status: string;
  errorCode: string | null;
  at: string;
}


function numberOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function providerKind(channel: string): 'TWILIO' | 'RESEND' {
  return channel === 'EMAIL' ? 'RESEND' : 'TWILIO';
}

/** The owners' SMS usage email (80 % / 100 % of the month's allowance). */
export function smsUsageEmail(shopName: string, threshold: 80 | 100, allowance: number, month: string, appUrl: string) {
  const link = `${appUrl}/settings/notifications`;
  const subject = threshold === 100 ? `${shopName}: this month's SMS allowance is used up` : `${shopName}: 80% of this month's SMS allowance used`;
  const lead =
    threshold === 100
      ? `${shopName} has used all ${allowance} SMS segments included for ${month}. Automatic SMS updates now go by WhatsApp or email where possible; staff can still send SMS by hand from the extra SMS.`
      : `${shopName} has used 80% of the ${allowance} SMS segments included for ${month}. At 100%, automatic SMS updates switch to WhatsApp or email where possible.`;
  const text = `${lead}\n\nSee usage: ${link}`;
  const html = `<p>${escapeHtml(lead)}</p><p><a href="${escapeHtml(link)}">See SMS usage</a></p>`;
  return { subject, text, html };
}

/** Email provider error → MessagingSendError with the review M2 retry rules (only pre-send, 429 and 503 retry). */
export function emailSendError(err: unknown): MessagingSendError {
  const message = err instanceof Error ? err.message : String(err);
  const { status, failure } = err as { status?: number; failure?: 'pre_send' | 'interrupted' };
  if (status === undefined) return new MessagingSendError(message, failure === 'pre_send' ? 'PROVIDER_UNAVAILABLE' : 'INTERRUPTED');
  if (status === 429) return new MessagingSendError(message, 'RATE_LIMITED', { httpStatus: status });
  if (status >= 500) return new MessagingSendError(message, 'PROVIDER_UNAVAILABLE', { httpStatus: status });
  if (status === 401 || status === 403) return new MessagingSendError(message, 'AUTH', { httpStatus: status });
  // 2xx without an id: the provider accepted something. Other 4xx: refused, not sent.
  return new MessagingSendError(message, status < 300 ? 'INTERRUPTED' : 'BAD_REQUEST', { httpStatus: status });
}

export async function upsertTicketState(tx: ScopedTx, ticketId: string, data: { muted?: boolean; hasUnreadReply?: boolean; lastMessageFailed?: boolean }): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "ticket_notification_states" ("ticketId", "shopId", "muted", "hasUnreadReply", "lastMessageFailed", "updatedAt")
    VALUES (${ticketId}, app_current_shop_id(), ${data.muted ?? false}, ${data.hasUnreadReply ?? false}, ${data.lastMessageFailed ?? false}, now() AT TIME ZONE 'UTC')
    ON CONFLICT ("ticketId") DO UPDATE SET
      "muted" = CASE WHEN ${data.muted === undefined} THEN "ticket_notification_states"."muted" ELSE EXCLUDED."muted" END,
      "hasUnreadReply" = CASE WHEN ${data.hasUnreadReply === undefined} THEN "ticket_notification_states"."hasUnreadReply" ELSE EXCLUDED."hasUnreadReply" END,
      "lastMessageFailed" = CASE WHEN ${data.lastMessageFailed === undefined} THEN "ticket_notification_states"."lastMessageFailed" ELSE EXCLUDED."lastMessageFailed" END,
      "updatedAt" = now() AT TIME ZONE 'UTC'`;
}

function twilioErrorWords(code: string | null): string {
  switch (code) {
    case '30003':
      return 'Phone unreachable or switched off';
    case '30005':
      return 'Unknown number';
    case '30006':
      return "Number can't receive SMS";
    case '30007':
      return 'Blocked by the carrier';
    case '63003':
      return 'Not on WhatsApp';
    case 'BOUNCED':
      return 'Email bounced';
    default:
      return 'Not delivered';
  }
}

/** Plain-text body → minimal HTML email with the RFC 8058 footer link. */
export function emailHtml(text: string, unsubscribeUrl: string | null): string {
  const body = escapeHtml(text).replace(/\n/g, '<br>');
  const footer = unsubscribeUrl
    ? `<p style="color:#6b7280;font-size:12px;margin-top:24px;"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#6b7280;">Stop repair updates by email</a></p>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"></head><body style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;margin:16px;">${body}${footer}</body></html>`;
}

export { blockedReasonText };
