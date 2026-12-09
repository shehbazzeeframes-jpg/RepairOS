import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  blockedReasonText,
  type CustomerUpdateChannel,
  formatPhone,
  formatTicketNumber,
  type MessageChannel,
  type MessagingAccount,
  type MessagingAccountsResponse,
  type MessagingSettings,
  normalizePhone,
  type NotificationTemplate,
  type NotificationTemplateListResponse,
  type RequestMessagingAccountInput,
  SMS_MAX_SEGMENTS,
  type SmsUsageResponse,
  statusTemplateKey,
  TEMPLATE_BODY_MAX,
  TEMPLATE_VARIABLES,
  type TemplatePreview,
  type TemplatePreviewInput,
  type UpdateMessagingSettingsInput,
  type UpdateNotificationTemplateInput,
  usageMonth,
  zonedTimeToUtc,
  type WhatsappLibraryTemplate,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import {
  defaultTemplate,
  ensureMessagingDefaults,
  ensureTemplates,
  FIXED_TEMPLATE_KEYS,
  FIXED_TEMPLATE_NAMES,
  loadCustomerCtx,
  loadQuota,
  loadShopCtx,
  loadTicketCtx,
  publicStatusUrl,
  renderText,
  type ShopCtx,
  smsCount,
  ticketValues,
  templateProblemMessage,
  validateTemplateText,
} from '@repairos/notifications';
import type { Actor } from '../auth/auth-context';
import { changedFields, lockShop, writeAudit } from '../common/audit';
import { ApiException, apiError, notFound, validationFailed } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { userRefs } from '../repair/read';
import { CONFIG, type AppConfig } from '../config';
import { NotifyService } from './notify.service';

const CHANNELS: MessageChannel[] = ['SMS', 'WHATSAPP', 'EMAIL'];
/** Same length as a real token, so previews count SMS segments exactly (links included, §6.5.5). */
const SAMPLE_TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';

/** Settings → Notifications: settings, channel accounts, templates (+ preview), usage, check-in channel hint. */
@Injectable()
export class MessagingSettingsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotifyService) private readonly notify: NotifyService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  // ---------- Settings ----------

  async settings(actor: Actor): Promise<MessagingSettings> {
    return this.db(actor).tx(async (tx) => toSettingsDto(await loadShopCtx(tx, this.config.notify)));
  }

  async updateSettings(actor: Actor, input: UpdateMessagingSettingsInput): Promise<MessagingSettings> {
    return this.db(actor).tx(async (tx) => {
      await lockShop(tx, actor.shopId);
      const shop = await loadShopCtx(tx, this.config.notify);
      const s = shop.settings;
      if (s.version !== input.version) throw apiError('STALE_RECORD');
      if (input.whatsappMode === 'API' && shop.whatsappAccount?.status !== 'ACTIVE') {
        throw new ApiException(409, 'CHANNEL_NOT_AVAILABLE', 'Connect a WhatsApp number first: WhatsApp API mode needs an active WhatsApp account');
      }
      const start = input.quietStart ?? s.quietStart;
      const end = input.quietEnd ?? s.quietEnd;
      if (start === end) throw validationFailed([{ path: ['quietEnd'], message: 'Start and end must differ' }]);
      const next = {
        autoUpdatesEnabled: input.autoUpdatesEnabled ?? s.autoUpdatesEnabled,
        quietHoursEnabled: input.quietHoursEnabled ?? s.quietHoursEnabled,
        quietStart: start,
        quietEnd: end,
        replyToEmail: input.replyToEmail === undefined ? s.replyToEmail : input.replyToEmail,
        whatsappMode: input.whatsappMode ?? s.whatsappMode,
      };
      const diff = changedFields(
        { autoUpdatesEnabled: s.autoUpdatesEnabled, quietHoursEnabled: s.quietHoursEnabled, quietStart: s.quietStart, quietEnd: s.quietEnd, replyToEmail: s.replyToEmail, whatsappMode: s.whatsappMode },
        next,
      );
      const updated = await tx.shopMessagingSettings.updateMany({ where: { version: input.version }, data: { ...next, version: { increment: 1 } } });
      if (updated.count !== 1) throw apiError('STALE_RECORD');
      // The reply-to address is shop contact data, not personal data, but keep the audit payload to switches and times.
      if (diff) {
        const { replyToEmail: _b, ...before } = diff.before;
        const { replyToEmail: _a, ...after } = diff.after;
        const replyChanged = 'replyToEmail' in diff.after;
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'shop.messaging_settings_updated',
          entityId: actor.shopId,
          before,
          after: { ...after, ...(replyChanged ? { replyToEmailChanged: true } : {}) },
        });
      }
      return toSettingsDto(await loadShopCtx(tx, this.config.notify));
    });
  }

  // ---------- Accounts ----------

  async accounts(actor: Actor): Promise<MessagingAccountsResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopCtx(tx, this.config.notify);
      const rows = await tx.messagingAccount.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] });
      return {
        items: rows.map(toAccountDto),
        email: { status: 'ACTIVE', fromName: `${shop.name} via RepairOS`, replyTo: shop.settings.replyToEmail },
        smsOffered: shop.country !== 'PK',
      };
    });
  }

  /** Assisted setup request (B24): PENDING until RepairOS staff provision the subaccount/number (spend needs approval). */
  async requestAccount(actor: Actor, input: RequestMessagingAccountInput & { channel: 'SMS' | 'WHATSAPP' }): Promise<MessagingAccount> {
    return this.db(actor).tx(async (tx) => {
      await lockShop(tx, actor.shopId);
      const shop = await loadShopCtx(tx, this.config.notify);
      if (input.channel === 'SMS' && shop.country === 'PK') {
        throw new ApiException(409, 'CHANNEL_NOT_AVAILABLE', "SMS isn't available for shops in Pakistan yet; use WhatsApp and email");
      }
      const live = await tx.messagingAccount.findFirst({ where: { channel: input.channel, status: { not: 'DISABLED' } } });
      if (live) throw new ApiException(409, 'CONFLICT', `A ${input.channel === 'SMS' ? 'SMS' : 'WhatsApp'} request already exists for this shop`);
      const details = input.businessDetails;
      let whatsappNumber: string | null = null;
      if (input.channel === 'WHATSAPP') {
        whatsappNumber = normalizePhone(details.whatsappNumber ?? '', shop.country);
        if (!whatsappNumber) throw validationFailed([{ path: ['businessDetails', 'whatsappNumber'], message: 'Enter a valid phone number' }]);
      }
      const row = await tx.messagingAccount.create({
        data: {
          shopId: actor.shopId,
          channel: input.channel,
          status: 'PENDING',
          webhookKey: randomBytes(16).toString('base64url'),
          businessDetails: { ...details, whatsappNumber },
          requestedByUserId: actor.userId,
        },
      });
      return toAccountDto(row);
    });
  }

  // ---------- Usage ----------

  async smsUsage(actor: Actor, month: string | undefined, now = new Date()): Promise<SmsUsageResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopCtx(tx, this.config.notify);
      const m = month ?? usageMonth(now, shop.timezone);
      const quota = await loadQuota(tx, shop, now, m);
      const start = zonedTimeToUtc(`${m}-01`, '00:00', shop.timezone);
      const [y, mo] = m.split('-').map(Number) as [number, number];
      const nextMonth = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
      const end = zonedTimeToUtc(`${nextMonth}-01`, '00:00', shop.timezone);
      const byDay = await tx.$queryRaw<{ date: string; segments: number }[]>`
        SELECT to_char(("sentAt" AT TIME ZONE 'UTC') AT TIME ZONE ${shop.timezone}, 'YYYY-MM-DD') AS "date",
               SUM("segmentsCharged" + "overflowCharged")::int AS "segments"
        FROM "messages" WHERE "shopId" = app_current_shop_id() AND "channel" = 'SMS' AND "sentAt" >= ${start} AND "sentAt" < ${end}
          AND ("segmentsCharged" + "overflowCharged") > 0
        GROUP BY 1 ORDER BY 1`;
      const top = await tx.$queryRaw<{ ticketId: string; number: number; segments: number }[]>`
        SELECT m."ticketId", t."number", SUM(m."segmentsCharged" + m."overflowCharged")::int AS "segments"
        FROM "messages" m JOIN "tickets" t ON t."id" = m."ticketId" AND t."shopId" = m."shopId"
        WHERE m."shopId" = app_current_shop_id() AND m."channel" = 'SMS' AND m."sentAt" >= ${start} AND m."sentAt" < ${end}
        GROUP BY m."ticketId", t."number" HAVING SUM(m."segmentsCharged" + m."overflowCharged") > 0
        ORDER BY 3 DESC, 1 LIMIT 10`;
      const counts = await tx.$queryRaw<{ channel: string; n: number }[]>`
        SELECT "channel", count(*)::int AS "n" FROM "messages"
        WHERE "shopId" = app_current_shop_id() AND "direction" = 'OUTBOUND' AND "channel" IN ('WHATSAPP', 'EMAIL')
          AND "status" IN ('SENT', 'DELIVERED', 'READ', 'SENT_MANUALLY', 'UNDELIVERED') AND "createdAt" >= ${start} AND "createdAt" < ${end}
        GROUP BY 1`;
      const prefix = shop.prefix;
      return {
        month: m,
        allowance: quota.allowance,
        used: quota.used,
        overflowAllowance: quota.overflowAllowance,
        overflowUsed: quota.overflowUsed,
        level: quota.level,
        percentUsed: quota.percentUsed,
        byDay,
        topTickets: top.map((t) => ({ ticket: { id: t.ticketId, numberLabel: formatTicketNumber(prefix, t.number) }, segments: t.segments })),
        whatsappCount: counts.find((c) => c.channel === 'WHATSAPP')?.n ?? 0,
        emailCount: counts.find((c) => c.channel === 'EMAIL')?.n ?? 0,
        resetsAt: end.toISOString(),
      };
    });
  }

  // ---------- Templates ----------

  async templates(actor: Actor): Promise<NotificationTemplateListResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopCtx(tx, this.config.notify);
      await ensureTemplates(tx, shop.id, shop.country);
      const statuses = await tx.ticketStatus.findMany({ where: { notifyCustomer: true }, orderBy: [{ position: 'asc' }, { id: 'asc' }], select: { id: true, name: true } });
      const keys = [...statuses.map((s) => ({ key: statusTemplateKey(s.id), name: s.name, statusId: s.id as string | null })), ...FIXED_TEMPLATE_KEYS.map((k) => ({ key: k as string, name: FIXED_TEMPLATE_NAMES[k], statusId: null }))];
      const rows = await tx.notificationTemplate.findMany({ where: { key: { in: keys.map((k) => k.key) } } });
      const users = await userRefs(tx, rows.map((r) => r.updatedByUserId));
      const items: NotificationTemplate[] = [];
      for (const k of keys) {
        for (const channel of CHANNELS) {
          const row = rows.find((r) => r.key === k.key && r.channel === channel);
          if (!row) continue;
          items.push(await this.templateDto(tx, shop, k, row, users));
        }
      }
      return { items, variables: [...TEMPLATE_VARIABLES] };
    });
  }

  private async templateDto(
    tx: ScopedTx,
    shop: ShopCtx,
    k: { key: string; name: string; statusId: string | null },
    row: { channel: string; subject: string | null; body: string; whatsappTemplateName: string | null; isDefault: boolean; updatedByUserId: string | null; updatedAt: Date },
    users: Map<string, { userId: string; name: string; active: boolean }>,
  ): Promise<NotificationTemplate> {
    let whatsappTemplate: NotificationTemplate['whatsappTemplate'] = null;
    if (row.channel === 'WHATSAPP' && row.whatsappTemplateName) {
      const lib = await tx.$queryRaw<{ bodyText: string }[]>`SELECT "bodyText" FROM "whatsapp_template_library" WHERE "name" = ${row.whatsappTemplateName}`;
      const st = await tx.shopWhatsAppTemplateStatus.findFirst({ where: { name: row.whatsappTemplateName } });
      whatsappTemplate = { name: row.whatsappTemplateName as WhatsappLibraryTemplate, state: (st?.state as 'PENDING' | 'APPROVED' | 'REJECTED' | 'PAUSED' | undefined) ?? null, bodyText: lib[0]?.bodyText ?? '' };
    }
    return {
      key: k.key,
      name: k.name,
      statusId: k.statusId,
      channel: row.channel as MessageChannel,
      subject: row.subject,
      body: row.body,
      whatsappTemplate,
      isDefault: row.isDefault,
      updatedBy: row.updatedByUserId ? (users.get(row.updatedByUserId) ?? null) : null,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** Resolves `key` to its display name; 404 for unknown keys or a status without notifyCustomer. */
  private async templateKeyInfo(tx: ScopedTx, key: string): Promise<{ key: string; name: string; statusId: string | null; status?: { name: string; systemRole: string | null } }> {
    if (key === 'quote_ready' || key === 'general_update') return { key, name: FIXED_TEMPLATE_NAMES[key], statusId: null };
    if (!key.startsWith('status:')) throw notFound();
    const status = await tx.ticketStatus.findFirst({ where: { id: key.slice(7), notifyCustomer: true }, select: { id: true, name: true, systemRole: true } });
    if (!status) throw notFound('This status does not notify customers');
    return { key, name: status.name, statusId: status.id, status };
  }

  async putTemplate(actor: Actor, key: string, channel: MessageChannel, input: UpdateNotificationTemplateInput, now = new Date()): Promise<NotificationTemplate> {
    return this.db(actor).tx(async (tx) => {
      await lockShop(tx, actor.shopId);
      const shop = await loadShopCtx(tx, this.config.notify);
      const info = await this.templateKeyInfo(tx, key);
      const body = input.body.trim();
      if (body.length > TEMPLATE_BODY_MAX[channel]) {
        throw validationFailed([{ path: ['body'], message: `Use ${TEMPLATE_BODY_MAX[channel]} characters or fewer` }]);
      }
      if (channel === 'EMAIL' && !input.subject) throw validationFailed([{ path: ['subject'], message: 'Write a subject' }]);
      for (const [field, text] of [['body', body], ['subject', input.subject ?? '']] as const) {
        const problem = validateTemplateText(text, key);
        if (problem) {
          throw new ApiException(400, 'TEMPLATE_INVALID', templateProblemMessage(problem), [{ path: [field], message: templateProblemMessage(problem) }]);
        }
      }
      if (channel === 'SMS') {
        const sample = this.sampleValues(shop, now, key);
        const count = smsCount(renderText(body, sample));
        if (count.segments > SMS_MAX_SEGMENTS) {
          throw new ApiException(400, 'MESSAGE_TOO_LONG', `This message is too long (${count.segments} SMS parts, max ${SMS_MAX_SEGMENTS}).`);
        }
      }
      await ensureTemplates(tx, shop.id, shop.country);
      const whatsappTemplateName = channel === 'WHATSAPP' ? (input.whatsappTemplateName ?? defaultTemplate(key, channel, shop.country, info.status).whatsappTemplateName) : null;
      await tx.notificationTemplate.upsert({
        where: { shopId_key_channel: { shopId: actor.shopId, key, channel } },
        create: { shopId: actor.shopId, key, channel, subject: channel === 'EMAIL' ? input.subject : null, body, whatsappTemplateName, isDefault: false, updatedByUserId: actor.userId },
        update: { subject: channel === 'EMAIL' ? input.subject : null, body, whatsappTemplateName, isDefault: false, updatedByUserId: actor.userId },
      });
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'notification_template.updated', entityId: `${key}:${channel}`, after: { key, channel, reset: false } });
      return this.oneTemplate(tx, shop, info, channel);
    });
  }

  async resetTemplate(actor: Actor, key: string, channel: MessageChannel): Promise<NotificationTemplate> {
    return this.db(actor).tx(async (tx) => {
      await lockShop(tx, actor.shopId);
      const shop = await loadShopCtx(tx, this.config.notify);
      const info = await this.templateKeyInfo(tx, key);
      const d = defaultTemplate(key, channel, shop.country, info.status);
      await tx.notificationTemplate.upsert({
        where: { shopId_key_channel: { shopId: actor.shopId, key, channel } },
        create: { shopId: actor.shopId, key, channel, subject: d.subject, body: d.body, whatsappTemplateName: d.whatsappTemplateName, isDefault: true, updatedByUserId: actor.userId },
        update: { subject: d.subject, body: d.body, whatsappTemplateName: d.whatsappTemplateName, isDefault: true, updatedByUserId: actor.userId },
      });
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'notification_template.updated', entityId: `${key}:${channel}`, after: { key, channel, reset: true } });
      return this.oneTemplate(tx, shop, info, channel);
    });
  }

  private async oneTemplate(tx: ScopedTx, shop: ShopCtx, info: { key: string; name: string; statusId: string | null }, channel: MessageChannel): Promise<NotificationTemplate> {
    const row = await tx.notificationTemplate.findFirstOrThrow({ where: { key: info.key, channel } });
    return this.templateDto(tx, shop, info, row, await userRefs(tx, [row.updatedByUserId]));
  }

  /** Sample values in the shop's locale (preview without a ticket). */
  private sampleValues(shop: ShopCtx, now: Date, key: string) {
    const url = publicStatusUrl(this.config.notify.appUrl, SAMPLE_TOKEN, { via: 's' });
    return {
      'customer.firstName': 'Ali',
      'ticket.number': `${shop.prefix}1042`,
      'ticket.dueDate': '12/12/2026',
      'device.name': 'Apple iPhone 13',
      'status.name': 'Ready for pickup',
      'quote.total': shop.currency === 'USD' ? '$141.53' : shop.currency === 'GBP' ? '£129.99' : 'Rs 4,800',
      'links.status': url,
      'links.approval': key === 'quote_ready' ? publicStatusUrl(this.config.notify.appUrl, SAMPLE_TOKEN, { via: 's', quote: true, revisionNumber: 2 }) : null,
      'shop.name': shop.name,
      'shop.phone': shop.phone ? formatPhone(shop.phone, shop.country) : null,
      'shop.hoursToday': ticketValues(shop, null, null, { now })['shop.hoursToday'] ?? null,
    } as const;
  }

  /** §6.5.4–5: renders unsaved text (or the saved template) with a sample or a real ticket; counts the RENDERED SMS. */
  async preview(actor: Actor, input: TemplatePreviewInput, now = new Date()): Promise<TemplatePreview> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopCtx(tx, this.config.notify);
      const key = input.key ?? 'general_update';
      let body = input.body;
      let subject = input.subject ?? null;
      let whatsappTemplateName: string | null = null;
      if (body === undefined) {
        const row = await tx.notificationTemplate.findFirst({ where: { key, channel: input.channel } });
        const info = await this.templateKeyInfo(tx, key);
        const d = row ?? defaultTemplate(key, input.channel, shop.country, 'status' in info ? info.status : undefined);
        body = d.body;
        subject = d.subject;
        whatsappTemplateName = d.whatsappTemplateName;
      }
      for (const text of [body, subject ?? '']) {
        const problem = validateTemplateText(text, key);
        if (problem) throw new ApiException(400, 'TEMPLATE_INVALID', templateProblemMessage(problem), [{ path: ['body'], message: templateProblemMessage(problem) }]);
      }
      let values: ReturnType<typeof ticketValues>;
      let ticketNumberLabel: string | null = null;
      let firstSms = true;
      if (input.ticketId) {
        const ticket = await loadTicketCtx(tx, shop, input.ticketId);
        if (!ticket) throw notFound();
        const customer = await loadCustomerCtx(tx, ticket.customerId);
        const url = publicStatusUrl(this.config.notify.appUrl, SAMPLE_TOKEN, { via: input.channel === 'SMS' ? 's' : input.channel === 'WHATSAPP' ? 'w' : 'e' });
        values = ticketValues(shop, ticket, customer, { statusUrl: url, approvalUrl: key === 'quote_ready' ? `${url}#quote` : null, now });
        ticketNumberLabel = ticket.numberLabel;
        if (customer) {
          firstSms = !(await tx.message.findFirst({ where: { customerId: customer.id, channel: 'SMS', direction: 'OUTBOUND', status: { in: ['QUEUED', 'SENT', 'DELIVERED', 'UNDELIVERED'] } }, select: { id: true } }));
        }
      } else {
        values = this.sampleValues(shop, now, key);
        ticketNumberLabel = values['ticket.number'] ?? null;
      }
      let text = renderText(body, values);
      const stopNoticeAppended = input.channel === 'SMS' && shop.country === 'US' && firstSms;
      if (stopNoticeAppended) text += ' Reply STOP to opt out.';
      let whatsappApprovedText: string | null = null;
      if (input.channel === 'WHATSAPP' && shop.settings.whatsappMode === 'API') {
        const name = whatsappTemplateName ?? defaultTemplate(key, 'WHATSAPP', shop.country).whatsappTemplateName;
        const lib = await tx.$queryRaw<{ bodyText: string; params: string[] }[]>`SELECT "bodyText", "params" FROM "whatsapp_template_library" WHERE "name" = ${name}`;
        if (lib[0]) {
          const params = lib[0].params.map((v) => renderText(`{{${v}}}`, values) || '-');
          whatsappApprovedText = lib[0].bodyText.replace(/\{\{(\d+)\}\}/g, (_x, n: string) => params[Number(n) - 1] ?? '');
        }
      }
      return {
        channel: input.channel,
        subject: input.channel === 'EMAIL' ? renderText(subject ?? '', values) : null,
        text,
        sms: input.channel === 'SMS' ? smsCount(text) : null,
        stopNoticeAppended,
        whatsappApprovedText,
        ticketNumberLabel,
      };
    });
  }

  // ---------- Check-in hint (NT3) ----------

  async customerUpdateChannel(actor: Actor, customerId: string, now = new Date()): Promise<CustomerUpdateChannel> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopCtx(tx, this.config.notify);
      const customer = await loadCustomerCtx(tx, customerId);
      if (!customer || customer.erased) throw notFound();
      const pick = await this.notify.engine.pick(tx, shop, customer, { purpose: 'automatic', content: 'template', key: 'general_update', now });
      const first = pick.usable[0];
      return {
        autoUpdatesEnabled: shop.settings.autoUpdatesEnabled,
        channel: first?.channel ?? null,
        delivery: first?.delivery ?? null,
        toDisplay: first ? (first.channel === 'EMAIL' ? first.to : formatPhone(first.to, shop.country)) : null,
        prefersCall: pick.prefersCall,
        blockedText: first ? null : blockedReasonText(pick.excluded),
      };
    });
  }

  /** New shops (ShopsService.create) get their settings and templates in the creating transaction. */
  static async ensureForNewShop(tx: ScopedTx, shopId: string, country: ShopCtx['country']): Promise<void> {
    await ensureMessagingDefaults(tx, shopId, country);
  }
}

function toSettingsDto(shop: ShopCtx): MessagingSettings {
  const s = shop.settings;
  return {
    autoUpdatesEnabled: s.autoUpdatesEnabled,
    quietHoursEnabled: s.quietHoursEnabled,
    quietStart: s.quietStart,
    quietEnd: s.quietEnd,
    smsMonthlyAllowance: shop.smsAllowance,
    smsOverflowAllowance: s.smsOverflowAllowance,
    replyToEmail: s.replyToEmail,
    whatsappMode: s.whatsappMode as MessagingSettings['whatsappMode'],
    version: s.version,
    updatedAt: s.updatedAt.toISOString(),
  };
}

function toAccountDto(a: { id: string; channel: string; status: string; fromNumber: string | null; createdAt: Date; updatedAt: Date }): MessagingAccount {
  return {
    id: a.id,
    provider: 'TWILIO',
    channel: a.channel as 'SMS' | 'WHATSAPP',
    status: a.status as MessagingAccount['status'],
    // The shop's own sender number (display only); credentials are never returned.
    fromNumber: a.fromNumber,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}
