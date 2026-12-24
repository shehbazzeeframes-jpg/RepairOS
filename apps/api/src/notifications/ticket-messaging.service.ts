import { Inject, Injectable } from '@nestjs/common';
import {
  CHANNEL_EXCLUSION_LABELS,
  chargeSmsWithCredits,
  CLICK_TO_CHAT_EXPIRY_HOURS,
  type ComposeContext,
  type ComposeQuery,
  formatTicketNumber,
  maskAddress,
  formatPhone,
  type LinkMessageInput,
  MANUAL_SEND_RATE_LIMIT,
  type MessageChannel,
  type MessageLogQuery,
  type MessageLogResponse,
  type PublicLinkResponse,
  publicStatusUrl,
  type ResetPublicLinkResponse,
  type RetryMessageInput,
  SMS_MAX_SEGMENTS,
  smsAppUrl,
  statusTemplateKey,
  type TicketMessage,
  type TicketMessageListResponse,
  type ToSendResponse,
  type UsableChannel,
} from '@repairos/contracts';
import { afterCommit, type ScopedTx } from '@repairos/db';
import {
  ensureStatusLink,
  exclusionError,
  FIXED_TEMPLATE_NAMES,
  linkExpiresAt,
  loadCustomerCtx,
  loadQuota,
  loadShopCtx,
  loadTicketCtx,
  quietState,
  type ShopCtx,
  smsCount,
  type TicketCtx,
  upsertTicketState,
} from '@repairos/notifications';
import type { Response } from 'express';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { decodeKeyset, encodeKeyset } from '../common/cursor';
import { ApiException, apiError, notFound } from '../common/errors';
import { RateLimitStore } from '../common/rate-limit-store';
import { localRange } from '../common/time';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { lockTickets } from '../repair/locks';
import { messageDto, messageDtos, rethrowApi } from './common';
import { NotifyService } from './notify.service';
import { hasAnyRows } from '../common/has-any';

/** Send update, ticket messages, manual tasks, the shop message log, unmatched inbound and public-link copy/reset. */
@Injectable()
export class TicketMessagingService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotifyService) private readonly notify: NotifyService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private get engine() {
    return this.notify.engine;
  }

  private async ticketOr404(tx: ScopedTx, shop: ShopCtx, ticketId: string): Promise<TicketCtx> {
    const t = await loadTicketCtx(tx, shop, ticketId);
    if (!t) throw notFound();
    return t;
  }

  // ---------- Ticket messages ----------

  /** Oldest → newest; opening the messages clears "New reply". */
  async list(actor: Actor, ticketId: string): Promise<TicketMessageListResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopCtx(tx, this.config.notify);
      await this.ticketOr404(tx, shop, ticketId);
      const rows = await tx.message.findMany({ where: { ticketId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      const state = await tx.ticketNotificationState.findFirst({ where: { ticketId }, select: { hasUnreadReply: true } });
      if (state?.hasUnreadReply) await upsertTicketState(tx, ticketId, { hasUnreadReply: false });
      return { items: await messageDtos(tx, actor, rows) };
    });
  }

  async compose(actor: Actor, ticketId: string, q: ComposeQuery, now = new Date(), purpose: 'manual' | 'automatic' = 'manual'): Promise<ComposeContext> {
    return rethrowApi(
      this.db(actor).tx(async (tx) => {
        const shop = await loadShopCtx(tx, this.config.notify);
        const ticket = await this.ticketOr404(tx, shop, ticketId);
        const customer = await loadCustomerCtx(tx, ticket.customerId);
        if (!customer || customer.erased) throw notFound();
        const templates = await this.templateChoices(tx, ticket);
        const key = q.templateKey ?? templates[0]?.key ?? 'general_update';
        const pick = await this.engine.pick(tx, shop, customer, { purpose, content: 'template', key, now });
        const chosen = (q.channel && pick.usable.find((u) => u.channel === q.channel)) || pick.usable[0] || null;
        const quiet = quietState(shop, now);
        const quota = await loadQuota(tx, shop, now);
        let preview: ComposeContext['preview'] = null;
        let smsUrl: string | null = null;
        if (chosen) {
          const r = await this.engine.render(
            tx,
            shop,
            ticket,
            customer,
            { id: '', templateKey: key, customBody: null, channel: chosen.channel, customerId: customer.id, statusId: key.startsWith('status:') ? key.slice(7) : null, quoteRevisionId: null, quoteRevisionNumber: null, quoteTotalMinor: null },
            chosen,
            now,
            { createLinks: false },
          );
          preview = {
            channel: chosen.channel,
            subject: r.subject,
            text: r.body,
            sms: chosen.channel === 'SMS' ? smsCount(r.body) : null,
            stopNoticeAppended: r.stopNoticeAppended,
            whatsappApprovedText: r.template ? r.body : null,
            ticketNumberLabel: ticket.numberLabel,
          };
        }
        // PK (no SMS provider, B21): manual "Open SMS app" fallback with the rendered SMS text.
        const mobile = customer.phones.find((p) => p.label === 'MOBILE');
        if (shop.country === 'PK' && mobile && !customer.serviceOptOutSms) {
          const smsRender = await this.engine.render(
            tx,
            shop,
            ticket,
            customer,
            { id: '', templateKey: key, customBody: null, channel: 'SMS', customerId: customer.id, statusId: null, quoteRevisionId: null, quoteRevisionNumber: null, quoteTotalMinor: null },
            { channel: 'SMS', to: mobile.e164, delivery: 'MANUAL', useApprovedTemplate: false, overQuota: false, isPreferred: false },
            now,
            { createLinks: false },
          );
          smsUrl = smsAppUrl(mobile.e164, smsRender.body);
        }
        return {
          templates,
          channels: pick.usable.map((u) => ({
            channel: u.channel,
            address: maskAddress(u.channel === 'EMAIL' ? u.to : formatPhone(u.to, shop.country)),
            isPreferred: u.isPreferred,
            delivery: u.delivery,
            useApprovedTemplate: u.useApprovedTemplate,
            overQuota: u.overQuota,
          })),
          excluded: pick.excluded.map((e) => ({ channel: e.channel, reasonCode: e.reason, reasonText: CHANNEL_EXCLUSION_LABELS[e.reason] })),
          defaultChannel: pick.usable[0]?.channel ?? null,
          preview,
          quietHours: { active: quiet.active, endsAt: quiet.endsAt?.toISOString() ?? null },
          smsQuota: { level: quota.level, remaining: quota.remaining, overflowRemaining: quota.overflowRemaining },
          smsAppUrl: smsUrl,
          prefersCall: pick.prefersCall,
          muted: ticket.muted,
        };
      }),
    );
  }

  private async templateChoices(tx: ScopedTx, ticket: TicketCtx): Promise<{ key: string; name: string }[]> {
    const status = await tx.ticketStatus.findFirst({ where: { id: ticket.statusId }, select: { id: true, name: true, notifyCustomer: true } });
    const ready = await tx.ticketStatus.findFirst({ where: { notifyCustomer: true, category: 'READY', name: { equals: 'Ready for pickup', mode: 'insensitive' } }, select: { id: true, name: true } });
    // templates[0] = the current status's template; a status without notifications has none, then General update.
    const out: { key: string; name: string }[] = [];
    if (status?.notifyCustomer) out.push({ key: statusTemplateKey(status.id), name: status.name });
    out.push({ key: 'general_update', name: FIXED_TEMPLATE_NAMES.general_update });
    out.push({ key: 'quote_ready', name: FIXED_TEMPLATE_NAMES.quote_ready });
    if (ready && ready.id !== status?.id) out.push({ key: statusTemplateKey(ready.id), name: ready.name });
    return out;
  }

  /** NT2 "Send update" (manual): opt-outs, quota (allowance → overflow → 409) and quiet hours (`sendAt`) apply. */
  async send(
    actor: Actor,
    ticketId: string,
    input: { templateKey?: string; customBody?: string; channel?: MessageChannel; sendAt: 'now' | 'quiet_end' },
    res: Response,
    now = new Date(),
  ): Promise<TicketMessage> {
    await this.limits.enforce(res, 'manual-send', actor.userId, MANUAL_SEND_RATE_LIMIT.max, MANUAL_SEND_RATE_LIMIT.windowSeconds);
    const result = await rethrowApi(
      this.db(actor).tx(async (tx) => {
        const shop = await loadShopCtx(tx, this.config.notify);
        await lockTickets(tx, [ticketId], 'share');
        const ticket = await this.ticketOr404(tx, shop, ticketId);
        const customer = await loadCustomerCtx(tx, ticket.customerId);
        if (!customer || customer.erased) throw notFound();
        const key = input.templateKey ?? 'general_update';
        if (input.templateKey) await this.assertTemplateKey(tx, input.templateKey);
        const content = input.customBody ? 'custom' : 'template';
        const pick = await this.engine.pick(tx, shop, customer, { purpose: 'manual', content, key, now });
        const chosen = this.choose(pick, input.channel);
        const id = await this.engine.insertMessage(tx, shop, {
          ticketId,
          customerId: customer.id,
          direction: 'OUTBOUND',
          trigger: 'MANUAL',
          templateKey: input.customBody ? null : key,
          customBody: input.customBody ?? null,
          statusId: key.startsWith('status:') ? key.slice(7) : null,
          channel: chosen.channel,
          delivery: chosen.delivery,
          to: chosen.to,
          status: 'PLANNED',
          scheduledFor: now,
          sendAt: input.sendAt,
          sentByUserId: actor.userId,
        });
        await this.checkLengthAndQuota(tx, shop, ticket, customer, id, chosen, now);
        const step = await this.engine.advanceInTx(tx, id, now);
        if (step === 'send') await afterCommit(() => this.notify.dispatch(actor.shopId, [id]));
        return id;
      }),
    );
    return this.db(actor).tx((tx) => messageDto(tx, actor, result));
  }

  private choose(pick: { usable: UsableChannel[]; excluded: { channel: MessageChannel; reason: Parameters<typeof exclusionError>[1] }[] }, channel?: MessageChannel): UsableChannel {
    if (channel) {
      const u = pick.usable.find((x) => x.channel === channel);
      if (u) return u;
      const ex = pick.excluded.find((x) => x.channel === channel);
      throw exclusionError(channel, ex?.reason ?? 'CHANNEL_OFF');
    }
    const first = pick.usable[0];
    if (first) return first;
    const ex = pick.excluded.find((x) => x.reason !== 'CHANNEL_OFF' && x.reason !== 'SMS_NOT_OFFERED') ?? pick.excluded[0];
    throw exclusionError(ex?.channel ?? 'SMS', ex?.reason ?? 'CHANNEL_OFF');
  }

  /** 400 MESSAGE_TOO_LONG (> 4 SMS parts) and 409 SMS_QUOTA_EXCEEDED before anything is queued. */
  private async checkLengthAndQuota(tx: ScopedTx, shop: ShopCtx, ticket: TicketCtx, customer: NonNullable<Awaited<ReturnType<typeof loadCustomerCtx>>>, id: string, chosen: UsableChannel, now: Date) {
    if (chosen.channel !== 'SMS') return;
    const m = await tx.message.findFirstOrThrow({ where: { id } });
    const r = await this.engine.render(tx, shop, ticket, customer, m, chosen, now, { createLinks: false });
    if ((r.segments ?? 0) > SMS_MAX_SEGMENTS) {
      throw new ApiException(400, 'MESSAGE_TOO_LONG', `This message is too long (${r.segments} SMS parts, max ${SMS_MAX_SEGMENTS}).`);
    }
    if (chosen.delivery === 'AUTOMATIC') {
      const q = await loadQuota(tx, shop, now);
      const charge = chargeSmsWithCredits(q, r.segments ?? 0, 'MANUAL');
      if (!charge.ok) throw apiError('SMS_QUOTA_EXCEEDED');
    }
  }

  private async assertTemplateKey(tx: ScopedTx, key: string): Promise<void> {
    if (key === 'quote_ready' || key === 'general_update') return;
    const ok = key.startsWith('status:') && (await tx.ticketStatus.findFirst({ where: { id: key.slice(7), notifyCustomer: true }, select: { id: true } }));
    if (!ok) throw notFound('Unknown template');
  }

  async mute(actor: Actor, ticketId: string, muted: boolean): Promise<{ muted: boolean }> {
    return this.db(actor).tx(async (tx) => {
      const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { id: true } });
      if (!t) throw notFound();
      await upsertTicketState(tx, ticketId, { muted });
      return { muted };
    });
  }

  // ---------- Message actions ----------

  async retry(actor: Actor, messageId: string, input: RetryMessageInput, res: Response, now = new Date()): Promise<TicketMessage> {
    const m = await this.db(actor).client.message.findFirst({ where: { id: messageId } });
    if (!m || m.direction !== 'OUTBOUND' || !m.ticketId) throw notFound();
    if (!['FAILED', 'UNDELIVERED', 'BLOCKED'].includes(m.status)) {
      throw new ApiException(409, 'MESSAGE_NOT_ACTIONABLE', "This message can't be retried now.");
    }
    if (m.body === '[erased]') throw notFound();
    const created = await this.send(
      actor,
      m.ticketId,
      { templateKey: m.customBody ? undefined : (m.templateKey ?? 'general_update'), customBody: m.customBody ?? undefined, channel: input.channel ?? (m.channel as MessageChannel), sendAt: 'quiet_end' },
      res,
      now,
    );
    if (input.channel && input.channel !== m.channel) {
      await this.db(actor).client.message.update({ where: { id: created.id }, data: { fallbackOfMessageId: m.id } });
      return { ...created, fallbackOfMessageId: m.id };
    }
    return created;
  }

  async markSent(actor: Actor, messageId: string, now = new Date()): Promise<TicketMessage> {
    return this.db(actor).tx(async (tx) => {
      const n = await tx.message.updateMany({ where: { id: messageId, status: 'TO_SEND' }, data: { status: 'SENT_MANUALLY', sentAt: now, sentByUserId: actor.userId } });
      if (n.count !== 1) {
        if (!(await tx.message.findFirst({ where: { id: messageId }, select: { id: true } }))) throw notFound();
        throw new ApiException(409, 'MESSAGE_NOT_ACTIONABLE', "This message can't be marked as sent now.");
      }
      const m = await tx.message.findFirstOrThrow({ where: { id: messageId }, select: { ticketId: true } });
      if (m.ticketId) await this.engine.refreshTicketFlags(tx, m.ticketId);
      return messageDto(tx, actor, messageId);
    });
  }

  /** TO_SEND task → SKIPPED (dismissed); an unmatched inbound message (notifications.manage) is hidden from the list. */
  async dismiss(actor: Actor, messageId: string, canManage: boolean): Promise<TicketMessage> {
    return this.db(actor).tx(async (tx) => {
      const m = await tx.message.findFirst({ where: { id: messageId } });
      if (!m) throw notFound();
      if (m.status === 'TO_SEND') {
        await tx.message.update({ where: { id: m.id }, data: { status: 'SKIPPED', skipReason: 'DISMISSED' } });
      } else if (m.direction === 'INBOUND' && !m.ticketId && canManage && m.skipReason !== 'DISMISSED') {
        await tx.message.update({ where: { id: m.id }, data: { skipReason: 'DISMISSED' } });
      } else {
        throw new ApiException(409, 'MESSAGE_NOT_ACTIONABLE', "This message can't be dismissed now.");
      }
      return messageDto(tx, actor, messageId);
    });
  }

  /** Unmatched inbound → a ticket (timeline `message_received`, "New reply"). */
  async link(actor: Actor, messageId: string, input: LinkMessageInput): Promise<TicketMessage> {
    return this.db(actor).tx(async (tx) => {
      const m = await tx.message.findFirst({ where: { id: messageId } });
      if (!m || m.direction !== 'INBOUND') throw notFound();
      if (m.ticketId) throw new ApiException(409, 'MESSAGE_NOT_ACTIONABLE', 'This message is already linked to a ticket.');
      await lockTickets(tx, [input.ticketId], 'share');
      const t = await tx.ticket.findFirst({ where: { id: input.ticketId }, select: { id: true, customerId: true } });
      if (!t) throw notFound();
      await tx.message.update({ where: { id: m.id }, data: { ticketId: t.id, customerId: t.customerId, skipReason: null } });
      await tx.ticketEvent.create({ data: { shopId: actor.shopId, ticketId: t.id, actorUserId: actor.userId, type: 'message_received', data: { messageId: m.id } } });
      await upsertTicketState(tx, t.id, { hasUnreadReply: true });
      return messageDto(tx, actor, m.id);
    });
  }

  // ---------- Lists ----------

  async toSend(actor: Actor): Promise<ToSendResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopCtx(tx, this.config.notify);
      const rows = await tx.message.findMany({ where: { status: 'TO_SEND' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100 });
      const dtos = await messageDtos(tx, actor, rows);
      const tickets = await tx.ticket.findMany({ where: { id: { in: rows.map((r) => r.ticketId).filter((x): x is string => !!x) } }, select: { id: true, number: true, customerId: true } });
      const customers = await tx.customer.findMany({ where: { id: { in: tickets.map((t) => t.customerId) } }, select: { id: true, displayName: true } });
      const repliesCount = await tx.ticketNotificationState.count({ where: { hasUnreadReply: true } });
      const items: ToSendResponse['items'] = [];
      rows.forEach((r, i) => {
        const t = tickets.find((x) => x.id === r.ticketId);
        if (!t) return;
        items.push({
          message: dtos[i]!,
          ticket: { id: t.id, numberLabel: formatTicketNumber(shop.prefix, t.number) },
          customerDisplayName: customers.find((c) => c.id === t.customerId)?.displayName ?? '',
          expiresAt: new Date(r.createdAt.getTime() + CLICK_TO_CHAT_EXPIRY_HOURS * 3_600_000).toISOString(),
        });
      });
      return { items, repliesCount };
    });
  }

  async log(actor: Actor, q: MessageLogQuery, unmatched = false): Promise<MessageLogResponse> {
    const cursor = decodeKeyset(q.cursor, ['date', 'string']) as [Date, string] | null;
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopCtx(tx, this.config.notify);
      const range = q.from || q.to ? localRange(q.from ?? '2000-01-01', q.to ?? '2999-12-31', shop.timezone) : null;
      const rows = await tx.message.findMany({
        where: {
          ...(unmatched ? { direction: 'INBOUND', ticketId: null, AND: [{ OR: [{ skipReason: null }, { skipReason: { not: 'DISMISSED' } }] }] } : {}),
          ...(q.status ? { status: q.status } : {}),
          ...(q.channel ? { channel: q.channel } : {}),
          ...(q.direction && !unmatched ? { direction: q.direction } : {}),
          ...(range ? { createdAt: { gte: range.start, lt: range.end } } : {}),
          ...(cursor ? { OR: [{ createdAt: { lt: cursor[0] } }, { createdAt: cursor[0], id: { lt: cursor[1] } }] } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      });
      const page = rows.slice(0, q.limit);
      const dtos = await messageDtos(tx, actor, page, { unmaskFrom: unmatched });
      const tickets = await tx.ticket.findMany({ where: { id: { in: page.map((r) => r.ticketId).filter((x): x is string => !!x) } }, select: { id: true, number: true } });
      const last = page[page.length - 1];
      return {
        items: dtos.map((d) => {
          const t = tickets.find((x) => x.id === d.ticketId);
          return { ...d, ticket: t ? { id: t.id, numberLabel: formatTicketNumber(shop.prefix, t.number) } : null };
        }),
        nextCursor: rows.length > q.limit && last ? encodeKeyset([last.createdAt.toISOString(), last.id]) : null,
        // Sprint 6 (G17): any message at all (the unmatched inbox: any unmatched inbound that isn't dismissed).
        hasAny: await hasAnyRows({ itemCount: page.length, cursor: q.cursor }, () =>
          tx.message.findFirst({
            where: unmatched ? { direction: 'INBOUND', ticketId: null, AND: [{ OR: [{ skipReason: null }, { skipReason: { not: 'DISMISSED' } }] }] } : {},
            select: { id: true },
          }),
        ),
      };
    });
  }

  // ---------- Public link (PS2) ----------

  async copyLink(actor: Actor, ticketId: string): Promise<PublicLinkResponse> {
    return this.db(actor).tx(async (tx) => {
      await lockTickets(tx, [ticketId], 'share');
      const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { id: true, closedAt: true } });
      if (!t) throw notFound();
      const link = await ensureStatusLink(tx, this.config.notify.keyring, actor.shopId, ticketId);
      await tx.ticketEvent.create({ data: { shopId: actor.shopId, ticketId, actorUserId: actor.userId, type: 'public_link_shared', data: { via: 'COPIED' } } });
      return { url: publicStatusUrl(this.config.notify.appUrl, link.token, { via: 'c' }), createdNew: link.createdNew, expiresAt: linkExpiresAt(t.closedAt)?.toISOString() ?? null };
    });
  }

  async resetLink(actor: Actor, ticketId: string, now = new Date()): Promise<ResetPublicLinkResponse> {
    return this.db(actor).tx(async (tx) => {
      await lockTickets(tx, [ticketId], 'share');
      const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { id: true } });
      if (!t) throw notFound();
      const n = await tx.publicTicketLink.updateMany({ where: { ticketId, purpose: 'STATUS', revokedAt: null }, data: { revokedAt: now } });
      if (n.count > 0) {
        await tx.ticketEvent.create({ data: { shopId: actor.shopId, ticketId, actorUserId: actor.userId, type: 'public_link_revoked', data: { reason: 'staff_reset' } } });
        await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'public_link.revoked', entityId: ticketId, after: { reason: 'staff_reset' } });
      }
      return { revoked: n.count > 0 };
    });
  }
}
