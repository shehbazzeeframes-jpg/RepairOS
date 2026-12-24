import {
  type AccessMode,
  billingAccess,
  type ChannelContext,
  type ChannelCustomer,
  type ChannelShop,
  type CountryCode,
  type CurrencyCode,
  formatPhone,
  formatTicketNumber,
  isQuietHours,
  type MessageChannel,
  type MessagingAccountStatus,
  nextQuietEnd,
  type PhoneLabel,
  type PreferredChannel,
  type QuietHours,
  smsQuotaState,
  type SmsQuotaLevel,
  statusTemplateKey,
  usageMonth,
  WHATSAPP_SESSION_WINDOW_HOURS,
  type WhatsappMode,
  zonedParts,
} from '@repairos/contracts';
import { loadBillingSnapshot, type ScopedTx } from '@repairos/db';
import type { NotifyConfig } from './config';
import { defaultMessagingSettings, defaultTemplate, FIXED_TEMPLATE_KEYS, TEMPLATE_CHANNELS } from './defaults';
import type { TemplateValues } from './render';

/** Data the notification rules need, loaded inside the caller's shop transaction. */

export interface AccountRow {
  id: string;
  shopId: string;
  channel: string;
  status: string;
  subaccountSid: string | null;
  authTokenEnc: Uint8Array | null;
  authTokenIv: Uint8Array | null;
  authTokenTag: Uint8Array | null;
  authTokenKeyVersion: number | null;
  fromNumber: string | null;
  webhookKey: string;
}

export interface MessagingSettingsRow {
  autoUpdatesEnabled: boolean;
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  smsMonthlyAllowance: number | null;
  smsOverflowAllowance: number;
  replyToEmail: string | null;
  whatsappMode: string;
  version: number;
  updatedAt: Date;
}

export interface ShopCtx {
  id: string;
  name: string;
  country: CountryCode;
  currency: CurrencyCode;
  locale: string;
  timezone: string;
  phone: string | null;
  prefix: string;
  addressLines: string[];
  hours: { weekday: number; isOpen: boolean; opensAt: string | null; closesAt: string | null }[];
  settings: MessagingSettingsRow;
  /** Effective monthly allowance: the shop override, else plan configuration. */
  smsAllowance: number;
  /** Sprint 6 (B6.5): READ_ONLY shops send no automatic messages (the billing agent wires the skip). */
  accessMode: AccessMode;
  smsAccount: AccountRow | null;
  whatsappAccount: AccountRow | null;
}

interface ShopRow {
  id: string;
  name: string;
  country: CountryCode;
  currency: CurrencyCode;
  locale: string;
  timezone: string;
  phone: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postcode: string | null;
  numberPrefix: string | null;
  hours: ShopCtx['hours'];
}

/** Creates the settings row and any missing template rows (idempotent; ON CONFLICT DO NOTHING). */
export async function ensureMessagingDefaults(tx: ScopedTx, shopId: string, country: CountryCode): Promise<void> {
  const d = defaultMessagingSettings(country);
  await tx.$executeRaw`
    INSERT INTO "shop_messaging_settings" ("id", "shopId", "autoUpdatesEnabled", "quietHoursEnabled", "quietStart", "quietEnd",
                                           "smsOverflowAllowance", "whatsappMode", "updatedAt")
    VALUES (${`msg_${shopId}`}, ${shopId}, ${d.autoUpdatesEnabled}, ${d.quietHoursEnabled}, ${d.quietStart}, ${d.quietEnd},
            ${d.smsOverflowAllowance}, ${d.whatsappMode}, now() AT TIME ZONE 'UTC')
    ON CONFLICT ("shopId") DO NOTHING`;
  await ensureTemplates(tx, shopId, country);
}

/** Template rows for every notifying status plus quote_ready / general_update × SMS / WHATSAPP / EMAIL. */
export async function ensureTemplates(tx: ScopedTx, shopId: string, country: CountryCode): Promise<void> {
  const [statuses, existing] = await Promise.all([
    tx.ticketStatus.findMany({ where: { notifyCustomer: true }, select: { id: true, name: true, systemRole: true } }),
    tx.notificationTemplate.findMany({ select: { key: true, channel: true } }),
  ]);
  const have = new Set(existing.map((t) => `${t.key}|${t.channel}`));
  const rows: { shopId: string; key: string; channel: string; subject: string | null; body: string; whatsappTemplateName: string | null }[] = [];
  const add = (key: string, status?: { name: string; systemRole: string | null }) => {
    for (const channel of TEMPLATE_CHANNELS) {
      if (have.has(`${key}|${channel}`)) continue;
      const t = defaultTemplate(key, channel, country, status);
      rows.push({ shopId, key, channel, subject: t.subject, body: t.body, whatsappTemplateName: t.whatsappTemplateName });
    }
  };
  for (const s of statuses) add(statusTemplateKey(s.id), s);
  for (const k of FIXED_TEMPLATE_KEYS) add(k);
  if (rows.length) await tx.notificationTemplate.createMany({ data: rows, skipDuplicates: true });
}

export async function loadShopCtx(
  tx: ScopedTx,
  config: Pick<NotifyConfig, 'smsSegmentsPlan' | 'smsSegmentsTrial' | 'billingAssumePaid'> & Partial<Pick<NotifyConfig, 'billingProvider'>>,
  now: Date = new Date(),
): Promise<ShopCtx> {
  const [shop] = await tx.$queryRaw<ShopRow[]>`
    SELECT s."id", s."name", s."country"::text AS "country", s."currency"::text AS "currency", s."locale", s."timezone", s."phone",
           s."addressLine1", s."addressLine2", s."city", s."region", s."postcode", st."numberPrefix",
           (SELECT coalesce(json_agg(json_build_object('weekday', h."weekday", 'isOpen', h."isOpen", 'opensAt', h."opensAt",
                                                       'closesAt', h."closesAt") ORDER BY h."weekday"), '[]'::json)
              FROM "business_hours" h WHERE h."shopId" = s."id") AS "hours"
    FROM "shops" s LEFT JOIN "shop_ticket_settings" st ON st."shopId" = s."id"
    WHERE s."id" = app_current_shop_id()`;
  if (!shop) throw new Error('Shop not found');
  const billingRow = await loadBillingSnapshot(tx, shop.id);
  if (!billingRow) throw new Error('Shop not found');
  let settings = await tx.shopMessagingSettings.findFirst({});
  if (!settings) {
    await ensureMessagingDefaults(tx, shop.id, shop.country);
    settings = await tx.shopMessagingSettings.findFirstOrThrow({});
  }
  const accounts = await tx.messagingAccount.findMany({ where: { status: { not: 'DISABLED' } }, orderBy: { createdAt: 'desc' } });
  const access = billingAccess(billingRow, now, {
    provider: config.billingAssumePaid ? 'none' : (config.billingProvider ?? 'fake'),
    smsSegmentsPlan: config.smsSegmentsPlan,
    smsSegmentsTrial: config.smsSegmentsTrial,
    smsOverride: settings.smsMonthlyAllowance,
  });
  return {
    id: shop.id,
    name: shop.name,
    country: shop.country,
    currency: shop.currency,
    locale: shop.locale,
    timezone: shop.timezone,
    phone: shop.phone,
    prefix: shop.numberPrefix ?? 'T-',
    addressLines: [shop.addressLine1, shop.addressLine2, [shop.city, shop.region, shop.postcode].filter(Boolean).join(', ')].filter(
      (l): l is string => !!l && l.trim() !== '',
    ),
    hours: shop.hours,
    settings,
    // Sprint 6 (F30): from the billing row — trial 50, plan 300 (subscribed / complimentary), 0 when read-only; a shop
    // override wins while the shop has full access. BILLING_PROVIDER=none (or the old BILLING_ASSUME_PAID=1) = plan.
    smsAllowance: access.smsAllowance,
    accessMode: access.mode,
    smsAccount: accounts.find((a) => a.channel === 'SMS') ?? null,
    whatsappAccount: accounts.find((a) => a.channel === 'WHATSAPP') ?? null,
  };
}

export function quietOf(shop: ShopCtx): QuietHours {
  return { enabled: shop.settings.quietHoursEnabled, start: shop.settings.quietStart, end: shop.settings.quietEnd };
}

export function channelShop(shop: ShopCtx): ChannelShop {
  return {
    country: shop.country,
    smsAccount: (shop.smsAccount?.status as MessagingAccountStatus | undefined) ?? null,
    whatsappMode: shop.settings.whatsappMode as WhatsappMode,
    whatsappAccount: (shop.whatsappAccount?.status as MessagingAccountStatus | undefined) ?? null,
  };
}

export function quietState(shop: ShopCtx, now: Date): { active: boolean; endsAt: Date | null } {
  const q = quietOf(shop);
  const active = isQuietHours(now, shop.timezone, q);
  return { active, endsAt: active ? nextQuietEnd(now, shop.timezone, q) : null };
}

/** "9:00–18:00" / "closed today" in the shop timezone. */
export function hoursToday(shop: Pick<ShopCtx, 'hours' | 'timezone'>, now: Date): string {
  const weekday = zonedParts(now, shop.timezone).weekday;
  const h = shop.hours.find((x) => x.weekday === weekday);
  if (!h || !h.isOpen || !h.opensAt || !h.closesAt) return 'closed today';
  const trim = (t: string) => t.replace(/^0(\d):/, '$1:');
  return `${trim(h.opensAt)}–${trim(h.closesAt)}`;
}

export function formatMoney(amountMinor: number, currency: CurrencyCode, locale: string): string {
  const whole = currency === 'PKR';
  return new Intl.NumberFormat(locale.startsWith('en-') ? locale : 'en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(amountMinor / 100);
}

/** US MM/DD/YYYY, else DD/MM/YYYY (§9), in the shop timezone. */
export function formatShopDate(instant: Date, shop: Pick<ShopCtx, 'country' | 'timezone'>): string {
  const [y, m, d] = zonedParts(instant, shop.timezone).date.split('-');
  return shop.country === 'US' ? `${m}/${d}/${y}` : `${d}/${m}/${y}`;
}

// ---------- Customer ----------

export interface CustomerCtx extends ChannelCustomer {
  id: string;
  firstName: string | null;
  displayName: string;
  phonesAll: { e164: string; label: PhoneLabel; isPrimary: boolean; isWhatsapp: boolean }[];
}

export async function loadCustomerCtx(tx: ScopedTx, customerId: string): Promise<CustomerCtx | null> {
  const c = await tx.customer.findFirst({ where: { id: customerId } });
  if (!c) return null;
  const phones = await tx.customerPhone.findMany({ where: { customerId }, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
  const first = (s: string | null | undefined) => (s ? (s.trim().split(/\s+/)[0] ?? null) : null);
  const erased = c.erasedAt !== null;
  return {
    id: c.id,
    erased,
    firstName: erased ? null : c.kind === 'PERSON' ? first(c.firstName) : first(c.businessContactName),
    displayName: c.displayName,
    preferredChannel: (c.preferredChannel as PreferredChannel | null) ?? null,
    phones: phones.map((p) => ({ e164: p.e164, label: p.label as PhoneLabel, isPrimary: p.isPrimary })),
    phonesAll: phones.map((p) => ({ e164: p.e164, label: p.label as PhoneLabel, isPrimary: p.isPrimary, isWhatsapp: p.isWhatsapp })),
    whatsappE164: phones.find((p) => p.isWhatsapp)?.e164 ?? null,
    email: c.email,
    emailBouncedAt: c.emailBouncedAt,
    serviceOptOutSms: c.serviceOptOutSms,
    serviceOptOutEmail: c.serviceOptOutEmail,
    serviceOptOutWhatsapp: c.serviceOptOutWhatsapp,
  };
}

// ---------- Quota, WhatsApp window, template approval ----------

export interface QuotaCtx {
  month: string;
  used: number;
  overflowUsed: number;
  allowance: number;
  overflowAllowance: number;
  level: SmsQuotaLevel;
  remaining: number;
  overflowRemaining: number;
  percentUsed: number;
  /**
   * Sprint 6 (F31): SMS bundle credits left (`shop_sms_credits.balance`, a plain read), used after the allowance. 0 in
   * read-only (credits can't be spent then, B7.4).
   */
  credits: number;
}

export async function loadQuota(tx: ScopedTx, shop: ShopCtx, now: Date, month = usageMonth(now, shop.timezone)): Promise<QuotaCtx> {
  const row = await tx.smsUsageMonth.findFirst({ where: { month } });
  const u = {
    used: row?.segments ?? 0,
    overflowUsed: row?.overflowSegments ?? 0,
    allowance: shop.smsAllowance,
    overflowAllowance: shop.settings.smsOverflowAllowance,
  };
  const credits =
    shop.accessMode === 'FULL'
      ? ((await tx.shopSmsCredits.findFirst({ select: { balance: true } }))?.balance ?? 0)
      : 0;
  const state = smsQuotaState(u);
  // Allowance used up but bundle credits left: automatic SMS still goes out (charged to credits, F31 order of use).
  const level =
    credits > 0 && (state.level === 'ALLOWANCE_USED_UP' || state.level === 'OVERFLOW_USED_UP')
      ? 'WARNING'
      : state.level;
  return { month, ...u, ...state, level, credits };
}

export async function whatsappWindowOpen(tx: ScopedTx, e164: string | null, now: Date): Promise<boolean> {
  if (!e164) return false;
  const since = new Date(now.getTime() - WHATSAPP_SESSION_WINDOW_HOURS * 3_600_000 + 5 * 60_000);
  const last = await tx.message.findFirst({
    where: { direction: 'INBOUND', channel: 'WHATSAPP', from: e164, createdAt: { gte: since } },
    select: { id: true },
  });
  return last !== null;
}

export async function whatsappTemplateState(tx: ScopedTx, name: string | null): Promise<{ approved: boolean; contentSid: string | null }> {
  if (!name) return { approved: false, contentSid: null };
  const row = await tx.shopWhatsAppTemplateStatus.findFirst({ where: { name } });
  return { approved: row?.state === 'APPROVED', contentSid: row?.providerTemplateSid ?? null };
}

export async function channelContext(
  tx: ScopedTx,
  shop: ShopCtx,
  customer: CustomerCtx,
  quota: QuotaCtx,
  opts: { purpose: 'automatic' | 'manual'; content: 'template' | 'custom'; whatsappTemplateName: string | null; now: Date },
): Promise<ChannelContext> {
  const api = shop.settings.whatsappMode === 'API';
  const [windowOpen, tpl] = await Promise.all([
    api ? whatsappWindowOpen(tx, customer.whatsappE164, opts.now) : Promise.resolve(false),
    api ? whatsappTemplateState(tx, opts.whatsappTemplateName) : Promise.resolve({ approved: false, contentSid: null }),
  ]);
  return { purpose: opts.purpose, content: opts.content, smsQuota: quota.level, whatsappWindowOpen: windowOpen, whatsappTemplateApproved: tpl.approved };
}

// ---------- Templates ----------

export interface TemplateRow {
  key: string;
  channel: MessageChannel;
  subject: string | null;
  body: string;
  whatsappTemplateName: string | null;
  isDefault: boolean;
}

export async function loadTemplate(tx: ScopedTx, shop: ShopCtx, key: string, channel: MessageChannel): Promise<TemplateRow> {
  const row = await tx.notificationTemplate.findFirst({ where: { key, channel } });
  if (row) return { key, channel, subject: row.subject, body: row.body, whatsappTemplateName: row.whatsappTemplateName, isDefault: row.isDefault };
  let status: { name: string; systemRole: string | null } | undefined;
  if (key.startsWith('status:')) {
    status = (await tx.ticketStatus.findFirst({ where: { id: key.slice(7) }, select: { name: true, systemRole: true } })) ?? undefined;
  }
  const d = defaultTemplate(key, channel, shop.country, status);
  return { key, channel, subject: d.subject, body: d.body, whatsappTemplateName: d.whatsappTemplateName, isDefault: true };
}

// ---------- Ticket ----------

export interface TicketCtx {
  id: string;
  number: number;
  numberLabel: string;
  statusId: string;
  statusName: string;
  statusCategory: string;
  statusChangedAt: Date;
  closedAt: Date | null;
  customerId: string;
  dueAt: Date;
  estimateMinor: number | null;
  currency: CurrencyCode;
  deviceName: string;
  muted: boolean;
  updatedAt: Date;
}

export async function loadTicketCtx(tx: ScopedTx, shop: Pick<ShopCtx, 'prefix'>, ticketId: string): Promise<TicketCtx | null> {
  const t = await tx.ticket.findFirst({ where: { id: ticketId } });
  if (!t) return null;
  const [status, device, state] = await Promise.all([
    tx.ticketStatus.findFirst({ where: { id: t.statusId }, select: { name: true } }),
    tx.device.findFirst({ where: { id: t.deviceId }, select: { type: true, brand: true, model: true } }),
    tx.ticketNotificationState.findFirst({ where: { ticketId } }),
  ]);
  const deviceName = device ? [device.brand, device.model].filter((x) => x && x.trim()).join(' ').trim() || device.type.toLowerCase() : '';
  return {
    id: t.id,
    number: t.number,
    numberLabel: formatTicketNumber(shop.prefix, t.number),
    statusId: t.statusId,
    statusName: status?.name ?? '',
    statusCategory: t.statusCategory,
    statusChangedAt: t.statusChangedAt,
    closedAt: t.closedAt,
    customerId: t.customerId,
    dueAt: t.dueAt,
    // Quote total (LI5.2): the lines' total (phase A's denormalised column), else the estimate.
    estimateMinor: t.quoteTotalMinor ?? t.estimateMinor,
    currency: t.currency as CurrencyCode,
    deviceName,
    muted: state?.muted ?? false,
    updatedAt: t.updatedAt,
  };
}

/** Template values for a ticket (links are passed in: real token at send time, a same-length placeholder in previews). */
export function ticketValues(
  shop: ShopCtx,
  ticket: TicketCtx | null,
  customer: Pick<CustomerCtx, 'firstName'> | null,
  extra: { statusName?: string; quoteTotalMinor?: number | null; statusUrl?: string | null; approvalUrl?: string | null; now: Date },
): TemplateValues {
  const quoteMinor = extra.quoteTotalMinor ?? ticket?.estimateMinor ?? null;
  return {
    'customer.firstName': customer?.firstName ?? null,
    'ticket.number': ticket?.numberLabel ?? null,
    'ticket.dueDate': ticket ? formatShopDate(ticket.dueAt, shop) : null,
    'device.name': ticket?.deviceName ?? null,
    'status.name': extra.statusName ?? ticket?.statusName ?? null,
    'quote.total': quoteMinor !== null ? formatMoney(quoteMinor, ticket?.currency ?? shop.currency, shop.locale) : null,
    'links.status': extra.statusUrl ?? null,
    'links.approval': extra.approvalUrl ?? null,
    'shop.name': shop.name,
    'shop.phone': shop.phone ? formatPhone(shop.phone, shop.country) : null,
    'shop.hoursToday': hoursToday(shop, extra.now),
  };
}
