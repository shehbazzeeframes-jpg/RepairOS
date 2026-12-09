import { describe, expect, it } from 'vitest';
import {
  type ChannelContext,
  type ChannelCustomer,
  type ChannelShop,
  AppendConsentsInput,
  RequestMessagingAccountInput,
  SendTicketMessageInput,
  TemplatePreviewInput,
  UpdateMessagingSettingsInput,
  automaticSendSkipReason,
  blockedReasonText,
  chargeSmsSegments,
  currentConsent,
  isQuietHours,
  maskAddress,
  nextQuietEnd,
  optOutEffects,
  pickChannels,
  sendTiming,
  smsAppUrl,
  smsQuotaState,
  usageMonth,
  variablesAllowedIn,
  whatsappClickToChatUrl,
} from './index';

const customer = (over: Partial<ChannelCustomer> = {}): ChannelCustomer => ({
  erased: false,
  preferredChannel: null,
  phones: [{ e164: '+14155550123', label: 'MOBILE', isPrimary: true }],
  whatsappE164: '+14155550123',
  email: 'ali@example.com',
  emailBouncedAt: null,
  serviceOptOutSms: false,
  serviceOptOutEmail: false,
  serviceOptOutWhatsapp: false,
  ...over,
});
const US_SHOP: ChannelShop = { country: 'US', smsAccount: 'ACTIVE', whatsappMode: 'OFF', whatsappAccount: null };
const PK_SHOP: ChannelShop = { country: 'PK', smsAccount: null, whatsappMode: 'CLICK_TO_CHAT', whatsappAccount: null };
const AUTO: ChannelContext = { purpose: 'automatic', content: 'template', smsQuota: 'OK', whatsappWindowOpen: false, whatsappTemplateApproved: true };
const pk = (over: Partial<ChannelCustomer> = {}) =>
  customer({ phones: [{ e164: '+923001234567', label: 'MOBILE', isPrimary: true }], whatsappE164: '+923001234567', ...over });
const order = (p: ReturnType<typeof pickChannels>) => p.usable.map((u) => u.channel);
const reasons = (p: ReturnType<typeof pickChannels>) => Object.fromEntries(p.excluded.map((e) => [e.channel, e.reason]));

describe('pickChannels (§6.3, B25, B26)', () => {
  it('US/UK order: SMS → Email → WhatsApp; PK: WhatsApp → Email → SMS', () => {
    expect(order(pickChannels(customer(), US_SHOP, AUTO))).toEqual(['SMS', 'EMAIL']);
    expect(reasons(pickChannels(customer(), US_SHOP, AUTO))).toEqual({ WHATSAPP: 'CHANNEL_OFF' });
    const p = pickChannels(pk(), PK_SHOP, AUTO);
    expect(order(p)).toEqual(['WHATSAPP', 'EMAIL']);
    expect(reasons(p)).toEqual({ SMS: 'SMS_NOT_OFFERED' });
  });
  it('preferred channel goes first; Phone call uses the country order', () => {
    expect(order(pickChannels(customer({ preferredChannel: 'EMAIL' }), US_SHOP, AUTO))).toEqual(['EMAIL', 'SMS']);
    const call = pickChannels(customer({ preferredChannel: 'CALL' }), US_SHOP, AUTO);
    expect(order(call)).toEqual(['SMS', 'EMAIL']);
    expect(call.prefersCall).toBe(true);
    // PK customer prefers SMS (not offered): falls back to WhatsApp/email
    expect(order(pickChannels(pk({ preferredChannel: 'SMS' }), PK_SHOP, AUTO))).toEqual(['WHATSAPP', 'EMAIL']);
  });
  it('opt-outs remove a channel', () => {
    const p = pickChannels(customer({ serviceOptOutSms: true }), US_SHOP, AUTO);
    expect(order(p)).toEqual(['EMAIL']);
    expect(reasons(p).SMS).toBe('OPTED_OUT');
    expect(reasons(pickChannels(pk({ serviceOptOutWhatsapp: true }), PK_SHOP, AUTO)).WHATSAPP).toBe('OPTED_OUT');
    expect(reasons(pickChannels(customer({ serviceOptOutEmail: true }), US_SHOP, AUTO)).EMAIL).toBe('OPTED_OUT');
  });
  it('missing or unusable addresses', () => {
    expect(reasons(pickChannels(customer({ phones: [{ e164: '+14155550123', label: 'LANDLINE', isPrimary: true }] }), US_SHOP, AUTO)).SMS).toBe('NO_MOBILE');
    expect(reasons(pickChannels(customer({ phones: [] }), US_SHOP, AUTO)).SMS).toBe('NO_MOBILE');
    expect(reasons(pickChannels(customer({ phones: [{ e164: '+447911123456', label: 'MOBILE', isPrimary: true }] }), US_SHOP, AUTO)).SMS).toBe('INTERNATIONAL_NUMBER');
    expect(reasons(pickChannels(customer({ email: null }), US_SHOP, AUTO)).EMAIL).toBe('NO_EMAIL');
    expect(reasons(pickChannels(customer({ emailBouncedAt: '2026-12-01T00:00:00Z' }), US_SHOP, AUTO)).EMAIL).toBe('EMAIL_BOUNCED');
    expect(reasons(pickChannels(pk({ whatsappE164: null }), PK_SHOP, AUTO)).WHATSAPP).toBe('NO_WHATSAPP_NUMBER');
  });
  it('prefers the primary domestic mobile', () => {
    const c = customer({
      phones: [
        { e164: '+447911123456', label: 'MOBILE', isPrimary: true },
        { e164: '+14155550199', label: 'MOBILE', isPrimary: false },
      ],
    });
    expect(pickChannels(c, US_SHOP, AUTO).usable[0]).toMatchObject({ channel: 'SMS', to: '+14155550199' });
  });
  it('shop channel setup: pending/off accounts excluded', () => {
    expect(reasons(pickChannels(customer(), { ...US_SHOP, smsAccount: 'PENDING' }, AUTO)).SMS).toBe('CHANNEL_PENDING');
    expect(reasons(pickChannels(customer(), { ...US_SHOP, smsAccount: null }, AUTO)).SMS).toBe('CHANNEL_OFF');
    expect(reasons(pickChannels(customer(), { ...US_SHOP, smsAccount: 'SUSPENDED' }, AUTO)).SMS).toBe('CHANNEL_OFF');
  });
  it('erased customer: nothing usable, BLOCKED text', () => {
    const p = pickChannels(customer({ erased: true }), US_SHOP, AUTO);
    expect(p.usable).toEqual([]);
    expect(new Set(Object.values(reasons(p)))).toEqual(new Set(['CUSTOMER_ERASED']));
  });
  it('blocked reason text lists the customer-side reasons', () => {
    const p = pickChannels(customer({ serviceOptOutSms: true, email: null }), US_SHOP, AUTO);
    expect(p.usable).toEqual([]);
    expect(blockedReasonText(p.excluded)).toBe('No way to reach the customer: opted out of SMS, no email');
  });
  it('click-to-chat is a manual task (Mode A)', () => {
    expect(pickChannels(pk(), PK_SHOP, AUTO).usable[0]).toMatchObject({ channel: 'WHATSAPP', delivery: 'MANUAL', to: '+923001234567' });
  });
  it('WhatsApp API: window, templates, custom text (§6.4.2)', () => {
    const api: ChannelShop = { ...PK_SHOP, whatsappMode: 'API', whatsappAccount: 'ACTIVE' };
    expect(pickChannels(pk(), api, AUTO).usable[0]).toMatchObject({ delivery: 'AUTOMATIC', useApprovedTemplate: true });
    expect(pickChannels(pk(), api, { ...AUTO, whatsappWindowOpen: true }).usable[0]).toMatchObject({ useApprovedTemplate: false });
    expect(reasons(pickChannels(pk(), api, { ...AUTO, whatsappTemplateApproved: false })).WHATSAPP).toBe('TEMPLATE_NOT_APPROVED');
    const manualCustom = { ...AUTO, purpose: 'manual' as const, content: 'custom' as const };
    expect(reasons(pickChannels(pk(), api, manualCustom)).WHATSAPP).toBe('OUTSIDE_WHATSAPP_WINDOW');
    expect(pickChannels(pk(), api, { ...manualCustom, whatsappWindowOpen: true }).usable[0]?.channel).toBe('WHATSAPP');
    expect(reasons(pickChannels(pk(), { ...api, whatsappAccount: 'PENDING' }, AUTO)).WHATSAPP).toBe('CHANNEL_PENDING');
  });
  it('quota: automatic SMS falls back at 100%; manual uses the overflow, then stops (B28)', () => {
    expect(order(pickChannels(customer(), US_SHOP, { ...AUTO, smsQuota: 'WARNING' }))).toEqual(['SMS', 'EMAIL']);
    const full = pickChannels(customer(), US_SHOP, { ...AUTO, smsQuota: 'ALLOWANCE_USED_UP' });
    expect(order(full)).toEqual(['EMAIL']);
    expect(reasons(full).SMS).toBe('QUOTA_USED_UP');
    const manual = pickChannels(customer(), US_SHOP, { ...AUTO, purpose: 'manual', smsQuota: 'ALLOWANCE_USED_UP' });
    expect(manual.usable[0]).toMatchObject({ channel: 'SMS', overQuota: true });
    expect(reasons(pickChannels(customer(), US_SHOP, { ...AUTO, purpose: 'manual', smsQuota: 'OVERFLOW_USED_UP' })).SMS).toBe('QUOTA_USED_UP');
  });
});

describe('quiet hours (§6.8, DST-safe)', () => {
  const q = { enabled: true, start: '21:00', end: '08:00' };
  it('window wraps midnight in the shop zone', () => {
    const tz = 'Europe/London';
    expect(isQuietHours(new Date('2026-07-01T20:00:00Z'), tz, q)).toBe(true); // 21:00 BST
    expect(isQuietHours(new Date('2026-07-01T19:59:00Z'), tz, q)).toBe(false);
    expect(isQuietHours(new Date('2026-07-01T06:59:00Z'), tz, q)).toBe(true); // 07:59 BST
    expect(isQuietHours(new Date('2026-07-01T07:00:00Z'), tz, q)).toBe(false);
    expect(isQuietHours(new Date('2026-07-01T23:00:00Z'), tz, { ...q, enabled: false })).toBe(false);
    expect(isQuietHours(new Date('2026-07-01T12:00:00Z'), tz, { enabled: true, start: '12:00', end: '14:00' })).toBe(true); // 13:00 BST;
  });
  it('next end across spring-forward and fall-back', () => {
    // London spring forward 29 Mar 2026: 08:00 BST = 07:00Z
    expect(nextQuietEnd(new Date('2026-03-28T22:00:00Z'), 'Europe/London', q).toISOString()).toBe('2026-03-29T07:00:00.000Z');
    // London fall back 25 Oct 2026: 08:00 GMT = 08:00Z
    expect(nextQuietEnd(new Date('2026-10-24T21:30:00Z'), 'Europe/London', q).toISOString()).toBe('2026-10-25T08:00:00.000Z');
    // New York spring forward 8 Mar 2026: 08:00 EDT = 12:00Z (asked at 22:00 EST on 7 Mar)
    expect(nextQuietEnd(new Date('2026-03-08T03:00:00Z'), 'America/New_York', q).toISOString()).toBe('2026-03-08T12:00:00.000Z');
    // after midnight local: same day's end
    expect(nextQuietEnd(new Date('2026-12-09T23:30:00Z'), 'Asia/Karachi', q).toISOString()).toBe('2026-12-10T03:00:00.000Z');
    // end time inside the DST gap moves to the later valid instant (02:30 → 03:30 EDT)
    expect(nextQuietEnd(new Date('2026-03-08T05:00:00Z'), 'America/New_York', { end: '02:30' }).toISOString()).toBe('2026-03-08T07:30:00.000Z');
  });
});

describe('sendTiming (60 s grace, quiet hours, overrides)', () => {
  const base = { timeZone: 'Europe/London', quiet: { enabled: true, start: '21:00', end: '08:00' } };
  const day = new Date('2026-07-01T12:00:00Z');
  const night = new Date('2026-07-01T22:00:00Z');
  it('status messages wait 60 s after being planned', () => {
    expect(sendTiming({ ...base, now: day, plannedAt: day, channel: 'SMS', delivery: 'AUTOMATIC', trigger: 'STATUS' })).toEqual({
      action: 'wait',
      status: 'PLANNED',
      until: new Date('2026-07-01T12:01:00Z'),
    });
    expect(sendTiming({ ...base, now: new Date('2026-07-01T12:01:00Z'), plannedAt: day, channel: 'SMS', delivery: 'AUTOMATIC', trigger: 'STATUS' })).toEqual({
      action: 'send',
      quietHoursOverride: false,
    });
  });
  it('automatic SMS at night is scheduled for 08:00; email and click-to-chat are not', () => {
    const plannedAt = new Date(night.getTime() - 120_000);
    expect(sendTiming({ ...base, now: night, plannedAt, channel: 'SMS', delivery: 'AUTOMATIC', trigger: 'STATUS' })).toEqual({
      action: 'wait',
      status: 'SCHEDULED',
      until: new Date('2026-07-02T07:00:00Z'),
    });
    expect(sendTiming({ ...base, now: night, plannedAt, channel: 'EMAIL', delivery: 'AUTOMATIC', trigger: 'STATUS' }).action).toBe('send');
    expect(sendTiming({ ...base, now: night, plannedAt, channel: 'WHATSAPP', delivery: 'MANUAL', trigger: 'STATUS' }).action).toBe('send');
  });
  it('manual and quote sends: default wait, "Send now anyway" overrides; no grace delay', () => {
    expect(sendTiming({ ...base, now: night, channel: 'SMS', delivery: 'AUTOMATIC', trigger: 'MANUAL', sendAt: 'quiet_end' }).action).toBe('wait');
    expect(sendTiming({ ...base, now: night, channel: 'SMS', delivery: 'AUTOMATIC', trigger: 'MANUAL', sendAt: 'now' })).toEqual({ action: 'send', quietHoursOverride: true });
    expect(sendTiming({ ...base, now: night, channel: 'WHATSAPP', delivery: 'AUTOMATIC', trigger: 'QUOTE', sendAt: 'now' })).toEqual({ action: 'send', quietHoursOverride: true });
    expect(sendTiming({ ...base, now: day, channel: 'SMS', delivery: 'AUTOMATIC', trigger: 'MANUAL' })).toEqual({ action: 'send', quietHoursOverride: false });
  });
});

describe('automaticSendSkipReason (§6.2.3 re-check)', () => {
  const ok = {
    messageStatusId: 'ready',
    messageStatusIsClosed: false,
    ticket: { statusId: 'ready', closed: false, muted: false },
    customerErased: false,
    autoUpdatesEnabled: true,
    sentTodayForTicket: 0,
    sentThisHourForShop: 0,
  };
  it('proceeds when nothing changed', () => expect(automaticSendSkipReason(ok)).toBeNull());
  it('skips with the right reason', () => {
    expect(automaticSendSkipReason({ ...ok, ticket: { ...ok.ticket, statusId: 'received' } })).toBe('STATUS_CHANGED');
    expect(automaticSendSkipReason({ ...ok, ticket: { ...ok.ticket, closed: true } })).toBe('TICKET_CLOSED');
    expect(automaticSendSkipReason({ ...ok, messageStatusIsClosed: true, ticket: { ...ok.ticket, closed: true } })).toBeNull();
    expect(automaticSendSkipReason({ ...ok, customerErased: true })).toBe('CUSTOMER_ERASED');
    expect(automaticSendSkipReason({ ...ok, ticket: { ...ok.ticket, muted: true } })).toBe('MUTED');
    expect(automaticSendSkipReason({ ...ok, autoUpdatesEnabled: false })).toBe('AUTO_UPDATES_OFF');
    expect(automaticSendSkipReason({ ...ok, sentTodayForTicket: 5 })).toBe('LIMIT_TICKET_DAY');
    expect(automaticSendSkipReason({ ...ok, sentThisHourForShop: 500 })).toBe('LIMIT_SHOP_HOUR');
  });
});

describe('SMS quota (B28)', () => {
  const u = (used: number, overflowUsed = 0) => ({ used, overflowUsed, allowance: 300, overflowAllowance: 50 });
  it('levels: 80% warning, 100% allowance used, overflow used', () => {
    expect(smsQuotaState(u(239)).level).toBe('OK');
    expect(smsQuotaState(u(240))).toMatchObject({ level: 'WARNING', percentUsed: 80, remaining: 60 });
    expect(smsQuotaState(u(300))).toMatchObject({ level: 'ALLOWANCE_USED_UP', remaining: 0, overflowRemaining: 50 });
    expect(smsQuotaState(u(300, 50)).level).toBe('OVERFLOW_USED_UP');
    expect(smsQuotaState({ used: 0, overflowUsed: 0, allowance: 50, overflowAllowance: 50 }).level).toBe('OK');
  });
  it('charging: automatic within allowance only; manual into overflow; HELP replies free', () => {
    expect(chargeSmsSegments(u(298), 2, 'STATUS')).toEqual({ ok: true, fromAllowance: 2, fromOverflow: 0, overQuota: false });
    expect(chargeSmsSegments(u(299), 2, 'STATUS')).toEqual({ ok: false, code: 'SMS_QUOTA_EXCEEDED' });
    expect(chargeSmsSegments(u(299), 2, 'MANUAL')).toEqual({ ok: true, fromAllowance: 1, fromOverflow: 1, overQuota: true });
    expect(chargeSmsSegments(u(300, 49), 2, 'MANUAL')).toEqual({ ok: false, code: 'SMS_QUOTA_EXCEEDED' });
    expect(chargeSmsSegments(u(300, 50), 1, 'KEYWORD_REPLY')).toMatchObject({ ok: true, fromAllowance: 0, fromOverflow: 0 });
  });
  it('usage month is the shop-local calendar month', () => {
    expect(usageMonth(new Date('2026-12-31T20:00:00Z'), 'Asia/Karachi')).toBe('2027-01');
    expect(usageMonth(new Date('2026-12-31T20:00:00Z'), 'America/New_York')).toBe('2026-12');
  });
});

describe('links, masking, templates', () => {
  it('WhatsApp click-to-chat and SMS app links', () => {
    expect(whatsappClickToChatUrl('+923001234567', 'Hi Ali, ready! https://x/s/abc')).toBe(
      'https://wa.me/923001234567?text=Hi%20Ali%2C%20ready!%20https%3A%2F%2Fx%2Fs%2Fabc',
    );
    expect(smsAppUrl('+923001234567', 'Hi & bye')).toBe('sms:+923001234567?&body=Hi%20%26%20bye');
  });
  it('masks addresses for the timeline', () => {
    expect(maskAddress('0300 1234567')).toBe('0300 •••4567');
    expect(maskAddress('ali@example.com')).toBe('a•••@example.com');
    expect(maskAddress('1234')).toBe('•••1234');
  });
  it('links.approval only in Quote ready', () => {
    expect(variablesAllowedIn('quote_ready')).toContain('links.approval');
    expect(variablesAllowedIn('status:abc')).not.toContain('links.approval');
    expect(variablesAllowedIn('general_update')).not.toContain('links.approval');
  });
  it('inputs', () => {
    expect(SendTicketMessageInput.safeParse({ templateKey: 'status:abc' }).success).toBe(true);
    expect(SendTicketMessageInput.safeParse({ templateKey: 'nope' }).success).toBe(false);
    expect(SendTicketMessageInput.safeParse({ templateKey: 'quote_ready', customBody: 'x' }).success).toBe(false);
    expect(SendTicketMessageInput.safeParse({ customBody: 'x'.repeat(641) }).success).toBe(false);
    expect(TemplatePreviewInput.safeParse({ channel: 'SMS' }).success).toBe(false);
    expect(UpdateMessagingSettingsInput.safeParse({ version: 1, quietStart: '21:00', quietEnd: '21:00' }).success).toBe(false);
    expect(UpdateMessagingSettingsInput.safeParse({ version: 1, quietStart: '22:00' }).success).toBe(true);
    expect(
      RequestMessagingAccountInput.safeParse({ channel: 'WHATSAPP', businessDetails: { legalName: 'X', contactName: 'Y', contactEmail: 'a@b.co' } }).success,
    ).toBe(false);
  });
});

describe('opt-out / opt-in effects on consent (OP1, B29)', () => {
  it('SMS STOP: service opt-out + marketing withdrawn', () => {
    expect(optOutEffects({ kind: 'keyword', keyword: 'STOP', channel: 'SMS' })).toEqual({
      set: { serviceOptOutSms: true },
      consentEvents: [
        { channel: 'SMS', purpose: 'SERVICE', state: 'WITHDRAWN', source: 'INBOUND_KEYWORD' },
        { channel: 'SMS', purpose: 'MARKETING', state: 'WITHDRAWN', source: 'INBOUND_KEYWORD' },
      ],
      autoReply: false,
    });
  });
  it('START clears service only; marketing is not re-granted', () => {
    const e = optOutEffects({ kind: 'keyword', keyword: 'START', channel: 'SMS' });
    expect(e.set).toEqual({ serviceOptOutSms: false });
    expect(e.consentEvents.map((c) => c.purpose)).toEqual(['SERVICE']);
  });
  it('HELP replies on SMS only; WhatsApp STOP; email unsubscribe and complaint', () => {
    expect(optOutEffects({ kind: 'keyword', keyword: 'HELP', channel: 'SMS' })).toEqual({ set: {}, consentEvents: [], autoReply: true });
    expect(optOutEffects({ kind: 'keyword', keyword: 'STOP', channel: 'WHATSAPP' }).set).toEqual({ serviceOptOutWhatsapp: true });
    expect(optOutEffects({ kind: 'email_unsubscribe' }).consentEvents[0]).toMatchObject({ source: 'EMAIL_UNSUBSCRIBE', purpose: 'SERVICE' });
    expect(optOutEffects({ kind: 'email_complaint' }).set).toEqual({ serviceOptOutEmail: true });
  });
  it('SERVICE events never change the marketing summary; staff cannot send SERVICE consent', () => {
    const at = (s: string) => `2026-12-0${s}T00:00:00.000Z`;
    const summary = currentConsent([
      { channel: 'SMS', purpose: 'MARKETING', state: 'GRANTED', source: 'IN_STORE_SIGNED', createdAt: at('1'), recordedBy: null },
      { channel: 'SMS', purpose: 'SERVICE', state: 'WITHDRAWN', source: 'INBOUND_KEYWORD', createdAt: at('2'), recordedBy: null },
    ]);
    expect(summary.SMS.granted).toBe(true);
    expect(AppendConsentsInput.safeParse({ changes: [{ channel: 'SMS', purpose: 'SERVICE', state: 'WITHDRAWN' }] }).success).toBe(false);
  });
});
