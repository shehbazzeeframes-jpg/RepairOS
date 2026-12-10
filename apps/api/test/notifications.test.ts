/**
 * Sprint 3 §6 (phase B): automatic and manual customer messages end to end through the API and the scheduler —
 * planning from the ticket-event outbox, 60 s grace delay, re-check, channels per country and opt-out, quiet hours
 * (DST), SMS quota in segments, delivery webhooks, STOP/START/HELP, inbound matching, idempotency, templates,
 * settings and permissions.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type ComposeContext, type CustomerUpdateChannel, type MessagingSettings, type NotificationTemplateListResponse, type SmsUsageResponse, type TemplatePreview, type TicketMessage, type TicketTimelineItem, type ToSendResponse } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readZip } from '../src/common/zip';
import { addMember, ownerWithShop, type OwnerWithShop } from './fixtures';
import { agentFor, createTestApp } from './helpers';
import { statuses, usPhone } from './s2';
import {
  activateAccount,
  afterGrace,
  checkIn,
  emailOutboxTo,
  engineOf,
  inboundParams,
  InMemoryQuotePort,
  messagesOf,
  patchSettings,
  RESEND_SECRET,
  type SmsAccount,
  smsOutboxTo,
  statusParams,
  svixHeaders,
  tick,
  twilioRequest,
  quiesce,
} from './s3b';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let us: OwnerWithShop;
let usSms: SmsAccount;
let st: Record<string, { id: string; category: string }>;
const port = new InMemoryQuotePort();

beforeAll(async () => {
  app = await createTestApp({ logLevel: process.env.TEST_LOG_LEVEL ?? 'silent' }, { overrides: { publicTicketPort: port } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  await quiesce(adminDb);
  us = await ownerWithShop(app, { shopName: 'Notify US', country: 'US' });
  usSms = await activateAccount(adminDb, app, us.shopId, 'SMS');
  // Most tests run at the real clock: switch quiet hours off here; the quiet-hours tests use explicit instants.
  await patchSettings(us.agent, { quietHoursEnabled: false });
  st = await statuses(us.agent);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const timelineOf = async (ticketId: string) => ((await us.agent.get(`/api/tickets/${ticketId}/timeline?filter=messages`).expect(200)).body as { items: TicketTimelineItem[] }).items;

describe('automatic status messages (NT1)', () => {
  it('check-in in a notifying status plans one SMS; nothing before the 60 s grace delay; sent after it, with the status link and the US STOP line', async () => {
    const phone = usPhone();
    const t = await checkIn(us.agent, { phone });
    expect(await adminDb.notificationOutbox.count({ where: { ticketId: t.id } })).toBe(1);
    await tick(app, new Date());
    const [planned] = await messagesOf(adminDb, { ticketId: t.id });
    expect(planned).toMatchObject({ status: 'PLANNED', channel: 'SMS', trigger: 'STATUS' });
    expect(await smsOutboxTo(phone)).toHaveLength(0);

    await tick(app, afterGrace());
    const [m] = await messagesOf(adminDb, { ticketId: t.id });
    expect(m).toMatchObject({ status: 'SENT', channel: 'SMS', to: phone, segmentsCharged: m!.segments, provider: 'outbox' });
    const sms = await smsOutboxTo(phone);
    expect(sms).toHaveLength(1);
    expect(sms[0]!.text).toMatch(/^Hi Ana, Notify US has received your Apple iPhone 13 \(ticket T-\d+\)\. Track it: http:\/\/localhost:3000\/s\/[A-Za-z0-9_-]{22}\?v=s Reply STOP to opt out\.$/);
    // Timeline: one message_sent item rendering the CURRENT status.
    const items = await timelineOf(t.id);
    const sent = items.find((i) => i.type === 'message_sent') as Extract<TicketTimelineItem, { type: 'message_sent' }>;
    expect(sent.data.message).toMatchObject({ status: 'SENT', channel: 'SMS', templateName: 'Received', toDisplay: expect.stringMatching(/•••\d{4}$/) });
    // Quota counted in segments.
    const usage = (await us.agent.get('/api/shop/sms-usage').expect(200)).body as SmsUsageResponse;
    expect(usage.used).toBeGreaterThanOrEqual(m!.segments!);
    // The second SMS to the same customer has no STOP line (B29: first SMS only).
    await us.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['Ready for pickup']!.id }).expect(200);
    await tick(app, afterGrace());
    const again = await smsOutboxTo(phone);
    expect(again).toHaveLength(2);
    expect(again[0]!.text).not.toMatch(/Reply STOP/);
    // Our own formatting never forces Unicode in SMS (hours "9:00-18:00" with a plain hyphen).
    const ready = (await messagesOf(adminDb, { ticketId: t.id })).find((x) => x.statusId === st['Ready for pickup']!.id)!;
    expect(ready.encoding).toBe('GSM7');
  });

  it('a quick status revert inside the grace delay skips the wrong message ("Not sent: status changed")', async () => {
    const phone = usPhone();
    const t = await checkIn(us.agent, { phone });
    await us.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['Ready for pickup']!.id }).expect(200);
    await us.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['In repair']!.id }).expect(200);
    await tick(app, afterGrace());
    const msgs = await messagesOf(adminDb, { ticketId: t.id });
    const ready = msgs.find((m) => m.statusId === st['Ready for pickup']!.id)!;
    expect(ready).toMatchObject({ status: 'SKIPPED', skipReason: 'STATUS_CHANGED' });
    expect((await smsOutboxTo(phone)).every((s) => !/ready for pickup/.test(s.text))).toBe(true);
    // In repair does not notify: no message planned for it.
    expect(msgs.filter((m) => m.statusId === st['In repair']!.id)).toHaveLength(0);
  });

  it('history never notifies (B33): events written outside an app shop context (seed, Sprint 2 rows) are not copied to the outbox', async () => {
    const t = await checkIn(us.agent);
    const before = await adminDb.notificationOutbox.count();
    await adminDb.ticketEvent.create({ data: { shopId: us.shopId, ticketId: t.id, type: 'status_changed', data: { fromStatusId: st.Received!.id, toStatusId: st['Ready for pickup']!.id, notifyPending: true } } });
    expect(await adminDb.notificationOutbox.count()).toBe(before);
    // The outbox copies ids/codes only, never free text (a cancel note stays in ticket_events, which erase redacts).
    await us.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'OTHER', returnedConfirmed: true, note: 'Called Ana on 212 555 0199' }).expect(200);
    const row = await adminDb.notificationOutbox.findFirstOrThrow({ where: { ticketId: t.id, type: 'cancelled' } });
    expect(row.data).toEqual({ statusId: st.Cancelled!.id });
  });

  it('muted tickets and shops with automatic updates off plan nothing; manual sends still work', async () => {
    const t = await checkIn(us.agent);
    await us.agent.patch(`/api/tickets/${t.id}/notifications`).send({ muted: true }).expect(200);
    expect((await us.agent.get(`/api/tickets/${t.id}`).expect(200)).body.notificationsMuted).toBe(true);
    await us.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['Ready for pickup']!.id }).expect(200);
    await tick(app, afterGrace());
    expect((await messagesOf(adminDb, { ticketId: t.id })).filter((m) => m.statusId === st['Ready for pickup']!.id)).toHaveLength(0);
    const manual = (await us.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update' }).expect(201)).body as TicketMessage;
    expect(manual.status).toBe('SENT');
  });

  it('no double send: the outbox row is consumed once, parallel/restarted workers send once, an interrupted claim is never resent', async () => {
    const phone = usPhone();
    const t = await checkIn(us.agent, { phone });
    const row = await adminDb.notificationOutbox.findFirstOrThrow({ where: { ticketId: t.id } });
    const engine = engineOf(app);
    await Promise.all([engine.processOutboxRow(us.shopId, row.id), engine.processOutboxRow(us.shopId, row.id)]);
    expect(await adminDb.message.count({ where: { ticketId: t.id } })).toBe(1);
    // Two workers tick at the same time after the grace delay: one SMS.
    const later = afterGrace();
    await Promise.all([tick(app, later), tick(app, later), tick(app, later)]);
    expect(await smsOutboxTo(phone)).toHaveLength(1);
    const m = (await messagesOf(adminDb, { ticketId: t.id }))[0]!;
    // A re-delivered job for the same message is a no-op.
    expect(await engine.sendMessage(us.shopId, m.id)).toEqual([]);
    expect(await smsOutboxTo(phone)).toHaveLength(1);

    // Crash between claim and provider call: the scheduler marks it FAILED after 10 minutes, never sends it again.
    const t2 = await checkIn(us.agent, { phone: usPhone() });
    await tick(app, new Date());
    const m2 = (await messagesOf(adminDb, { ticketId: t2.id }))[0]!;
    await adminDb.message.update({ where: { id: m2.id }, data: { status: 'QUEUED', sendStartedAt: new Date(), body: 'x', to: '+12125550199' } });
    await tick(app, new Date(Date.now() + 11 * 60_000));
    expect(await adminDb.message.findUniqueOrThrow({ where: { id: m2.id } })).toMatchObject({ status: 'FAILED', errorCode: 'INTERRUPTED' });
    expect(await smsOutboxTo('+12125550199')).toHaveLength(0);
    expect((await us.agent.get(`/api/tickets/${t2.id}`).expect(200)).body.lastMessageFailed).toBe(true);
  });
});

describe('channel choice per country and opt-out (§6.3)', () => {
  it('US: SMS opted out → email; nothing usable → BLOCKED with the reasons on the timeline', async () => {
    const email = `cust-${Date.now()}@example.com`;
    const t = await checkIn(us.agent, { email });
    const c = (await us.agent.get(`/api/customers/${t.customer.id}`).expect(200)).body;
    await us.agent.patch(`/api/customers/${t.customer.id}`).send({ version: c.version, serviceOptOutSms: true }).expect(200);
    // Staff opt-out appends a SERVICE consent event (OP1.6).
    const consent = await adminDb.customerConsentEvent.findMany({ where: { customerId: t.customer.id } });
    expect(consent).toEqual([expect.objectContaining({ channel: 'SMS', purpose: 'SERVICE', state: 'WITHDRAWN', source: 'CUSTOMER_REQUEST' })]);
    await us.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['Ready for pickup']!.id }).expect(200);
    await tick(app, afterGrace());
    const ready = (await messagesOf(adminDb, { ticketId: t.id })).find((m) => m.statusId === st['Ready for pickup']!.id)!;
    expect(ready).toMatchObject({ channel: 'EMAIL', status: 'SENT', to: email });
    const mail = (await emailOutboxTo(email)).at(0);
    expect(mail?.subject).toMatch(/^Notify US: update on your Apple iPhone 13/);

    const t2 = await checkIn(us.agent);
    const c2 = (await us.agent.get(`/api/customers/${t2.customer.id}`).expect(200)).body;
    await us.agent.patch(`/api/customers/${t2.customer.id}`).send({ version: c2.version, serviceOptOutSms: true }).expect(200);
    await us.agent.post(`/api/tickets/${t2.id}/status`).send({ statusId: st['Ready for pickup']!.id }).expect(200);
    await tick(app, afterGrace());
    const blocked = (await messagesOf(adminDb, { ticketId: t2.id })).find((m) => m.statusId === st['Ready for pickup']!.id)!;
    expect(blocked.status).toBe('BLOCKED');
    expect(blocked.blockedReasons).toEqual(expect.arrayContaining([{ channel: 'SMS', reason: 'OPTED_OUT' }, { channel: 'EMAIL', reason: 'NO_EMAIL' }]));
    expect((await us.agent.get(`/api/tickets?view=all`).expect(200)).body.items.find((i: { id: string }) => i.id === t2.id).lastMessageFailed).toBe(true);
  });

  it('US: no international SMS (B26) — a UK mobile gets email instead', async () => {
    const email = `intl-${Date.now()}@example.com`;
    const t = await checkIn(us.agent, { phone: '+447400123456', email });
    await tick(app, afterGrace());
    const [m] = await messagesOf(adminDb, { ticketId: t.id });
    expect(m).toMatchObject({ channel: 'EMAIL', to: email });
  });

  it('PK: WhatsApp click-to-chat "To send" task (no SMS, B21); Open WhatsApp marks it sent; email when no WhatsApp number', async () => {
    const pk = await ownerWithShop(app, { shopName: 'Lahore Fix', country: 'PK' });
    const settings = (await pk.agent.get('/api/shop/messaging-settings').expect(200)).body as MessagingSettings;
    expect(settings.whatsappMode).toBe('CLICK_TO_CHAT');
    const pkst = await statuses(pk.agent);
    const t = await checkIn(pk.agent, { phone: '03001234567', preferredChannel: 'SMS' });
    // add the WhatsApp flag on the phone
    const c = (await pk.agent.get(`/api/customers/${t.customer.id}`).expect(200)).body;
    await pk.agent
      .patch(`/api/customers/${t.customer.id}`)
      .send({ version: c.version, phones: [{ id: c.phones[0].id, number: c.phones[0].e164, isPrimary: true, isWhatsapp: true }] })
      .expect(200);
    await pk.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: pkst['Ready for pickup']!.id }).expect(200);
    await tick(app, afterGrace());
    const msgs = await messagesOf(adminDb, { ticketId: t.id });
    expect(msgs.every((m) => m.channel !== 'SMS')).toBe(true);
    const task = msgs.find((m) => m.statusId === pkst['Ready for pickup']!.id)!;
    expect(task).toMatchObject({ channel: 'WHATSAPP', delivery: 'MANUAL', status: 'TO_SEND', to: '+923001234567' });
    const toSend = (await pk.agent.get('/api/messages/to-send').expect(200)).body as ToSendResponse;
    const item = toSend.items.find((i) => i.message.id === task.id)!;
    expect(item.message.manualSendUrl).toMatch(/^https:\/\/wa\.me\/923001234567\?text=Hi%20Ana%2C/);
    expect(item.message.actions).toEqual(['MARK_SENT', 'DISMISS']);
    const sent = (await pk.agent.post(`/api/messages/${task.id}/mark-sent`).expect(200)).body as TicketMessage;
    expect(sent.status).toBe('SENT_MANUALLY');
    await pk.agent.post(`/api/messages/${task.id}/mark-sent`).expect(409);
    // Compose shows SMS as not offered, plus the manual "Open SMS app" link.
    const compose = (await pk.agent.get(`/api/tickets/${t.id}/messages/compose`).expect(200)).body as ComposeContext;
    expect(compose.excluded).toContainEqual({ channel: 'SMS', reasonCode: 'SMS_NOT_OFFERED', reasonText: "SMS isn't available for this shop yet" });
    expect(compose.smsAppUrl).toMatch(/^sms:\+923001234567\?&body=/);
    expect(compose.defaultChannel).toBe('WHATSAPP');

    const pkEmail = `pk-${Date.now()}@example.pk`;
    const t2 = await checkIn(pk.agent, { phone: null, email: pkEmail, preferredChannel: 'EMAIL' });
    await tick(app, afterGrace());
    const pkMsg = (await messagesOf(adminDb, { ticketId: t2.id }))[0];
    expect(pkMsg, JSON.stringify(pkMsg)).toMatchObject({ channel: 'EMAIL', status: 'SENT' });
    // Expired click-to-chat tasks (24 h) become SKIPPED (not sent).
    const t3 = await checkIn(pk.agent, { phone: '03021234567' });
    const c3 = (await pk.agent.get(`/api/customers/${t3.customer.id}`).expect(200)).body;
    await pk.agent.patch(`/api/customers/${t3.customer.id}`).send({ version: c3.version, phones: [{ id: c3.phones[0].id, number: c3.phones[0].e164, isPrimary: true, isWhatsapp: true }] }).expect(200);
    await pk.agent.post(`/api/tickets/${t3.id}/status`).send({ statusId: pkst['Ready for pickup']!.id }).expect(200);
    await tick(app, afterGrace());
    await tick(app, new Date(Date.now() + 25 * 3_600_000));
    const expired = (await messagesOf(adminDb, { ticketId: t3.id })).find((m) => m.statusId === pkst['Ready for pickup']!.id)!;
    expect(expired).toMatchObject({ status: 'SKIPPED', skipReason: 'NOT_SENT' });
  });

  it('check-in hint (NT3): "Updates will go by SMS to …", or why nothing works', async () => {
    const t = await checkIn(us.agent);
    const hint = (await us.agent.get(`/api/customers/${t.customer.id}/update-channel`).expect(200)).body as CustomerUpdateChannel;
    expect(hint).toMatchObject({ autoUpdatesEnabled: true, channel: 'SMS', delivery: 'AUTOMATIC', prefersCall: false, blockedText: null });
    const noSms = await ownerWithShop(app, { shopName: 'No SMS yet' });
    const t2 = await checkIn(noSms.agent);
    const hint2 = (await noSms.agent.get(`/api/customers/${t2.customer.id}/update-channel`).expect(200)).body as CustomerUpdateChannel;
    expect(hint2).toMatchObject({ channel: null, blockedText: 'No way to reach the customer: no email' });
  });
});

describe('quiet hours (§6.8) across DST, in the shop timezone', () => {
  async function plannedAt(scheduled: Date) {
    const t = await checkIn(us.agent);
    await tick(app, new Date());
    const m = (await messagesOf(adminDb, { ticketId: t.id }))[0]!;
    await adminDb.message.update({ where: { id: m.id }, data: { scheduledFor: scheduled } });
    return m.id;
  }

  it('New York: 23:30 on the night DST ends → scheduled for 08:00 EST (13:00Z); spring-forward night → 08:00 EDT (12:00Z); then sent', async () => {
    await patchSettings(us.agent, { quietHoursEnabled: true });
    try {
      const fallBack = new Date('2026-11-01T03:30:00Z'); // 2026-10-31 23:30 EDT
      const id = await plannedAt(new Date(fallBack.getTime() - 1000));
      await engineOf(app).advance(us.shopId, id, 'due', fallBack);
      expect(await adminDb.message.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'SCHEDULED', scheduledFor: new Date('2026-11-01T13:00:00Z') });
      // At the end of quiet hours it is re-checked and sent.
      await engineOf(app).advance(us.shopId, id, 'due', new Date('2026-11-01T13:00:30Z'));
      expect((await adminDb.message.findUniqueOrThrow({ where: { id } })).status).toBe('QUEUED');

      const springForward = new Date('2027-03-14T03:00:00Z'); // 2027-03-13 22:00 EST
      const id2 = await plannedAt(new Date(springForward.getTime() - 1000));
      await engineOf(app).advance(us.shopId, id2, 'due', springForward);
      expect(await adminDb.message.findUniqueOrThrow({ where: { id: id2 } })).toMatchObject({ status: 'SCHEDULED', scheduledFor: new Date('2027-03-14T12:00:00Z') });

      // Daytime: not quiet.
      const id3 = await plannedAt(new Date('2026-12-09T15:59:00Z'));
      await engineOf(app).advance(us.shopId, id3, 'due', new Date('2026-12-09T16:00:00Z')); // 11:00 EST
      expect((await adminDb.message.findUniqueOrThrow({ where: { id: id3 } })).status).toBe('QUEUED');
    } finally {
      await patchSettings(us.agent, { quietHoursEnabled: false });
    }
  });

  it('London (BST → GMT on 2026-10-25): 21:30 BST → 08:00 GMT next morning; email ignores quiet hours', async () => {
    const uk = await ownerWithShop(app, { shopName: 'London Fix', country: 'GB' });
    const email = `uk-${Date.now()}@example.co.uk`;
    const t = await checkIn(uk.agent, { phone: '+447400123457', email });
    await tick(app, new Date());
    const m = (await messagesOf(adminDb, { ticketId: t.id }))[0]!;
    expect(m.channel).toBe('EMAIL'); // no SMS account yet
    await adminDb.message.update({ where: { id: m.id }, data: { scheduledFor: new Date('2026-10-24T20:29:00Z') } });
    await engineOf(app).advance(uk.shopId, m.id, 'due', new Date('2026-10-24T20:30:00Z')); // 21:30 BST
    expect((await adminDb.message.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('QUEUED'); // email: not held

    await activateAccount(adminDb, app, uk.shopId, 'SMS', '+447400000000');
    const t2 = await checkIn(uk.agent, { phone: '+447400123458' });
    await tick(app, new Date());
    const m2 = (await messagesOf(adminDb, { ticketId: t2.id }))[0]!;
    expect(m2.channel).toBe('SMS');
    await adminDb.message.update({ where: { id: m2.id }, data: { scheduledFor: new Date('2026-10-24T20:29:00Z') } });
    await engineOf(app).advance(uk.shopId, m2.id, 'due', new Date('2026-10-24T20:30:00Z'));
    expect(await adminDb.message.findUniqueOrThrow({ where: { id: m2.id } })).toMatchObject({ status: 'SCHEDULED', scheduledFor: new Date('2026-10-25T08:00:00Z') });
    // UK default Received SMS includes the STOP line (OP1.4).
    await engineOf(app).advance(uk.shopId, m2.id, 'due', new Date('2026-10-25T08:00:10Z'));
    expect((await adminDb.message.findUniqueOrThrow({ where: { id: m2.id } })).body).toMatch(/Reply STOP to opt out\.$/);
  });

  it('manual sends in quiet hours default to the end of quiet hours; "Send now anyway" is logged as an override', async () => {
    const shop = await ownerWithShop(app, { shopName: 'Night owl', country: 'US' });
    await activateAccount(adminDb, app, shop.shopId);
    // Quiet hours covering the whole day except one minute, so "now" is always inside them.
    await patchSettings(shop.agent, { quietHoursEnabled: true, quietStart: '00:00', quietEnd: '23:59' });
    const t = await checkIn(shop.agent);
    const later = (await shop.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update' }).expect(201)).body as TicketMessage;
    expect(later.status).toBe('SCHEDULED');
    const now = (await shop.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update', sendAt: 'now' }).expect(201)).body as TicketMessage;
    expect(now).toMatchObject({ status: 'SENT', quietHoursOverride: true });
  });
});

describe('SMS quota (§6.9): segments, 100 % fallback, manual overflow, concurrency', () => {
  it('counts segments; automatic SMS falls back to email at 100 %; manual uses the 50-segment overflow, then 409', async () => {
    const shop = await ownerWithShop(app, { shopName: 'Quota shop' });
    await activateAccount(adminDb, app, shop.shopId);
    await patchSettings(shop.agent, { quietHoursEnabled: false });
    await adminDb.shopMessagingSettings.update({ where: { shopId: shop.shopId }, data: { smsMonthlyAllowance: 3, smsOverflowAllowance: 2 } });
    // A 2-segment template.
    const long = `Hi {{customer.firstName}}, ${'x'.repeat(150)} {{ticket.number}}`;
    await shop.agent.put('/api/notification-templates/general_update/SMS').send({ body: long }).expect(200);
    const email = `q-${Date.now()}@example.com`;
    const t = await checkIn(shop.agent, { email });
    await tick(app, afterGrace()); // Received: 1–2 segments
    let usage = (await shop.agent.get('/api/shop/sms-usage').expect(200)).body as SmsUsageResponse;
    const first = (await messagesOf(adminDb, { ticketId: t.id }))[0]!;
    expect(first.channel).toBe('SMS');
    expect(usage.used).toBe(first.segments);
    // Manual 2-segment SMS: allowance (3) − used, then overflow.
    const m1 = (await shop.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update', channel: 'SMS' }).expect(201)).body as TicketMessage;
    expect(m1.segments).toBe(2);
    usage = (await shop.agent.get('/api/shop/sms-usage').expect(200)).body as SmsUsageResponse;
    expect(usage.used).toBe(3);
    expect(usage.level).toBe('ALLOWANCE_USED_UP');
    // Automatic now falls back to email ("SMS allowance used up").
    await shop.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: (await statuses(shop.agent))['Ready for pickup']!.id }).expect(200);
    await tick(app, afterGrace());
    const ready = (await messagesOf(adminDb, { ticketId: t.id })).at(-1)!;
    expect(ready).toMatchObject({ channel: 'EMAIL', status: 'SENT' });
    // Manual overflow: 2 segments fit the 2-segment overflow, marked over quota; the next one is refused.
    const over = (await shop.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update', channel: 'SMS' }).expect(201)).body as TicketMessage;
    expect(over.overQuota).toBe(true);
    const refused = await shop.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update', channel: 'SMS' }).expect(409);
    expect(refused.body.code).toBe('SMS_QUOTA_EXCEEDED');
    usage = (await shop.agent.get('/api/shop/sms-usage').expect(200)).body as SmsUsageResponse;
    expect(usage).toMatchObject({ used: 3, overflowUsed: 2, level: 'OVERFLOW_USED_UP', allowance: 3, overflowAllowance: 2 });
    expect(usage.topTickets[0]).toMatchObject({ ticket: { id: t.id }, segments: 5 });
  });

  it('parallel workers cannot overspend the allowance (row-locked counter)', async () => {
    const shop = await ownerWithShop(app, { shopName: 'Race quota' });
    await activateAccount(adminDb, app, shop.shopId);
    await patchSettings(shop.agent, { quietHoursEnabled: false });
    await adminDb.shopMessagingSettings.update({ where: { shopId: shop.shopId }, data: { smsMonthlyAllowance: 3 } });
    const tickets = [];
    for (let i = 0; i < 6; i++) tickets.push(await checkIn(shop.agent, { email: `race${i}-${Date.now()}@example.com` }));
    await tick(app, new Date());
    const ids = (await adminDb.message.findMany({ where: { shopId: shop.shopId, status: 'PLANNED' } })).map((m) => m.id);
    expect(ids).toHaveLength(6);
    const at = afterGrace();
    await Promise.all(ids.map((id) => engineOf(app).advance(shop.shopId, id, 'due', at)));
    const after = await adminDb.message.findMany({ where: { id: { in: ids } } });
    const sms = after.filter((m) => m.channel === 'SMS');
    const segments = sms.reduce((n, m) => n + m.segmentsCharged + m.overflowCharged, 0);
    expect(segments).toBeLessThanOrEqual(3);
    const usage = await adminDb.smsUsageMonth.findFirstOrThrow({ where: { shopId: shop.shopId } });
    expect(usage.segments).toBe(segments);
    expect(after.filter((m) => m.channel === 'EMAIL').length).toBe(6 - sms.length);
  });
});

describe('Twilio webhooks (SEC3): signature, replay, delivery status', () => {
  it('a signed status callback updates the message (DELIVERED) and the timeline; bad signature → 403, nothing stored; duplicates and stale statuses are ignored', async () => {
    const t = await checkIn(us.agent);
    await tick(app, afterGrace());
    const m = (await messagesOf(adminDb, { ticketId: t.id }))[0]!;
    const sid = m.providerMessageId!;
    const ok = twilioRequest(usSms, 'status', statusParams(usSms, sid, 'delivered'));
    const bad = twilioRequest(usSms, 'status', statusParams(usSms, sid, 'failed'), 'wrong-token');
    const before = await adminDb.providerWebhookEvent.count();
    const r403 = await agentFor(app).post(bad.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', bad.signature).send(bad.body).expect(403);
    expect(r403.body.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect(await adminDb.providerWebhookEvent.count()).toBe(before);
    // Signed for another URL (e.g. a proxied Host): refused.
    const otherUrl = { ...ok, path: ok.path.replace('/status', '/inbound') };
    await agentFor(app).post(otherUrl.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', ok.signature).send(ok.body).expect(403);

    await agentFor(app).post(ok.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', ok.signature).send(ok.body).expect(204);
    expect(await adminDb.message.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ status: 'DELIVERED' });
    // Replay of the same callback: accepted (2xx) and ignored.
    await agentFor(app).post(ok.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', ok.signature).send(ok.body).expect(204);
    expect(await adminDb.providerWebhookEvent.count({ where: { eventId: `${sid}:delivered` } })).toBe(1);
    // A late "sent" never moves DELIVERED back.
    const late = twilioRequest(usSms, 'status', statusParams(usSms, sid, 'sent'));
    await agentFor(app).post(late.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', late.signature).send(late.body).expect(204);
    expect((await adminDb.message.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('DELIVERED');
    const items = await timelineOf(t.id);
    expect((items.find((i) => i.type === 'message_sent') as Extract<TicketTimelineItem, { type: 'message_sent' }>).data.message?.status).toBe('DELIVERED');
    // Delivered is final for SMS.
    const und = twilioRequest(usSms, 'status', statusParams(usSms, sid, 'undelivered', { ErrorCode: '30003' }));
    await agentFor(app).post(und.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', und.signature).send(und.body).expect(204);
    expect((await adminDb.message.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('DELIVERED');

    // SMS "undelivered" after it was sent: "Message failed" badge, plain-words error, no automatic fallback (§6.3.3).
    const t2 = await checkIn(us.agent, { email: `und-${Date.now()}@example.com` });
    await tick(app, afterGrace());
    const m2 = (await messagesOf(adminDb, { ticketId: t2.id }))[0]!;
    const und2 = twilioRequest(usSms, 'status', statusParams(usSms, m2.providerMessageId!, 'undelivered', { ErrorCode: '30003' }));
    await agentFor(app).post(und2.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', und2.signature).send(und2.body).expect(204);
    expect(await adminDb.message.findUniqueOrThrow({ where: { id: m2.id } })).toMatchObject({ status: 'UNDELIVERED', errorCode: '30003', errorMessage: 'Phone unreachable or switched off' });
    expect(await adminDb.message.count({ where: { ticketId: t2.id } })).toBe(1);
    expect((await us.agent.get(`/api/tickets/${t2.id}`).expect(200)).body.lastMessageFailed).toBe(true);
  });

  it('unknown webhook key → 404 without detail', async () => {
    const r = await agentFor(app).post('/api/webhooks/twilio/AAAAAAAAAAAAAAAAAAAAAA/status').set('Content-Type', 'application/x-www-form-urlencoded').send('a=b').expect(404);
    expect(r.body.message).toBe('Not found');
  });
});

describe('inbound SMS: STOP / START / HELP and reply matching (OP1, OP2)', () => {
  const post = (req: ReturnType<typeof twilioRequest>) =>
    agentFor(app).post(req.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', req.signature).send(req.body);

  it('STOP opts out every customer with the number (service + marketing, consent events); START re-enables service only; HELP auto-replies (not counted)', async () => {
    const phone = usPhone();
    const t1 = await checkIn(us.agent, { phone, firstName: 'Sam' });
    const t2 = await checkIn(us.agent, { phone, firstName: 'Sue' }); // shared number
    await adminDb.customer.updateMany({ where: { id: { in: [t1.customer.id, t2.customer.id] } }, data: { marketingSmsAt: new Date() } });
    await post(twilioRequest(usSms, 'inbound', inboundParams(usSms, phone, ' Stop '))).expect(200).expect('Content-Type', /xml/);
    for (const id of [t1.customer.id, t2.customer.id]) {
      const c = await adminDb.customer.findUniqueOrThrow({ where: { id } });
      expect(c).toMatchObject({ serviceOptOutSms: true, marketingSmsAt: null });
      const ev = await adminDb.customerConsentEvent.findMany({ where: { customerId: id }, orderBy: { purpose: 'asc' } });
      expect(ev.map((e) => [e.purpose, e.state, e.source, e.recordedByUserId])).toEqual([
        ['MARKETING', 'WITHDRAWN', 'INBOUND_KEYWORD', null],
        ['SERVICE', 'WITHDRAWN', 'INBOUND_KEYWORD', null],
      ]);
    }
    // Next automatic message to them does not go by SMS.
    expect((await us.agent.get(`/api/customers/${t1.customer.id}/update-channel`).expect(200)).body.channel).not.toBe('SMS');

    await post(twilioRequest(usSms, 'inbound', inboundParams(usSms, phone, 'START'))).expect(200);
    const c1 = await adminDb.customer.findUniqueOrThrow({ where: { id: t1.customer.id } });
    expect(c1).toMatchObject({ serviceOptOutSms: false, marketingSmsAt: null });
    const granted = await adminDb.customerConsentEvent.findMany({ where: { customerId: t1.customer.id, state: 'GRANTED' } });
    expect(granted.map((e) => [e.purpose, e.source])).toEqual([['SERVICE', 'INBOUND_KEYWORD']]);

    const usageBefore = (await us.agent.get('/api/shop/sms-usage').expect(200)).body.used as number;
    await post(twilioRequest(usSms, 'inbound', inboundParams(usSms, phone, 'help'))).expect(200);
    const reply = (await smsOutboxTo(phone)).find((s) => /repair updates\. Call/.test(s.text));
    expect(reply?.text).toBe('Notify US: repair updates. Call the shop. Reply STOP to opt out.');
    expect((await us.agent.get('/api/shop/sms-usage').expect(200)).body.used).toBe(usageBefore);
  });

  it('a reply is attached to the most recent open ticket ("New reply" until the messages are opened); unknown senders go to Unmatched (O/M), can be linked or dismissed', async () => {
    const phone = usPhone();
    const older = await checkIn(us.agent, { phone, firstName: 'Rita' });
    const c = older.customer.id;
    const dev = older.device.id;
    const newer = (await us.agent.post('/api/tickets').send({ customerId: c, deviceId: dev, issues: [{ code: 'BATTERY' }] }).expect(201)).body;
    await us.agent.post(`/api/tickets/${newer.id}/cancel`).send({ reason: 'CREATED_BY_MISTAKE' }).expect(200);
    await post(twilioRequest(usSms, 'inbound', inboundParams(usSms, phone, 'OK go ahead'))).expect(200);
    const inbound = await adminDb.message.findFirstOrThrow({ where: { from: phone, direction: 'INBOUND', body: 'OK go ahead' } });
    expect(inbound.ticketId).toBe(older.id); // the closed newer ticket is skipped
    expect((await us.agent.get(`/api/tickets/${older.id}`).expect(200)).body.hasUnreadReply).toBe(true);
    const timeline = await timelineOf(older.id);
    expect(timeline.find((i) => i.type === 'message_received')).toMatchObject({ data: { message: { body: 'OK go ahead', direction: 'INBOUND', status: 'RECEIVED' } } });
    await us.agent.get(`/api/tickets/${older.id}/messages`).expect(200);
    expect((await us.agent.get(`/api/tickets/${older.id}`).expect(200)).body.hasUnreadReply).toBe(false);
    expect((await us.agent.get(`/api/tickets/${older.id}/messages`).expect(200)).body.items.some((m: TicketMessage) => m.body === 'OK go ahead')).toBe(true);

    const stranger = usPhone();
    await post(twilioRequest(usSms, 'inbound', inboundParams(usSms, stranger, 'Is my laptop ready?'))).expect(200);
    const unmatched = (await us.agent.get('/api/messages/unmatched').expect(200)).body;
    const u = unmatched.items.find((i: TicketMessage) => i.body === 'Is my laptop ready?');
    expect(u).toMatchObject({ ticket: null, direction: 'INBOUND' });
    expect(u.fromDisplay).not.toContain('•••');
    const fd = await addMember(app, adminDb, us.shopId, 'FRONT_DESK');
    await fd.agent.get('/api/messages/unmatched').expect(403);
    const linked = (await us.agent.post(`/api/messages/${u.id}/link`).send({ ticketId: older.id }).expect(200)).body as TicketMessage;
    expect(linked.ticketId).toBe(older.id);
    await us.agent.post(`/api/messages/${u.id}/link`).send({ ticketId: older.id }).expect(409);
    await post(twilioRequest(usSms, 'inbound', inboundParams(usSms, stranger, 'hello?'))).expect(200);
    const u2 = (await us.agent.get('/api/messages/unmatched').expect(200)).body.items.find((i: TicketMessage) => i.body === 'hello?');
    await us.agent.post(`/api/messages/${u2.id}/dismiss`).expect(200);
    expect((await us.agent.get('/api/messages/unmatched').expect(200)).body.items.some((i: TicketMessage) => i.id === u2.id)).toBe(false);
    // Replies are never approvals: a "yes" by SMS re-enables service SMS (keyword) but records no decision.
    expect(port.decisions).toHaveLength(0);
  });
});

describe('Resend email webhooks (Svix)', () => {
  it('verifies the signature, rejects replays, marks delivered, bounces (email unusable) and complaints (opt-out)', async () => {
    const email = `rs-${Date.now()}@example.com`;
    const t = await checkIn(us.agent, { email });
    const c = (await us.agent.get(`/api/customers/${t.customer.id}`).expect(200)).body;
    await us.agent.patch(`/api/customers/${t.customer.id}`).send({ version: c.version, serviceOptOutSms: true }).expect(200);
    await us.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update' }).expect(201);
    const m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id, channel: 'EMAIL' } });
    // As if Resend had sent it (tests use the email outbox).
    await adminDb.message.update({ where: { id: m.id }, data: { provider: 'RESEND', providerMessageId: `re_${m.id}` } });
    const body = (type: string) => JSON.stringify({ type, created_at: new Date().toISOString(), data: { email_id: `re_${m.id}` } });
    const delivered = body('email.delivered');
    await agentFor(app).post('/api/webhooks/resend').set(svixHeaders(delivered)).send(delivered).expect(204);
    expect((await adminDb.message.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('DELIVERED');
    // Bad signature, stale timestamp (replay) → 403.
    const h = svixHeaders(delivered);
    await agentFor(app).post('/api/webhooks/resend').set({ ...h, 'svix-signature': 'v1,AAAA' }).send(delivered).expect(403);
    await agentFor(app).post('/api/webhooks/resend').set(svixHeaders(delivered, new Date(Date.now() - 6 * 60_000))).send(delivered).expect(403);
    expect(RESEND_SECRET.startsWith('whsec_')).toBe(true);

    const bounced = body('email.bounced');
    await agentFor(app).post('/api/webhooks/resend').set(svixHeaders(bounced)).send(bounced).expect(204);
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: t.customer.id } })).emailBouncedAt).not.toBeNull();
    const compose = (await us.agent.get(`/api/tickets/${t.id}/messages/compose`).expect(200)).body as ComposeContext;
    expect(compose.excluded).toContainEqual({ channel: 'EMAIL', reasonCode: 'EMAIL_BOUNCED', reasonText: 'Email bounced' });

    const complained = body('email.complained');
    await agentFor(app).post('/api/webhooks/resend').set(svixHeaders(complained)).send(complained).expect(204);
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: t.customer.id } })).serviceOptOutEmail).toBe(true);
    expect(await adminDb.customerConsentEvent.count({ where: { customerId: t.customer.id, channel: 'EMAIL', source: 'EMAIL_COMPLAINT' } })).toBe(1);
  });
});

describe('Send update (NT2), retry, templates (TM1), settings', () => {
  it('sends a template or a custom message; refuses opted-out / unusable channels and > 4 SMS parts; retry and "send another way"', async () => {
    const email = `nt2-${Date.now()}@example.com`;
    const phone = usPhone();
    const t = await checkIn(us.agent, { phone, email });
    const custom = (await us.agent.post(`/api/tickets/${t.id}/messages`).send({ customBody: 'Your screen arrived, fitting it now.' }).expect(201)).body as TicketMessage;
    expect(custom, JSON.stringify(custom)).toMatchObject({ status: 'SENT', channel: 'SMS', templateName: 'Custom message' });
    expect(custom.body).toMatch(/^Your screen arrived, fitting it now\./);
    await us.agent.post(`/api/tickets/${t.id}/messages`).send({ customBody: 'x'.repeat(641) }).expect(400);
    const tooLong = await us.agent.post(`/api/tickets/${t.id}/messages`).send({ customBody: '😀'.repeat(150) }).expect(400);
    expect(tooLong.body.code).toBe('MESSAGE_TOO_LONG');
    const wa = await us.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update', channel: 'WHATSAPP' }).expect(409);
    expect(wa.body.code).toBe('CHANNEL_NOT_AVAILABLE');
    const c = (await us.agent.get(`/api/customers/${t.customer.id}`).expect(200)).body;
    await us.agent.patch(`/api/customers/${t.customer.id}`).send({ version: c.version, serviceOptOutSms: true }).expect(200);
    const opted = await us.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update', channel: 'SMS' }).expect(409);
    expect(opted.body.code).toBe('CUSTOMER_OPTED_OUT');
    // Retry a failed SMS by another way (email).
    await adminDb.message.update({ where: { id: custom.id }, data: { status: 'FAILED', errorCode: 'INVALID_RECIPIENT', errorMessage: "Number can't receive this message" } });
    const msgs = (await us.agent.get(`/api/tickets/${t.id}/messages`).expect(200)).body.items as TicketMessage[];
    expect(msgs.find((m) => m.id === custom.id)!.actions).toEqual(['RETRY', 'SEND_ANOTHER_WAY']);
    const other = (await us.agent.post(`/api/messages/${custom.id}/retry`).send({ channel: 'EMAIL' }).expect(201)).body as TicketMessage;
    expect(other).toMatchObject({ channel: 'EMAIL', fallbackOfMessageId: custom.id, status: 'SENT' });
    await us.agent.post(`/api/messages/${other.id}/retry`).send({}).expect(409);
    // Shop log (O/M) with filters.
    const log = (await us.agent.get(`/api/messages?channel=EMAIL&limit=5`).expect(200)).body;
    expect(log.items.every((i: TicketMessage) => i.channel === 'EMAIL')).toBe(true);
  });

  it('templates: every notifying status × SMS/WhatsApp/Email + Quote ready + General update; validation with position; reset; preview counts the rendered SMS', async () => {
    const list = (await us.agent.get('/api/notification-templates').expect(200)).body as NotificationTemplateListResponse;
    const notifying = Object.entries(st).filter(([name]) => ['Received', 'Awaiting approval', 'Ready for pickup', 'Unrepairable'].includes(name));
    expect(list.items).toHaveLength((notifying.length + 2) * 3);
    expect(list.items.find((i) => i.key === 'quote_ready' && i.channel === 'EMAIL')).toMatchObject({ isDefault: true, subject: expect.stringContaining('quote') });
    expect(list.items.find((i) => i.key === `status:${st.Received!.id}` && i.channel === 'WHATSAPP')!.whatsappTemplate).toMatchObject({ name: 'repair_received' });

    const key = `status:${st['Ready for pickup']!.id}`;
    const bad = await us.agent.put(`/api/notification-templates/${key}/SMS`).send({ body: 'Hi {{customer.name}}' }).expect(400);
    expect(bad.body).toMatchObject({ code: 'TEMPLATE_INVALID', message: 'Unknown variable {{customer.name}} at character 4' });
    await us.agent.put(`/api/notification-templates/${key}/SMS`).send({ body: 'Hi {{customer.firstName' }).expect(400);
    const approval = await us.agent.put(`/api/notification-templates/${key}/SMS`).send({ body: 'Approve: {{links.approval}}' }).expect(400);
    expect(approval.body.message).toMatch(/only be used in the Quote ready template/);
    const long = await us.agent.put(`/api/notification-templates/${key}/SMS`).send({ body: `{{customer.firstName}} ${'😀'.repeat(140)}` }).expect(400);
    expect(long.body.code).toBe('MESSAGE_TOO_LONG');
    await us.agent.put(`/api/notification-templates/${key}/EMAIL`).send({ body: 'Ready!' }).expect(400); // subject required
    await us.agent.put('/api/notification-templates/status:nope/SMS').send({ body: 'x' }).expect(404);
    const saved = (await us.agent.put(`/api/notification-templates/${key}/SMS`).send({ body: 'Ready, {{customer.firstName}}! {{links.status}}' }).expect(200)).body;
    expect(saved).toMatchObject({ isDefault: false, body: 'Ready, {{customer.firstName}}! {{links.status}}', updatedBy: { name: 'Olivia Owner' } });

    // The message is rendered at send time with the current text.
    const phone = usPhone();
    const t = await checkIn(us.agent, { phone });
    await us.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['Ready for pickup']!.id }).expect(200);
    await tick(app, afterGrace());
    expect((await smsOutboxTo(phone)).some((s) => /^Ready, Ana! http:\/\/localhost:3000\/s\//.test(s.text))).toBe(true);

    const reset = (await us.agent.post(`/api/notification-templates/${key}/SMS/reset`).expect(200)).body;
    expect(reset).toMatchObject({ isDefault: true, body: expect.stringContaining('is ready for pickup at {{shop.name}}') });

    const preview = (await us.agent.post('/api/notification-templates/preview').send({ channel: 'SMS', key: 'general_update', body: 'It’s ready 😀 {{links.status}}' }).expect(200)).body as TemplatePreview;
    expect(preview.sms).toMatchObject({ encoding: 'UCS2', segments: expect.any(Number) });
    expect(preview.sms!.unicodeCharacters![0]).toEqual({ char: '’', index: 2, replacement: "'" });
    expect(preview.stopNoticeAppended).toBe(true); // sample ticket = first SMS for a US shop
    const forTicket = (await us.agent.post('/api/notification-templates/preview').send({ channel: 'SMS', key, ticketId: t.id }).expect(200)).body as TemplatePreview;
    expect(forTicket).toMatchObject({ ticketNumberLabel: t.numberLabel, stopNoticeAppended: false });
    await us.agent.post('/api/notification-templates/preview').send({ channel: 'SMS', body: '{{oops}}' }).expect(400);
  });

  it('settings: defaults per country, optimistic version, API mode needs an active WhatsApp account; assisted account requests', async () => {
    const s = (await us.agent.get('/api/shop/messaging-settings').expect(200)).body as MessagingSettings;
    expect(s).toMatchObject({ whatsappMode: 'OFF', quietStart: '21:00', quietEnd: '08:00', smsMonthlyAllowance: 50, smsOverflowAllowance: 50 }); // trial allowance (no billing yet)
    await us.agent.patch('/api/shop/messaging-settings').send({ version: s.version - 1, autoUpdatesEnabled: false }).expect(409);
    const api = await us.agent.patch('/api/shop/messaging-settings').send({ version: s.version, whatsappMode: 'API' }).expect(409);
    expect(api.body.code).toBe('CHANNEL_NOT_AVAILABLE');
    await us.agent.patch('/api/shop/messaging-settings').send({ version: s.version, quietStart: '22:00', quietEnd: '22:00' }).expect(400);

    const accounts = (await us.agent.get('/api/shop/messaging-accounts').expect(200)).body;
    expect(accounts).toMatchObject({ smsOffered: true, email: { status: 'ACTIVE', fromName: 'Notify US via RepairOS' } });
    expect(JSON.stringify(accounts)).not.toMatch(/authToken|subaccount|webhookKey/i);
    const details = { legalName: 'Notify US LLC', contactName: 'Olivia', contactEmail: 'olivia@example.com', whatsappNumber: '+12125550123' };
    await us.agent.post('/api/shop/messaging-accounts/request').send({ channel: 'SMS', businessDetails: details }).expect(409); // already active
    const wa = (await us.agent.post('/api/shop/messaging-accounts/request').send({ channel: 'WHATSAPP', businessDetails: details }).expect(201)).body;
    expect(wa).toMatchObject({ channel: 'WHATSAPP', status: 'PENDING', provider: 'TWILIO' });
    await us.agent.post('/api/shop/messaging-accounts/request').send({ channel: 'WHATSAPP', businessDetails: details }).expect(409);

    const pk = await ownerWithShop(app, { shopName: 'PK no SMS', country: 'PK' });
    const r = await pk.agent.post('/api/shop/messaging-accounts/request').send({ channel: 'SMS', businessDetails: details }).expect(409);
    expect(r.body.code).toBe('CHANNEL_NOT_AVAILABLE');
    expect((await pk.agent.get('/api/shop/messaging-accounts').expect(200)).body.smsOffered).toBe(false);
  });
});

describe('permissions per role (B1)', () => {
  it('notifications.manage = O/M; Send update / mute / retry = tickets.edit (incl. T); reset link = customers.manage (not T); copy link = tickets.view', async () => {
    const m = await addMember(app, adminDb, us.shopId, 'MANAGER');
    const fd = await addMember(app, adminDb, us.shopId, 'FRONT_DESK');
    const tech = await addMember(app, adminDb, us.shopId, 'TECHNICIAN');
    const t = await checkIn(us.agent);
    for (const p of [fd, tech]) {
      await p.agent.get('/api/shop/messaging-settings').expect(403);
      await p.agent.get('/api/notification-templates').expect(403);
      await p.agent.get('/api/shop/sms-usage').expect(403);
      await p.agent.get('/api/messages').expect(403);
      await p.agent.get('/api/shop/messaging-accounts').expect(403);
      await p.agent.post('/api/notification-templates/preview').send({ channel: 'SMS', key: 'general_update' }).expect(200);
      await p.agent.get(`/api/tickets/${t.id}/messages`).expect(200);
      await p.agent.get(`/api/tickets/${t.id}/messages/compose`).expect(200);
      await p.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update' }).expect(201);
      await p.agent.patch(`/api/tickets/${t.id}/notifications`).send({ muted: false }).expect(200);
      await p.agent.post(`/api/tickets/${t.id}/public-link/copy`).expect(200);
      await p.agent.get('/api/messages/to-send').expect(200);
    }
    await m.agent.get('/api/shop/messaging-settings').expect(200);
    await m.agent.get('/api/messages/unmatched').expect(200);
    await fd.agent.post(`/api/tickets/${t.id}/public-link/reset`).expect(200);
    await tech.agent.post(`/api/tickets/${t.id}/public-link/reset`).expect(403);
    await tech.agent.get(`/api/customers/${t.customer.id}/update-channel`).expect(403); // tickets.create
    await fd.agent.get(`/api/customers/${t.customer.id}/update-channel`).expect(200);
  });

  it('manual sends are rate limited per user (30/min) with Retry-After', async () => {
    const shop = await ownerWithShop(app, { shopName: 'Spammy' });
    const t = await checkIn(shop.agent, { email: `spam-${Date.now()}@example.com` });
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await shop.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update' })).status;
    expect(last).toBe(429);
  });
});

describe('customer erase and export (B17, messaging part)', () => {
  it('erase redacts addresses and bodies, skips pending messages and revokes the public link; export lists messages', async () => {
    const phone = usPhone();
    const t = await checkIn(us.agent, { phone, firstName: 'Erin' });
    await tick(app, afterGrace()); // Received SMS sent
    const link = (await us.agent.post(`/api/tickets/${t.id}/public-link/copy`).expect(200)).body as { url: string };
    const token = link.url.match(/\/s\/([A-Za-z0-9_-]{22})/)![1]!;
    const zipRes = await us.agent
      .get(`/api/customers/${t.customer.id}/export`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const exp = JSON.parse((await readZip(zipRes.body as Buffer)).get('customer.json')!.toString('utf8'));
    expect(exp.messages).toEqual([expect.objectContaining({ direction: 'OUTBOUND', channel: 'SMS', to: phone, status: 'SENT', body: expect.stringContaining('Hi Erin') })]);
    await us.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'CREATED_BY_MISTAKE' }).expect(200);
    await agentFor(app).get(`/api/public/s/${token}`).expect(200);
    const erased = (await us.agent.post(`/api/customers/${t.customer.id}/erase`).send({ confirm: 'ERASE' }).expect(200)).body;
    expect(erased.counts).toMatchObject({ messagesRedacted: expect.any(Number), publicLinksRevoked: 1 });
    expect(erased.counts.messagesRedacted).toBeGreaterThanOrEqual(1);
    const msgs = await messagesOf(adminDb, { ticketId: t.id });
    expect(msgs.every((m) => (m.to === null || m.to === '[erased]') && (m.body === null || m.body === '[erased]'))).toBe(true);
    expect(msgs.filter((m) => ['PLANNED', 'SCHEDULED', 'TO_SEND'].includes(m.status))).toHaveLength(0);
    await agentFor(app).get(`/api/public/s/${token}`).expect(404);
    expect(JSON.stringify(await timelineOf(t.id))).not.toContain(phone);
    expect(await adminDb.auditLog.count({ where: { action: 'public_link.revoked', entityId: t.id } })).toBe(1);
  });
});

describe('web assumptions (Sprint 3 web)', () => {
  it('compose: templates[0] is the current status template (General update when the status does not notify); dismiss takes an empty body; the dev outbox lists SMS with a channel', async () => {
    const phone = usPhone();
    const t = await checkIn(us.agent, { phone });
    let compose = (await us.agent.get(`/api/tickets/${t.id}/messages/compose`).expect(200)).body as ComposeContext;
    expect(compose.templates[0]).toEqual({ key: `status:${st.Received!.id}`, name: 'Received' });
    await us.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['In repair']!.id }).expect(200);
    compose = (await us.agent.get(`/api/tickets/${t.id}/messages/compose`).expect(200)).body as ComposeContext;
    expect(compose.templates[0]!.key).toBe('general_update');
    await tick(app, afterGrace());
    const outbox = (await agentFor(app).get('/api/dev/outbox').expect(200)).body.items as { to: string; channel: string }[];
    expect(outbox.some((i) => i.channel === 'sms')).toBe(true);
    expect(outbox.every((i) => ['email', 'sms', 'whatsapp'].includes(i.channel))).toBe(true);
    // Message log filter by status (MessageStatus values).
    const log = (await us.agent.get('/api/messages?status=SENT&limit=20').expect(200)).body.items as TicketMessage[];
    expect(log.length).toBeGreaterThan(0);
    expect(log.every((m) => m.status === 'SENT')).toBe(true);
    await us.agent.get('/api/messages?status=NOPE').expect(400);
  });

  it('click-to-chat tasks carry manualSendUrl on the send response and on GET messages; dismiss accepts no body', async () => {
    const pk = await ownerWithShop(app, { shopName: 'Karachi web', country: 'PK' });
    const t = await checkIn(pk.agent, { phone: '03211234567' });
    const sent = (await pk.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update' }).expect(201)).body as TicketMessage;
    expect(sent).toMatchObject({ status: 'TO_SEND', channel: 'WHATSAPP', manualSendUrl: expect.stringMatching(/^https:\/\/wa\.me\/923211234567\?text=/) });
    const listed = ((await pk.agent.get(`/api/tickets/${t.id}/messages`).expect(200)).body.items as TicketMessage[]).find((m) => m.id === sent.id)!;
    expect(listed.manualSendUrl).toBe(sent.manualSendUrl);
    const dismissed = (await pk.agent.post(`/api/messages/${sent.id}/dismiss`).expect(200)).body as TicketMessage;
    expect(dismissed).toMatchObject({ status: 'SKIPPED', skipReason: 'DISMISSED' });
  });
});
