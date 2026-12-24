import { getCountryCallingCode, parsePhoneNumberFromString } from 'libphonenumber-js';
import { z } from 'zod';
import { CursorQuery, EmailAddress, IdParam, IsoDateTime, LocalDate, RecordVersion, UserRef } from './common';
import { type ConsentChannel, type ConsentPurpose, type ConsentSource, type PhoneLabel, type PreferredChannel, whatsappLink } from './customers';
import { addCalendarDays, zonedParts, zonedTimeToUtc } from './due-dates';
import { CountryCode } from './markets';
import { QuoteTotals } from './tax-engine';
import { QuoteLineSnapshot, QuoteSource } from './ticket-items';

/**
 * Customer notifications (Sprint 3 story §6; decisions B21–B29, B33; tech lead: Twilio SMS/WhatsApp behind
 * `@repairos/messaging`, outbox mode until spend is approved; allowances are configuration).
 *
 * Owned elsewhere (NOT in contracts): provider adapters, the SMS segment counter (`countSmsSegments`), opt-out keyword
 * DETECTION, the template renderer/validator, webhook signature checks → `@repairos/messaging` (integrations
 * engineer). Contracts define the API shapes plus the pure decision rules the API, worker and web must agree on:
 * `pickChannels`, quiet hours, the send-time decision, quota state, keyword → consent effects and link builders.
 */

// ---------- Enums ----------

export const MessageChannel = z.enum(['SMS', 'WHATSAPP', 'EMAIL']);
export type MessageChannel = z.infer<typeof MessageChannel>;
export const MESSAGE_CHANNEL_LABELS: Record<MessageChannel, string> = { SMS: 'SMS', WHATSAPP: 'WhatsApp', EMAIL: 'Email' };

export const MessageDirection = z.enum(['OUTBOUND', 'INBOUND']);
export type MessageDirection = z.infer<typeof MessageDirection>;

/**
 * Sprint 5 (§8 PR3.4, E31, R2): receipt emails are `Message`s of trigger INVOICE / CREDIT_NOTE / DEPOSIT_RECEIPT /
 * PAYMENT_RECEIPT (channel EMAIL only, transactional: no consent, no quiet hours). They link `invoiceId`, `refundId`
 * (credit note) or `paymentId` instead of a ticket; `ticketId`/`customerId` are optional for them (walk-in sales).
 */
export const MessageTrigger = z.enum(['STATUS', 'QUOTE', 'MANUAL', 'KEYWORD_REPLY', 'INVOICE', 'CREDIT_NOTE', 'DEPOSIT_RECEIPT', 'PAYMENT_RECEIPT']);
export const RECEIPT_MESSAGE_TRIGGERS = ['INVOICE', 'CREDIT_NOTE', 'DEPOSIT_RECEIPT', 'PAYMENT_RECEIPT'] as const satisfies readonly MessageTrigger[];
export type MessageTrigger = z.infer<typeof MessageTrigger>;

/**
 * §6.6 lifecycle: PLANNED (60 s grace) → SCHEDULED (quiet hours) → QUEUED (handed to the provider; SMS segments
 * counted) → SENT → DELIVERED / READ (WhatsApp) / FAILED / UNDELIVERED; or SKIPPED / BLOCKED; manual channels:
 * TO_SEND (task) → SENT_MANUALLY. Inbound messages are RECEIVED.
 */
export const MessageStatus = z.enum([
  'PLANNED',
  'SCHEDULED',
  'QUEUED',
  'SENT',
  'DELIVERED',
  'READ',
  'FAILED',
  'UNDELIVERED',
  'SKIPPED',
  'BLOCKED',
  'TO_SEND',
  'SENT_MANUALLY',
  'RECEIVED',
]);
export type MessageStatus = z.infer<typeof MessageStatus>;
/** Statuses that will not change any more (except UNDELIVERED/DELIVERED late callbacks). */
export const FINAL_MESSAGE_STATUSES: readonly MessageStatus[] = ['DELIVERED', 'READ', 'FAILED', 'UNDELIVERED', 'SKIPPED', 'BLOCKED', 'SENT_MANUALLY', 'RECEIVED'];
/** Danger tone + Retry / "Send another way" (§6.6.2). */
export const FAILED_MESSAGE_STATUSES: readonly MessageStatus[] = ['FAILED', 'UNDELIVERED', 'BLOCKED'];

/** Why a message was SKIPPED (shown as "Not sent: …"). */
export const MessageSkipReason = z.enum([
  'STATUS_CHANGED',
  'TICKET_CLOSED',
  'CUSTOMER_ERASED',
  'MUTED',
  'AUTO_UPDATES_OFF',
  'LIMIT_TICKET_DAY',
  'LIMIT_SHOP_HOUR',
  'SUPERSEDED',
  'NOT_SENT',
  'DISMISSED',
  'TEMPLATE_NOT_APPROVED',
  /** Review M3: the customer opted out of the channel after the message was queued. */
  'OPTED_OUT',
  /** Review M3: the address the message was queued for was removed or changed. */
  'CONTACT_CHANGED',
  /** Review M3: the channel was switched off (account disabled) after the message was queued. */
  'CHANNEL_OFF',
  /** Sprint 6 (B6.5): the shop is read-only (trial ended, payment failed, cancelled): no customer messages. */
  'SHOP_READ_ONLY',
]);
export type MessageSkipReason = z.infer<typeof MessageSkipReason>;
export const MESSAGE_SKIP_REASON_LABELS: Record<MessageSkipReason, string> = {
  STATUS_CHANGED: 'Not sent: status changed',
  TICKET_CLOSED: 'Not sent: ticket closed',
  CUSTOMER_ERASED: 'Not sent: customer erased',
  MUTED: 'Not sent: updates muted for this ticket',
  AUTO_UPDATES_OFF: 'Not sent: automatic updates are off',
  LIMIT_TICKET_DAY: 'Not sent: 5 automatic messages a day for one ticket',
  LIMIT_SHOP_HOUR: 'Not sent: shop hourly limit reached',
  SUPERSEDED: 'Not sent: the quote message was sent instead',
  NOT_SENT: 'Not sent: not opened within 24 hours',
  DISMISSED: 'Dismissed',
  TEMPLATE_NOT_APPROVED: 'Not sent: WhatsApp template not approved',
  OPTED_OUT: 'Not sent: the customer opted out',
  CONTACT_CHANGED: 'Not sent: the contact details changed',
  CHANNEL_OFF: 'Not sent: the channel was turned off',
  SHOP_READ_ONLY: 'Not sent: shop read-only',
};

/** WhatsApp per shop (B22): PK default CLICK_TO_CHAT, US/UK OFF. */
export const WhatsappMode = z.enum(['OFF', 'CLICK_TO_CHAT', 'API']);
export type WhatsappMode = z.infer<typeof WhatsappMode>;
export function defaultWhatsappMode(country: CountryCode): WhatsappMode {
  return country === 'PK' ? 'CLICK_TO_CHAT' : 'OFF';
}

export const MessagingAccountStatus = z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'DISABLED']);
export type MessagingAccountStatus = z.infer<typeof MessagingAccountStatus>;

// ---------- Constants (B27, B28, NT1.5) ----------

export const GRACE_DELAY_SECONDS = 60;
export const DEFAULT_QUIET_START = '21:00';
export const DEFAULT_QUIET_END = '08:00';
export const MAX_AUTO_MESSAGES_PER_TICKET_PER_DAY = 5;
export const MAX_AUTO_MESSAGES_PER_SHOP_PER_HOUR = 500;
/** Manual sends: 30/min per user (SEC2.3). */
export const MANUAL_SEND_RATE_LIMIT = { max: 30, windowSeconds: 60 } as const;
export const CLICK_TO_CHAT_EXPIRY_HOURS = 24;
export const WHATSAPP_SESSION_WINDOW_HOURS = 24;
/** Temporary provider errors: retry the same channel after these delays, then FAILED (§6.3.3). */
export const TEMPORARY_RETRY_DELAYS_SECONDS = [30, 120, 600] as const;
export const UNMATCHED_INBOUND_RETENTION_DAYS = 90;
export const CUSTOM_MESSAGE_MAX_CHARS = 640;
/** A template rendering above this many SMS segments can't be saved; a warning above `SMS_SEGMENT_WARNING`. */
export const SMS_MAX_SEGMENTS = 4;
export const SMS_SEGMENT_WARNING = 2;
/** Configuration (tech lead B28), read by the API from env; these are only the documented defaults. */
export const SMS_ALLOWANCE_ENV = { plan: 'SMS_SEGMENTS_PLAN', trial: 'SMS_SEGMENTS_TRIAL' } as const;
export const DEFAULT_SMS_SEGMENTS_PLAN = 300;
export const DEFAULT_SMS_SEGMENTS_TRIAL = 50;
export const DEFAULT_SMS_OVERFLOW_SEGMENTS = 50;
/** Appended to the first SMS a US customer receives from the shop (B29), counted in segments. */
export const US_FIRST_SMS_STOP_NOTICE = ' Reply STOP to opt out.';

// ---------- Channel selection (§6.3, B25, B26) ----------

/** Country fallback order (B25). */
export const COUNTRY_CHANNEL_ORDER: Record<CountryCode, readonly MessageChannel[]> = {
  PK: ['WHATSAPP', 'EMAIL', 'SMS'],
  US: ['SMS', 'EMAIL', 'WHATSAPP'],
  GB: ['SMS', 'EMAIL', 'WHATSAPP'],
};

export const ChannelExclusionReason = z.enum([
  'CUSTOMER_ERASED',
  'CHANNEL_OFF',
  'CHANNEL_PENDING',
  'SMS_NOT_OFFERED',
  'OPTED_OUT',
  'NO_MOBILE',
  'INTERNATIONAL_NUMBER',
  'NO_WHATSAPP_NUMBER',
  'NO_EMAIL',
  'EMAIL_BOUNCED',
  'QUOTA_USED_UP',
  'OUTSIDE_WHATSAPP_WINDOW',
  'TEMPLATE_NOT_APPROVED',
]);
export type ChannelExclusionReason = z.infer<typeof ChannelExclusionReason>;
/** Dialog/timeline wording for a disabled channel ("Opted out of SMS", "No email"…). */
export const CHANNEL_EXCLUSION_LABELS: Record<ChannelExclusionReason, string> = {
  CUSTOMER_ERASED: 'Customer erased',
  CHANNEL_OFF: 'Not set up for this shop',
  CHANNEL_PENDING: 'Setup pending',
  SMS_NOT_OFFERED: "SMS isn't available for this shop yet",
  OPTED_OUT: 'Opted out',
  NO_MOBILE: 'No mobile number',
  INTERNATIONAL_NUMBER: 'International numbers are not texted',
  NO_WHATSAPP_NUMBER: 'No WhatsApp number',
  NO_EMAIL: 'No email',
  EMAIL_BOUNCED: 'Email bounced',
  QUOTA_USED_UP: 'SMS allowance used up',
  OUTSIDE_WHATSAPP_WINDOW: 'Outside WhatsApp 24-hour window – use a template',
  TEMPLATE_NOT_APPROVED: 'WhatsApp template not approved',
};
/** API error code when an explicitly chosen channel is excluded. */
export const CHANNEL_EXCLUSION_ERROR: Record<ChannelExclusionReason, 'CHANNEL_NOT_AVAILABLE' | 'CUSTOMER_OPTED_OUT' | 'NO_CONTACT_ADDRESS' | 'SMS_QUOTA_EXCEEDED' | 'OUTSIDE_WHATSAPP_WINDOW' | 'NOT_FOUND'> = {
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

export interface ChannelCustomer {
  erased: boolean;
  preferredChannel: PreferredChannel | null;
  phones: readonly { e164: string; label: PhoneLabel; isPrimary: boolean }[];
  /** E.164 of the phone flagged `isWhatsapp`, if any. */
  whatsappE164: string | null;
  email: string | null;
  emailBouncedAt?: string | Date | null;
  serviceOptOutSms: boolean;
  serviceOptOutEmail: boolean;
  serviceOptOutWhatsapp: boolean;
}

export interface ChannelShop {
  country: CountryCode;
  /** SMS messaging account status; null = never requested. Ignored for PK (B21: no SMS in MVP). */
  smsAccount: MessagingAccountStatus | null;
  whatsappMode: WhatsappMode;
  /** For `API` mode: the WhatsApp sender account status. */
  whatsappAccount: MessagingAccountStatus | null;
  /** Email is always available (shared `EmailProvider`). */
}

export interface ChannelContext {
  /** Automatic (status/quote) or manual (Send update). */
  purpose: 'automatic' | 'manual';
  /** `template` = a status/quote/general template; `custom` = a manual Custom message (WhatsApp API window rule). */
  content: 'template' | 'custom';
  /** SMS quota level (`smsQuotaState`). */
  smsQuota: SmsQuotaLevel;
  /** WhatsApp API: customer messaged the shop's number in the last 24 h. */
  whatsappWindowOpen: boolean;
  /** WhatsApp API: the mapped library template for this message is APPROVED for the shop. */
  whatsappTemplateApproved: boolean;
}

export interface UsableChannel {
  channel: MessageChannel;
  /** E.164 or email address at decision time. */
  to: string;
  /** MANUAL = click-to-chat "To send" task (Mode A); AUTOMATIC = provider send. */
  delivery: 'AUTOMATIC' | 'MANUAL';
  /** WhatsApp API outside the window: send the mapped approved template, not free text. */
  useApprovedTemplate: boolean;
  /** Manual SMS over the monthly allowance (uses the overflow): show "Over this month's … extra used". */
  overQuota: boolean;
  /** The customer's preferred channel (dialog shows "Preferred"). */
  isPreferred: boolean;
}

export interface ChannelPick {
  /** Ordered: try the first; on a PERMANENT failure fall back to the next once (§6.3.3). Empty → BLOCKED. */
  usable: UsableChannel[];
  excluded: { channel: MessageChannel; reason: ChannelExclusionReason }[];
  /** Customer prefers a call: the ticket shows "Prefers a call". */
  prefersCall: boolean;
}

/** True when `e164` has the shop country's calling code (B26: no international SMS). */
export function isDomesticNumber(e164: string, country: CountryCode): boolean {
  const p = parsePhoneNumberFromString(e164);
  return !!p && p.countryCallingCode === getCountryCallingCode(country);
}

/**
 * Pure channel selection (§6.3, B25, B26). Order = preferred channel (unless CALL), then the country order; each
 * channel is excluded with a reason when unusable. The API stores the exclusions on a BLOCKED message ("No way to
 * reach the customer: opted out of SMS, no email") and the web shows them as disabled options.
 */
export function pickChannels(customer: ChannelCustomer, shop: ChannelShop, ctx: ChannelContext): ChannelPick {
  const prefersCall = customer.preferredChannel === 'CALL';
  const pref = customer.preferredChannel && customer.preferredChannel !== 'CALL' ? [customer.preferredChannel as MessageChannel] : [];
  const order = [...new Set<MessageChannel>([...pref, ...COUNTRY_CHANNEL_ORDER[shop.country]])];
  const usable: UsableChannel[] = [];
  const excluded: ChannelPick['excluded'] = [];
  for (const channel of order) {
    const r = evaluateChannel(channel, customer, shop, ctx);
    if ('reason' in r) excluded.push({ channel, reason: r.reason });
    else usable.push({ ...r, isPreferred: pref[0] === channel });
  }
  return { usable, excluded, prefersCall };
}

function accountReason(status: MessagingAccountStatus | null): ChannelExclusionReason | null {
  if (status === 'ACTIVE') return null;
  return status === 'PENDING' ? 'CHANNEL_PENDING' : 'CHANNEL_OFF';
}

function evaluateChannel(channel: MessageChannel, c: ChannelCustomer, shop: ChannelShop, ctx: ChannelContext): UsableChannel | { reason: ChannelExclusionReason } {
  if (c.erased) return { reason: 'CUSTOMER_ERASED' };
  const ok = (to: string, extra: Partial<UsableChannel> = {}): UsableChannel => ({
    channel,
    to,
    delivery: 'AUTOMATIC',
    useApprovedTemplate: false,
    overQuota: false,
    isPreferred: false,
    ...extra,
  });
  switch (channel) {
    case 'SMS': {
      if (shop.country === 'PK') return { reason: 'SMS_NOT_OFFERED' };
      const acc = accountReason(shop.smsAccount);
      if (acc) return { reason: acc };
      if (c.serviceOptOutSms) return { reason: 'OPTED_OUT' };
      const mobiles = [...c.phones].filter((p) => p.label === 'MOBILE').sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
      if (mobiles.length === 0) return { reason: 'NO_MOBILE' };
      const domestic = mobiles.find((p) => isDomesticNumber(p.e164, shop.country));
      if (!domestic) return { reason: 'INTERNATIONAL_NUMBER' };
      if (ctx.smsQuota === 'OVERFLOW_USED_UP' || (ctx.purpose === 'automatic' && ctx.smsQuota === 'ALLOWANCE_USED_UP')) return { reason: 'QUOTA_USED_UP' };
      return ok(domestic.e164, { overQuota: ctx.smsQuota === 'ALLOWANCE_USED_UP' });
    }
    case 'WHATSAPP': {
      if (shop.whatsappMode === 'OFF') return { reason: 'CHANNEL_OFF' };
      if (shop.whatsappMode === 'API') {
        const acc = accountReason(shop.whatsappAccount);
        if (acc) return { reason: acc };
      }
      if (c.serviceOptOutWhatsapp) return { reason: 'OPTED_OUT' };
      if (!c.whatsappE164) return { reason: 'NO_WHATSAPP_NUMBER' };
      if (shop.whatsappMode === 'CLICK_TO_CHAT') return ok(c.whatsappE164, { delivery: 'MANUAL' });
      if (ctx.whatsappWindowOpen) return ok(c.whatsappE164);
      if (ctx.content === 'custom') return { reason: 'OUTSIDE_WHATSAPP_WINDOW' };
      if (!ctx.whatsappTemplateApproved) return { reason: 'TEMPLATE_NOT_APPROVED' };
      return ok(c.whatsappE164, { useApprovedTemplate: true });
    }
    case 'EMAIL': {
      if (c.serviceOptOutEmail) return { reason: 'OPTED_OUT' };
      if (!c.email) return { reason: 'NO_EMAIL' };
      if (c.emailBouncedAt) return { reason: 'EMAIL_BOUNCED' };
      return ok(c.email);
    }
  }
}

/** One-line BLOCKED reason: "No way to reach the customer: opted out of SMS, no email". */
export function blockedReasonText(excluded: ChannelPick['excluded']): string {
  const parts = excluded
    .filter((e) => e.reason !== 'CHANNEL_OFF' && e.reason !== 'SMS_NOT_OFFERED')
    .map((e) => (e.reason === 'OPTED_OUT' ? `opted out of ${MESSAGE_CHANNEL_LABELS[e.channel]}` : CHANNEL_EXCLUSION_LABELS[e.reason].toLowerCase()));
  return `No way to reach the customer${parts.length ? `: ${[...new Set(parts)].join(', ')}` : ''}`;
}

// ---------- Quiet hours and send timing (§6.8, B27) ----------

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const QuietTime = z.string().regex(HHMM, 'Use HH:mm');

export interface QuietHours {
  enabled: boolean;
  /** "21:00" */
  start: string;
  /** "08:00" */
  end: string;
}

/** True when `instant` falls in quiet hours in `timeZone` (window may wrap midnight; start == end = never). */
export function isQuietHours(instant: Date, timeZone: string, q: QuietHours): boolean {
  if (!q.enabled || q.start === q.end) return false;
  const t = zonedParts(instant, timeZone).time;
  return q.start < q.end ? t >= q.start && t < q.end : t >= q.start || t < q.end;
}

/**
 * The next instant quiet hours end after `instant` (the local `end` wall time today or tomorrow), DST-safe via
 * `zonedTimeToUtc` (a non-existent local time moves to the later valid instant).
 */
export function nextQuietEnd(instant: Date, timeZone: string, q: Pick<QuietHours, 'end'>): Date {
  const { date } = zonedParts(instant, timeZone);
  const today = zonedTimeToUtc(date, q.end, timeZone);
  return today.getTime() > instant.getTime() ? today : zonedTimeToUtc(addCalendarDays(date, 1), q.end, timeZone);
}

/**
 * When to hand a message to its channel (§6.2.2, §6.8):
 * - automatic STATUS messages first wait the 60 s grace delay (`PLANNED` until `plannedAt` + 60 s);
 * - SMS and API WhatsApp in quiet hours are `SCHEDULED` for `nextQuietEnd` (STATUS always; staff-initiated MANUAL and
 *   QUOTE sends unless `sendAt = 'now'`, recorded as `quietHoursOverride`);
 * - email ignores quiet hours; click-to-chat tasks are created immediately (staff decide when to tap).
 * Re-evaluated by the scheduler at the due time (re-check, then this again), so a timezone change is honoured.
 */
export function sendTiming(args: {
  now: Date;
  timeZone: string;
  quiet: QuietHours;
  channel: MessageChannel;
  delivery: 'AUTOMATIC' | 'MANUAL';
  trigger: MessageTrigger;
  /** Manual sends only. */
  sendAt?: 'now' | 'quiet_end';
  /** Automatic: when the message was planned (grace delay start). */
  plannedAt?: Date;
  /** Grace delay in seconds (NOTIFICATION_GRACE_SECONDS; default GRACE_DELAY_SECONDS). */
  graceSeconds?: number;
}): { action: 'send'; quietHoursOverride: boolean } | { action: 'wait'; status: 'PLANNED' | 'SCHEDULED'; until: Date } {
  if (args.trigger === 'STATUS') {
    const graceEnd = new Date((args.plannedAt ?? args.now).getTime() + (args.graceSeconds ?? GRACE_DELAY_SECONDS) * 1000);
    if (graceEnd.getTime() > args.now.getTime()) return { action: 'wait', status: 'PLANNED', until: graceEnd };
  }
  const quietApplies = args.channel !== 'EMAIL' && args.delivery === 'AUTOMATIC' && isQuietHours(args.now, args.timeZone, args.quiet);
  if (!quietApplies) return { action: 'send', quietHoursOverride: false };
  // Staff-initiated sends (Send update, Send quote) may override; automatic status messages never do.
  const manualOverride = (args.trigger === 'MANUAL' || args.trigger === 'QUOTE') && args.sendAt === 'now';
  if (manualOverride) return { action: 'send', quietHoursOverride: true };
  return { action: 'wait', status: 'SCHEDULED', until: nextQuietEnd(args.now, args.timeZone, args.quiet) };
}

/**
 * §6.2.3 re-check at send time for AUTOMATIC status messages. Returns the skip reason, or null to proceed (then
 * `pickChannels` and quota run again with current data; the body is rendered now with the current template).
 */
export function automaticSendSkipReason(m: {
  messageStatusId: string | null;
  messageStatusIsClosed: boolean;
  ticket: { statusId: string; closed: boolean; muted: boolean };
  customerErased: boolean;
  autoUpdatesEnabled: boolean;
  sentTodayForTicket: number;
  sentThisHourForShop: number;
}): MessageSkipReason | null {
  if (m.customerErased) return 'CUSTOMER_ERASED';
  if (!m.autoUpdatesEnabled) return 'AUTO_UPDATES_OFF';
  if (m.ticket.muted) return 'MUTED';
  if (m.messageStatusId !== null && m.ticket.statusId !== m.messageStatusId) return 'STATUS_CHANGED';
  if (m.ticket.closed && !m.messageStatusIsClosed) return 'TICKET_CLOSED';
  if (m.sentTodayForTicket >= MAX_AUTO_MESSAGES_PER_TICKET_PER_DAY) return 'LIMIT_TICKET_DAY';
  if (m.sentThisHourForShop >= MAX_AUTO_MESSAGES_PER_SHOP_PER_HOUR) return 'LIMIT_SHOP_HOUR';
  return null;
}

// ---------- SMS quota (§6.9, B28) ----------

/** OK < 80% ≤ WARNING < 100% ≤ ALLOWANCE_USED_UP (automatic SMS stop) < overflow used ≤ OVERFLOW_USED_UP (all SMS stop). */
export const SmsQuotaLevel = z.enum(['OK', 'WARNING', 'ALLOWANCE_USED_UP', 'OVERFLOW_USED_UP']);
export type SmsQuotaLevel = z.infer<typeof SmsQuotaLevel>;

/** Pure quota state for a calendar month (shop timezone). `used` counts segments handed to the provider (QUEUED). */
export function smsQuotaState(u: { used: number; overflowUsed: number; allowance: number; overflowAllowance: number }): {
  level: SmsQuotaLevel;
  remaining: number;
  overflowRemaining: number;
  percentUsed: number;
} {
  const remaining = Math.max(0, u.allowance - u.used);
  const overflowRemaining = Math.max(0, u.overflowAllowance - u.overflowUsed);
  const percentUsed = u.allowance > 0 ? Math.floor((u.used * 100) / u.allowance) : 100;
  let level: SmsQuotaLevel = 'OK';
  if (remaining === 0 && overflowRemaining === 0) level = 'OVERFLOW_USED_UP';
  else if (remaining === 0) level = 'ALLOWANCE_USED_UP';
  else if (percentUsed >= 80) level = 'WARNING';
  return { level, remaining, overflowRemaining, percentUsed };
}

/**
 * How `segments` of one SMS are charged (done in the same transaction that marks it QUEUED, row-locked
 * SmsUsageMonth). Automatic: allowance only (else fall back to the next channel). Manual: allowance, then overflow
 * (`overQuota`), else 409 SMS_QUOTA_EXCEEDED. A message is never split between allowance and overflow beyond what
 * fits: the allowance part is used first, the rest from the overflow.
 */
export function chargeSmsSegments(
  u: { used: number; overflowUsed: number; allowance: number; overflowAllowance: number },
  segments: number,
  trigger: MessageTrigger,
): { ok: true; fromAllowance: number; fromOverflow: number; overQuota: boolean } | { ok: false; code: 'SMS_QUOTA_EXCEEDED' } {
  if (trigger === 'KEYWORD_REPLY') return { ok: true, fromAllowance: 0, fromOverflow: 0, overQuota: false };
  const remaining = Math.max(0, u.allowance - u.used);
  if (segments <= remaining) return { ok: true, fromAllowance: segments, fromOverflow: 0, overQuota: false };
  if (trigger !== 'MANUAL') return { ok: false, code: 'SMS_QUOTA_EXCEEDED' };
  const fromOverflow = segments - remaining;
  if (fromOverflow > Math.max(0, u.overflowAllowance - u.overflowUsed)) return { ok: false, code: 'SMS_QUOTA_EXCEEDED' };
  return { ok: true, fromAllowance: remaining, fromOverflow, overQuota: true };
}

/** "2026-12" month key in the shop timezone. */
export function usageMonth(instant: Date, timeZone: string): string {
  return zonedParts(instant, timeZone).date.slice(0, 7);
}

// ---------- Link builders ----------

/**
 * WhatsApp click-to-chat (Mode A, §6.4.1): `https://wa.me/{digits}?text={rendered text}`. Opens WhatsApp / WhatsApp
 * Business on the shop's device or WhatsApp Web.
 */
export function whatsappClickToChatUrl(e164: string, text: string): string {
  return `${whatsappLink(e164)}?text=${encodeURIComponent(text)}`;
}

/** "Open SMS app" link (PK fallback, manual): `sms:+923001234567?&body=…` (works on iOS and Android). */
export function smsAppUrl(e164: string, text: string): string {
  return `sms:${e164}?&body=${encodeURIComponent(text)}`;
}

// ---------- Opt-out / opt-in effects on consent (§6.7, B29) ----------

/**
 * Keyword classes. Detection (whole message, trimmed, case-insensitive: STOP, STOPALL, UNSUBSCRIBE, CANCEL, END,
 * QUIT, OPTOUT, REVOKE / START, UNSTOP, YES / HELP, INFO; WhatsApp STOP, UNSUBSCRIBE) is in `@repairos/messaging`.
 */
export const InboundKeyword = z.enum(['STOP', 'START', 'HELP']);
export type InboundKeyword = z.infer<typeof InboundKeyword>;

/** Opt-out events that don't come from an inbound keyword. */
export type OptOutEvent = { kind: 'keyword'; keyword: InboundKeyword; channel: 'SMS' | 'WHATSAPP' } | { kind: 'email_unsubscribe' } | { kind: 'email_complaint' };

export interface OptOutEffect {
  /** Customer flags to set on EVERY customer of the shop with that number/email (shared numbers: all, §6.11). */
  set: Partial<Record<'serviceOptOutSms' | 'serviceOptOutWhatsapp' | 'serviceOptOutEmail', boolean>>;
  /** Consent events appended per customer (recorded by system, `recordedByUserId` null). */
  consentEvents: { channel: ConsentChannel; purpose: ConsentPurpose; state: 'GRANTED' | 'WITHDRAWN'; source: ConsentSource }[];
  /** HELP auto-reply (`HELP_REPLY_TEMPLATE`, not counted towards the quota). */
  autoReply: boolean;
}

/** Help reply text; `{shop}` and `{phone}` are filled by the API. */
export const HELP_REPLY_TEMPLATE = '{shop}: repair updates. Call {phone}. Reply STOP to opt out.';

/**
 * Pure mapping of an opt-out/in event to customer changes (OP1):
 * - SMS STOP → service opt-out SMS **and** marketing SMS withdrawn (two consent events).
 * - SMS START → service opt-out cleared only (marketing is NOT re-granted).
 * - HELP → auto-reply only. WhatsApp STOP → service opt-out WhatsApp (+ marketing WhatsApp withdrawn).
 *   WhatsApp START → cleared (service only).
 * - Email one-click unsubscribe (RFC 8058) or a spam complaint → service opt-out email.
 */
export function optOutEffects(e: OptOutEvent): OptOutEffect {
  if (e.kind === 'email_unsubscribe' || e.kind === 'email_complaint') {
    return {
      set: { serviceOptOutEmail: true },
      consentEvents: [{ channel: 'EMAIL', purpose: 'SERVICE', state: 'WITHDRAWN', source: e.kind === 'email_unsubscribe' ? 'EMAIL_UNSUBSCRIBE' : 'EMAIL_COMPLAINT' }],
      autoReply: false,
    };
  }
  const flag = e.channel === 'SMS' ? 'serviceOptOutSms' : 'serviceOptOutWhatsapp';
  switch (e.keyword) {
    case 'STOP':
      return {
        set: { [flag]: true },
        consentEvents: [
          { channel: e.channel, purpose: 'SERVICE', state: 'WITHDRAWN', source: 'INBOUND_KEYWORD' },
          { channel: e.channel, purpose: 'MARKETING', state: 'WITHDRAWN', source: 'INBOUND_KEYWORD' },
        ],
        autoReply: false,
      };
    case 'START':
      return { set: { [flag]: false }, consentEvents: [{ channel: e.channel, purpose: 'SERVICE', state: 'GRANTED', source: 'INBOUND_KEYWORD' }], autoReply: false };
    case 'HELP':
      return { set: {}, consentEvents: [], autoReply: e.channel === 'SMS' };
  }
}

// ---------- Templates (§6.5) ----------

/** `status:{statusId}` | `quote_ready` | `general_update`. */
export const TemplateKey = z.string().regex(/^(status:[A-Za-z0-9_-]{1,64}|quote_ready|general_update)$/, 'Unknown template');
export type TemplateKey = z.infer<typeof TemplateKey>;
export function statusTemplateKey(statusId: string): string {
  return `status:${statusId}`;
}

/** Template variables (inserted from a menu). Unknown variable / unbalanced braces → 400 TEMPLATE_INVALID. */
export const TEMPLATE_VARIABLES = [
  'customer.firstName',
  'ticket.number',
  'ticket.dueDate',
  'device.name',
  'status.name',
  'quote.total',
  'links.approval',
  'links.status',
  'shop.name',
  'shop.phone',
  'shop.hoursToday',
] as const;
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];
export const TEMPLATE_VARIABLE_INFO: Record<TemplateVariable, { label: string; fallback: string; example: string }> = {
  'customer.firstName': { label: 'Customer first name', fallback: 'there', example: 'Ali' },
  'ticket.number': { label: 'Ticket number', fallback: '', example: 'T-1042' },
  'ticket.dueDate': { label: 'Due date', fallback: '', example: '12/12/2026' },
  'device.name': { label: 'Device', fallback: 'device', example: 'Apple iPhone 13' },
  'status.name': { label: 'Status', fallback: '', example: 'Ready for pickup' },
  'quote.total': { label: 'Quote total', fallback: '', example: '$141.53' },
  'links.approval': { label: 'Quote approval link', fallback: '', example: 'https://app.repairos.com/s/abc…#quote' },
  'links.status': { label: 'Status page link', fallback: '', example: 'https://app.repairos.com/s/abc…' },
  'shop.name': { label: 'Shop name', fallback: '', example: 'FixIt' },
  'shop.phone': { label: 'Shop phone', fallback: '', example: '0300 1234567' },
  'shop.hoursToday': { label: "Today's hours", fallback: 'closed today', example: '9:00–18:00' },
};
/** `links.approval` is only allowed in the Quote ready template. */
export function variablesAllowedIn(key: string): readonly TemplateVariable[] {
  return key === 'quote_ready' ? TEMPLATE_VARIABLES : TEMPLATE_VARIABLES.filter((v) => v !== 'links.approval');
}

/** Body limits per channel (raw template text); SMS additionally ≤ 4 segments RENDERED. */
export const TEMPLATE_BODY_MAX: Record<MessageChannel, number> = { SMS: 640, WHATSAPP: 1024, EMAIL: 5000 };
export const TEMPLATE_SUBJECT_MAX = 120;

/** Seeded defaults (English). Custom statuses get `GENERIC_STATUS_TEMPLATE`. */
export const GENERIC_STATUS_TEMPLATE = 'Hi {{customer.firstName}}, your {{device.name}} repair ({{ticket.number}}) is now: {{status.name}}. {{links.status}}';
export const DEFAULT_TEMPLATE_BODIES = {
  received: 'Hi {{customer.firstName}}, {{shop.name}} has received your {{device.name}} (ticket {{ticket.number}}). Track it: {{links.status}}',
  awaitingApproval: 'Hi {{customer.firstName}}, your {{device.name}} ({{ticket.number}}) needs your approval to continue. {{links.status}}',
  readyForPickup: 'Hi {{customer.firstName}}, your {{device.name}} ({{ticket.number}}) is ready for pickup at {{shop.name}}. Today: {{shop.hoursToday}}. {{links.status}}',
  unrepairable: "Hi {{customer.firstName}}, we couldn't repair your {{device.name}} ({{ticket.number}}). Please call {{shop.name}} on {{shop.phone}}. {{links.status}}",
  quote_ready: 'Hi {{customer.firstName}}, your quote for {{device.name}} ({{ticket.number}}) is {{quote.total}}. Approve or decline: {{links.approval}}',
  general_update: 'Hi {{customer.firstName}}, an update on your {{device.name}} ({{ticket.number}}) from {{shop.name}}: {{links.status}}',
} as const;
export const DEFAULT_EMAIL_SUBJECT = '{{shop.name}}: update on your {{device.name}} ({{ticket.number}})';

/** RepairOS's fixed Meta UTILITY template library for WhatsApp API mode (B23). */
export const WHATSAPP_LIBRARY_TEMPLATES = [
  'repair_received',
  'repair_status_update',
  'repair_ready_for_pickup',
  'repair_quote_ready',
  'repair_unrepairable',
  'repair_general_update',
] as const;
export const WhatsappLibraryTemplate = z.enum(WHATSAPP_LIBRARY_TEMPLATES);
export type WhatsappLibraryTemplate = z.infer<typeof WhatsappLibraryTemplate>;
export const WhatsappTemplateState = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'PAUSED']);
export type WhatsappTemplateState = z.infer<typeof WhatsappTemplateState>;

export const NotificationTemplate = z.object({
  key: z.string(),
  /** "Received", "Quote ready", "General update". */
  name: z.string(),
  statusId: z.string().nullable(),
  channel: MessageChannel,
  subject: z.string().nullable(),
  body: z.string(),
  /** WhatsApp: mapped library template + its approval state for this shop (API mode). */
  whatsappTemplate: z.object({ name: WhatsappLibraryTemplate, state: WhatsappTemplateState.nullable(), bodyText: z.string() }).nullable(),
  isDefault: z.boolean(),
  updatedBy: UserRef.nullable(),
  updatedAt: IsoDateTime,
});
export type NotificationTemplate = z.infer<typeof NotificationTemplate>;

/**
 * GET /api/notification-templates · permission `notifications.manage` → 200 `{ items: NotificationTemplate[] }`:
 * every status with `notifyCustomer` on, plus `quote_ready` and `general_update`, × SMS / WHATSAPP / EMAIL.
 */
export const NotificationTemplateListResponse = z.object({ items: z.array(NotificationTemplate), variables: z.array(z.string()) });
export type NotificationTemplateListResponse = z.infer<typeof NotificationTemplateListResponse>;

/**
 * PUT /api/notification-templates/:key/:channel · permission `notifications.manage` → 200 `NotificationTemplate`.
 * Validated by `@repairos/messaging` (unknown variable, unbalanced braces, `links.approval` outside quote_ready →
 * 400 TEMPLATE_INVALID `{position, reason}`); SMS rendered with the sample ticket must be ≤ 4 segments (400
 * MESSAGE_TOO_LONG); subject required for EMAIL. Audits `notification_template.updated` (key, channel; never the body).
 * POST /api/notification-templates/:key/:channel/reset · same permission, no body → 200 the seeded default
 * (audited with `reset: true`). Errors: 400, 404 (unknown key / status without notifyCustomer).
 */
export const UpdateNotificationTemplateInput = z
  .object({
    subject: z.string().trim().max(TEMPLATE_SUBJECT_MAX).nullish().transform((v) => v || null),
    body: z.string().trim().min(1, 'Write a message').max(TEMPLATE_BODY_MAX.EMAIL),
    whatsappTemplateName: WhatsappLibraryTemplate.nullish().transform((v) => v ?? null),
  })
  .strict();
export type UpdateNotificationTemplateInput = z.input<typeof UpdateNotificationTemplateInput>;

/**
 * POST /api/notification-templates/preview · permission `notifications.manage` or `tickets.edit` → 200
 * `TemplatePreview`. Renders `body` (unsaved editor text) or the saved `key` template for `channel` with a sample ticket
 * or `ticketId`, in the shop's locale, at the server's now. Counts the RENDERED text (links included, US first-SMS
 * STOP notice included when it would apply) with `countSmsSegments` from `@repairos/messaging`.
 * Errors: 400 TEMPLATE_INVALID, 404 (ticket).
 */
export const TemplatePreviewInput = z
  .object({
    key: TemplateKey.optional(),
    body: z.string().max(TEMPLATE_BODY_MAX.EMAIL).optional(),
    subject: z.string().max(TEMPLATE_SUBJECT_MAX).optional(),
    channel: MessageChannel,
    ticketId: IdParam.optional(),
  })
  .strict()
  .refine((v) => !!v.key || v.body !== undefined, 'Give a template key or a body');
export type TemplatePreviewInput = z.infer<typeof TemplatePreviewInput>;

export const SmsEncoding = z.enum(['GSM7', 'UCS2']);
export type SmsEncoding = z.infer<typeof SmsEncoding>;

/**
 * SMS counts of the RENDERED text (§6.5.5, R10), computed by the API with `countSmsSegments` from
 * `@repairos/messaging`; the props of the web's `SmsSegmentIndicator`. Also on Send update / Send quote previews.
 * `segments`, `encoding`, `characters` are always present; the rest when the counter provides them.
 */
export const SmsCount = z.object({
  segments: z.number().int().min(0),
  encoding: SmsEncoding,
  characters: z.number().int().min(0),
  /** 160/153 (GSM-7) or 70/67 (UCS-2) per part. */
  perSegment: z.number().int().optional(),
  /** Characters forcing UCS-2 (index in the rendered text); `replacement` for Latin look-alikes ("’" → "'"). */
  unicodeCharacters: z.array(z.object({ char: z.string(), index: z.number().int(), replacement: z.string().nullable() })).optional(),
  /** > 2 segments: warning; > 4: can't save (`SMS_SEGMENT_WARNING`, `SMS_MAX_SEGMENTS`). */
  overWarning: z.boolean().optional(),
  overMax: z.boolean().optional(),
});
export type SmsCount = z.infer<typeof SmsCount>;

export const TemplatePreview = z.object({
  channel: MessageChannel,
  subject: z.string().nullable(),
  text: z.string(),
  /** null for WhatsApp/email. */
  sms: SmsCount.nullable(),
  /** US first-SMS " Reply STOP to opt out." was appended. */
  stopNoticeAppended: z.boolean(),
  /** WhatsApp API outside the window: the approved template text that will be sent instead. */
  whatsappApprovedText: z.string().nullable(),
  ticketNumberLabel: z.string().nullable(),
});
export type TemplatePreview = z.infer<typeof TemplatePreview>;

// ---------- Messages ----------

/** A message on the ticket timeline / log, rendering its CURRENT status (§6.6.2). Addresses masked for display. */
export const TicketMessage = z.object({
  id: z.string(),
  ticketId: z.string().nullable(),
  customerId: z.string().nullable(),
  direction: MessageDirection,
  channel: MessageChannel,
  trigger: MessageTrigger.nullable(),
  templateKey: z.string().nullable(),
  /** Name of the template ("Ready for pickup", "Custom message"). */
  templateName: z.string().nullable(),
  /** Masked "0300 •••4567" / "a•••@gmail.com"; "[erased]" after erase. */
  toDisplay: z.string().nullable(),
  fromDisplay: z.string().nullable(),
  /** Rendered text actually sent (or planned preview); "[erased]" after erase. */
  body: z.string().nullable(),
  subject: z.string().nullable(),
  segments: z.number().int().nullable(),
  encoding: SmsEncoding.nullable(),
  status: MessageStatus,
  skipReason: MessageSkipReason.nullable(),
  /** BLOCKED: the exclusions (`blockedReasonText`). */
  blockedReasons: z.array(z.object({ channel: MessageChannel, reason: ChannelExclusionReason })),
  scheduledFor: IsoDateTime.nullable(),
  /** Provider error in plain words ("Number can't receive SMS"). */
  error: z.object({ code: z.string().nullable(), message: z.string() }).nullable(),
  fallbackOfMessageId: z.string().nullable(),
  quietHoursOverride: z.boolean(),
  overQuota: z.boolean(),
  /** Click-to-chat (TO_SEND): `whatsappClickToChatUrl` / `smsAppUrl`; null otherwise. */
  manualSendUrl: z.string().nullable(),
  /** Inbound only: customer sent media ("view it in WhatsApp"); matched by phone shared with n other customers. */
  hasMedia: z.boolean(),
  sharedNumberCustomerCount: z.number().int().min(0),
  sentBy: UserRef.nullable(),
  createdAt: IsoDateTime,
  sentAt: IsoDateTime.nullable(),
  deliveredAt: IsoDateTime.nullable(),
  failedAt: IsoDateTime.nullable(),
  /** Viewer may Retry / Send another way / Mark sent / Dismiss. */
  actions: z.array(z.enum(['RETRY', 'SEND_ANOTHER_WAY', 'MARK_SENT', 'DISMISS'])),
});
export type TicketMessage = z.infer<typeof TicketMessage>;

/** "0300 •••4567": keep the first 4 and last 4 of the national form; email "a•••@gmail.com". */
export function maskAddress(display: string): string {
  if (display.includes('@')) {
    const [local = '', domain = ''] = display.split('@');
    return `${local.slice(0, 1)}•••@${domain}`;
  }
  const digits = display.replace(/\D/g, '');
  if (digits.length <= 8) return `•••${digits.slice(-4)}`;
  return `${display.slice(0, 4).trim()} •••${digits.slice(-4)}`;
}

/**
 * GET /api/tickets/:id/messages · permission `tickets.view` → 200 `{ items: TicketMessage[] }` (oldest → newest;
 * inbound included). Opening the ticket's messages clears "New reply" (`hasUnreadReply`).
 */
export const TicketMessageListResponse = z.object({ items: z.array(TicketMessage) });
export type TicketMessageListResponse = z.infer<typeof TicketMessageListResponse>;

/**
 * POST /api/tickets/:id/messages · permission `tickets.edit` → 201 `TicketMessage` (NT2 "Send update").
 * Template (`templateKey`: the current status template, `quote_ready`, `general_update`) or `customBody` (≤ 640).
 * `channel` default = first of `pickChannels` (manual, content template/custom). Manual sends ignore the per-ticket
 * automatic limit and mute, but respect opt-outs, quota (`chargeSmsSegments`) and quiet hours (`sendAt`; default
 * `quiet_end`). WhatsApp API outside the window with a custom body → 409 OUTSIDE_WHATSAPP_WINDOW (dialog offers
 * "Send with template 'General update'"). Timeline `message_sent`. Rate limit 30/min per user.
 * Errors: 400 (MESSAGE_TOO_LONG > 4 SMS segments), 403, 404, 409 CHANNEL_NOT_AVAILABLE / CUSTOMER_OPTED_OUT /
 * NO_CONTACT_ADDRESS / OUTSIDE_WHATSAPP_WINDOW / SMS_QUOTA_EXCEEDED, 429 RATE_LIMITED.
 */
export const SendTicketMessageInput = z
  .object({
    templateKey: TemplateKey.optional(),
    customBody: z.string().trim().min(1, 'Write a message').max(CUSTOM_MESSAGE_MAX_CHARS, `Use ${CUSTOM_MESSAGE_MAX_CHARS} characters or fewer`).optional(),
    channel: MessageChannel.optional(),
    sendAt: z.enum(['now', 'quiet_end']).default('quiet_end'),
  })
  .strict()
  .refine((v) => !!v.templateKey !== !!v.customBody, 'Choose a template or write a custom message');
export type SendTicketMessageInput = z.input<typeof SendTicketMessageInput>;

/**
 * GET /api/tickets/:id/messages/compose?templateKey=&channel= · permission `tickets.edit` → 200 `ComposeContext`:
 * what the Send update dialog needs: channels (usable + disabled with reasons), preview of the chosen template,
 * quiet-hours state, quota state.
 */
export const ComposeQuery = z.object({ templateKey: TemplateKey.optional(), channel: MessageChannel.optional() });
export type ComposeQuery = z.infer<typeof ComposeQuery>;

export const ComposeContext = z.object({
  templates: z.array(z.object({ key: z.string(), name: z.string() })),
  /** `pickChannels` result for the dialog (screen spec §15.5): usable channels in order… */
  channels: z.array(
    z.object({
      channel: MessageChannel,
      /** Masked ("0300 •••4567", "a•••@gmail.com"). */
      address: z.string(),
      isPreferred: z.boolean(),
      delivery: z.enum(['AUTOMATIC', 'MANUAL']),
      useApprovedTemplate: z.boolean(),
      overQuota: z.boolean(),
    }),
  ),
  /** …and the disabled ones with why (`CHANNEL_EXCLUSION_LABELS`). */
  excluded: z.array(z.object({ channel: MessageChannel, reasonCode: ChannelExclusionReason, reasonText: z.string() })),
  defaultChannel: MessageChannel.nullable(),
  preview: TemplatePreview.nullable(),
  quietHours: z.object({ active: z.boolean(), endsAt: IsoDateTime.nullable() }),
  smsQuota: z.object({ level: SmsQuotaLevel, remaining: z.number().int(), overflowRemaining: z.number().int() }),
  /** Manual "Open SMS app" fallback (PK): `smsAppUrl` with the rendered text, or null. */
  smsAppUrl: z.string().nullable(),
  prefersCall: z.boolean(),
  muted: z.boolean(),
});
export type ComposeContext = z.infer<typeof ComposeContext>;

/**
 * POST /api/messages/:id/retry · permission `tickets.edit` → 201 `TicketMessage` (a NEW message; FAILED/UNDELIVERED/
 * BLOCKED only; `channel` omitted = same channel, else "Send another way" sets `fallbackOfMessageId`).
 * POST /api/messages/:id/mark-sent · permission `tickets.edit` → 200 `TicketMessage` (TO_SEND → SENT_MANUALLY, when
 * the click-to-chat link was opened). POST /api/messages/:id/dismiss → 200 (TO_SEND → SKIPPED DISMISSED).
 * Errors: 404, 409 MESSAGE_NOT_ACTIONABLE (`{action}`), plus send errors for retry.
 */
export const RetryMessageInput = z.object({ channel: MessageChannel.optional() }).strict();
export type RetryMessageInput = z.infer<typeof RetryMessageInput>;

/**
 * GET /api/messages/to-send · permission `tickets.view` → 200 `{ items: ToSendItem[] }`: dashboard "Updates to send"
 * (TO_SEND click-to-chat/SMS-app tasks, oldest first, expiring 24 h after creation) and `repliesCount` ("Replies (n)":
 * tickets with an unread reply).
 */
export const ToSendItem = z.object({
  message: TicketMessage,
  ticket: z.object({ id: z.string(), numberLabel: z.string() }),
  customerDisplayName: z.string(),
  expiresAt: IsoDateTime,
});
export type ToSendItem = z.infer<typeof ToSendItem>;
export const ToSendResponse = z.object({ items: z.array(ToSendItem), repliesCount: z.number().int().min(0) });
export type ToSendResponse = z.infer<typeof ToSendResponse>;

/**
 * GET /api/messages?status&channel&direction&from&to&cursor&limit · permission `notifications.manage` → 200
 * `MessageLogResponse` (shop-wide log, newest first; `from`/`to` shop-local dates).
 */
export const MessageLogQuery = z.object({
  status: MessageStatus.optional(),
  channel: MessageChannel.optional(),
  direction: MessageDirection.optional(),
  from: LocalDate.optional(),
  to: LocalDate.optional(),
  cursor: CursorQuery,
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type MessageLogQuery = z.infer<typeof MessageLogQuery>;
export const MessageLogResponse = z.object({
  items: z.array(TicketMessage.extend({ ticket: z.object({ id: z.string(), numberLabel: z.string() }).nullable() })),
  nextCursor: z.string().nullable(),
  /** Sprint 6 (G17): anything exists in this shop, ignoring filters — tells "nothing yet" from "no results". */
  hasAny: z.boolean().optional(),
});
export type MessageLogResponse = z.infer<typeof MessageLogResponse>;

/**
 * GET /api/messages/unmatched?cursor · permission `notifications.manage` → 200 `MessageLogResponse` (inbound
 * messages from unknown numbers, kept 90 days; `fromDisplay` unmasked for O/M).
 * POST /api/messages/:id/link · body `{ ticketId }` · permission `notifications.manage` → 200 `TicketMessage`
 * (attached to the ticket: timeline `message_received`, "New reply" badge). POST /api/messages/:id/dismiss also
 * dismisses an unmatched message. Errors: 404, 409 MESSAGE_NOT_ACTIONABLE (already linked).
 */
export const LinkMessageInput = z.object({ ticketId: IdParam }).strict();
export type LinkMessageInput = z.infer<typeof LinkMessageInput>;

/**
 * PATCH /api/tickets/:id/notifications · body `{ muted }` · permission `tickets.edit` → 200 `{ muted }` (NT3).
 * Muted tickets plan no automatic messages; manual sends still work. Allowed on closed tickets. Not on the timeline.
 */
export const TicketNotificationsInput = z.object({ muted: z.boolean() }).strict();
export type TicketNotificationsInput = z.infer<typeof TicketNotificationsInput>;

// ---------- Settings → Notifications ----------

export const MessagingSettings = z.object({
  autoUpdatesEnabled: z.boolean(),
  quietHoursEnabled: z.boolean(),
  quietStart: QuietTime,
  quietEnd: QuietTime,
  smsMonthlyAllowance: z.number().int().min(0),
  smsOverflowAllowance: z.number().int().min(0),
  replyToEmail: z.string().nullable(),
  whatsappMode: WhatsappMode,
  version: RecordVersion,
  updatedAt: IsoDateTime,
});
export type MessagingSettings = z.infer<typeof MessagingSettings>;

/**
 * GET /api/shop/messaging-settings · permission `notifications.manage` → 200 `MessagingSettings`.
 * PATCH /api/shop/messaging-settings · same permission → 200 `MessagingSettings`. Partial + `version`. Allowances are
 * NOT editable here (configuration/billing). `whatsappMode: 'API'` requires an ACTIVE WhatsApp account (409
 * CHANNEL_NOT_AVAILABLE). Audits `shop.messaging_settings_updated`.
 */
export const UpdateMessagingSettingsInput = z
  .object({
    version: RecordVersion,
    autoUpdatesEnabled: z.boolean().optional(),
    quietHoursEnabled: z.boolean().optional(),
    quietStart: QuietTime.optional(),
    quietEnd: QuietTime.optional(),
    replyToEmail: EmailAddress.nullable().optional(),
    whatsappMode: WhatsappMode.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'version'), 'Change at least one setting')
  .refine((v) => !v.quietStart || !v.quietEnd || v.quietStart !== v.quietEnd, { path: ['quietEnd'], message: 'Start and end must differ' });
export type UpdateMessagingSettingsInput = z.input<typeof UpdateMessagingSettingsInput>;

export const MessagingAccount = z.object({
  id: z.string(),
  provider: z.literal('TWILIO'),
  channel: z.enum(['SMS', 'WHATSAPP']),
  status: MessagingAccountStatus,
  /** Display only; never credentials. */
  fromNumber: z.string().nullable(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type MessagingAccount = z.infer<typeof MessagingAccount>;

/**
 * GET /api/shop/messaging-accounts · permission `notifications.manage` → 200 `MessagingAccountsResponse` (channel
 * status for Settings → Notifications → Channels; email is always ACTIVE via the shared provider).
 * POST /api/shop/messaging-accounts/request · same permission → 201 `MessagingAccount` (PENDING; assisted setup by
 * RepairOS staff; buying numbers / registering senders needs product-owner approval, B24). SMS for PK → 409
 * CHANNEL_NOT_AVAILABLE (B21). An existing PENDING/ACTIVE request for the channel → 409 CONFLICT.
 */
export const MessagingAccountsResponse = z.object({
  items: z.array(MessagingAccount),
  email: z.object({ status: z.literal('ACTIVE'), fromName: z.string(), replyTo: z.string().nullable() }),
  smsOffered: z.boolean(),
});
export type MessagingAccountsResponse = z.infer<typeof MessagingAccountsResponse>;

export const RequestMessagingAccountInput = z
  .object({
    channel: z.enum(['SMS', 'WHATSAPP']),
    businessDetails: z
      .object({
        legalName: z.string().trim().min(1).max(120),
        website: z.string().trim().url().max(200).nullish().transform((v) => v ?? null),
        contactName: z.string().trim().min(1).max(80),
        contactEmail: EmailAddress,
        /** WhatsApp: the shop's own number to register (E.164). */
        whatsappNumber: z.string().trim().max(20).nullish().transform((v) => v ?? null),
        /** US toll-free verification: expected monthly volume and use case. */
        monthlyVolume: z.number().int().min(0).max(100_000).nullish().transform((v) => v ?? null),
        notes: z.string().trim().max(500).nullish().transform((v) => v ?? null),
      })
      .strict(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.channel === 'WHATSAPP' && !v.businessDetails.whatsappNumber) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['businessDetails', 'whatsappNumber'], message: 'Enter the WhatsApp number to connect' });
    }
  });
export type RequestMessagingAccountInput = z.input<typeof RequestMessagingAccountInput>;

/**
 * GET /api/shop/sms-usage?month=YYYY-MM (default: current month, shop tz) · permission `notifications.manage` → 200
 * `SmsUsageResponse`. WhatsApp and email counts are informational (not limited).
 */
export const SmsUsageQuery = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM').optional() });
export type SmsUsageQuery = z.infer<typeof SmsUsageQuery>;

export const SmsUsageResponse = z.object({
  month: z.string(),
  allowance: z.number().int(),
  used: z.number().int(),
  overflowAllowance: z.number().int(),
  overflowUsed: z.number().int(),
  level: SmsQuotaLevel,
  percentUsed: z.number().int(),
  byDay: z.array(z.object({ date: LocalDate, segments: z.number().int() })),
  topTickets: z.array(z.object({ ticket: z.object({ id: z.string(), numberLabel: z.string() }), segments: z.number().int() })).max(10),
  whatsappCount: z.number().int(),
  emailCount: z.number().int(),
  /** First day of next month, shop tz (reset). */
  resetsAt: IsoDateTime,
});
export type SmsUsageResponse = z.infer<typeof SmsUsageResponse>;

/**
 * GET /api/tickets/:id/quote/send-preview?channel= · permission `tickets.edit` → 200 `QuoteSendPreview` (QA1.1 Send
 * quote dialog): current lines and totals, validity date, channels and the rendered "Quote ready" message for the
 * chosen/default channel. `canSend` false with `blockedBy` QUOTE_EMPTY (offer "Turn estimate into a line" when
 * `source = estimate`). Errors: 404, 409 TICKET_CLOSED.
 */
export const QuoteSendPreview = z.object({
  itemsVersion: RecordVersion,
  source: QuoteSource,
  lines: z.array(QuoteLineSnapshot),
  totals: QuoteTotals,
  validUntil: IsoDateTime,
  compose: ComposeContext,
  canSend: z.boolean(),
  blockedBy: z.enum(['QUOTE_EMPTY']).nullable(),
});
export type QuoteSendPreview = z.infer<typeof QuoteSendPreview>;

/**
 * GET /api/customers/:id/update-channel · permission `tickets.create` → 200 `CustomerUpdateChannel` (NT3 check-in
 * hint "Updates will go by WhatsApp to 0300 1234567" + "Don't send updates"). Automatic purpose, template content,
 * current quota. `channel` null → `blockedText`. Errors: 404.
 */
export const CustomerUpdateChannel = z.object({
  autoUpdatesEnabled: z.boolean(),
  channel: MessageChannel.nullable(),
  delivery: z.enum(['AUTOMATIC', 'MANUAL']).nullable(),
  toDisplay: z.string().nullable(),
  prefersCall: z.boolean(),
  blockedText: z.string().nullable(),
});
export type CustomerUpdateChannel = z.infer<typeof CustomerUpdateChannel>;

export const MESSAGING_PATHS = {
  customerUpdateChannel: '/api/customers/:id/update-channel',
  settings: '/api/shop/messaging-settings',
  accounts: '/api/shop/messaging-accounts',
  accountRequest: '/api/shop/messaging-accounts/request',
  templates: '/api/notification-templates',
  template: '/api/notification-templates/:key/:channel',
  templateReset: '/api/notification-templates/:key/:channel/reset',
  templatePreview: '/api/notification-templates/preview',
  ticketMessages: '/api/tickets/:id/messages',
  ticketCompose: '/api/tickets/:id/messages/compose',
  ticketNotifications: '/api/tickets/:id/notifications',
  retry: '/api/messages/:id/retry',
  markSent: '/api/messages/:id/mark-sent',
  dismiss: '/api/messages/:id/dismiss',
  link: '/api/messages/:id/link',
  toSend: '/api/messages/to-send',
  log: '/api/messages',
  unmatched: '/api/messages/unmatched',
  smsUsage: '/api/shop/sms-usage',
} as const;

/** Worker queues added in Sprint 3 (§6.13). */
export const SPRINT3_QUEUES = [
  'messages',
  'message-scheduler',
  'whatsapp-template-sync',
  'storage-tmp-purge',
  'attachment-file-delete',
  'webhook-event-purge',
] as const;
