/**
 * The Twilio path with HTTP mocked (no live provider calls, tech lead B21–B24): each shop's subaccount credentials
 * and status-callback URL, permanent errors (opt-out → fallback to the next channel once), temporary errors (retried
 * 30 s / 2 min / 10 min, then FAILED), and a status callback that arrives before our provider id is stored.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@repairos/db';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { agentFor, createTestApp, testConfig } from './helpers';
import { usPhone } from './s2';
import { activateAccount, afterGrace, checkIn, engineOf, inboundParams, PUBLIC_API, type SmsAccount, statusParams, tick, twilioRequest, quiesce } from './s3b';

type Call = { url: string; init: RequestInit };
const calls: Call[] = [];
let respond: (call: Call) => Response = () => new Response(JSON.stringify({ sid: `SM${calls.length}`, status: 'queued', num_segments: '1' }), { status: 201 });
const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
  const call = { url, init };
  calls.push(call);
  return respond(call);
});

let app: NestExpressApplication;
let adminDb: PrismaClient;
let shop: OwnerWithShop;
let acc: SmsAccount;

beforeAll(async () => {
  const base = testConfig();
  app = await createTestApp({ messaging: { ...base.messaging, sms: 'twilio' } }, { overrides: { messagingFetch: fetchMock as unknown as typeof fetch } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  await quiesce(adminDb);
  shop = await ownerWithShop(app, { shopName: 'Twilio Shop' });
  acc = await activateAccount(adminDb, app, shop.shopId, 'SMS', '+18885550123');
  const s = (await shop.agent.get('/api/shop/messaging-settings').expect(200)).body;
  await shop.agent.patch('/api/shop/messaging-settings').send({ version: s.version, quietHoursEnabled: false }).expect(200);
});
// Each test starts with no pending sends of this shop (the review M2/M3 tests leave retries waiting on purpose).
afterEach(async () => {
  await quiesce(adminDb);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const sentToSince = (index: number) => calls.slice(index).map((x) => new URLSearchParams(x.init.body as string).get('To'));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('Twilio SMS adapter per shop (mocked HTTP)', () => {
  it("sends with the shop's subaccount (Basic auth), its number and our status-callback URL; QUEUED until Twilio reports sent", async () => {
    const phone = usPhone();
    respond = () => json(201, { sid: 'SMfirst000000000000000000000000001', status: 'queued', num_segments: '2' });
    const t = await checkIn(shop.agent, { phone });
    await tick(app, afterGrace());
    const call = calls.at(-1)!;
    expect(call.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${acc.accountSid}/Messages.json`);
    expect((call.init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from(`${acc.accountSid}:${acc.authToken}`).toString('base64')}`);
    const form = new URLSearchParams(call.init.body as string);
    expect(form.get('To')).toBe(phone);
    expect(form.get('From')).toBe('+18885550123');
    expect(form.get('StatusCallback')).toBe(`${PUBLIC_API}/api/webhooks/twilio/${acc.webhookKey}/status`);
    const m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(m).toMatchObject({ status: 'QUEUED', provider: 'twilio-sms', providerMessageId: 'SMfirst000000000000000000000000001' });
  });

  it('RECIPIENT_OPTED_OUT (21610): FAILED, the customer is opted out of SMS, and the message falls back to email once', async () => {
    const email = `fb-${Date.now()}@example.com`;
    respond = () => json(400, { code: 21610, message: 'Attempt to send to unsubscribed recipient', status: 400 });
    const t = await checkIn(shop.agent, { email });
    await tick(app, afterGrace());
    const msgs = await adminDb.message.findMany({ where: { ticketId: t.id }, orderBy: { createdAt: 'asc' } });
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ channel: 'SMS', status: 'FAILED', errorCode: 'RECIPIENT_OPTED_OUT', segmentsCharged: 0 });
    expect(msgs[1]).toMatchObject({ channel: 'EMAIL', status: 'SENT', fallbackOfMessageId: msgs[0]!.id });
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: t.customer.id } })).serviceOptOutSms).toBe(true);
    expect((await shop.agent.get(`/api/tickets/${t.id}`).expect(200)).body.lastMessageFailed).toBe(false); // the fallback went out
  });

  it('temporary errors retry the same channel after 30 s, 2 min, 10 min, then FAILED (no fallback for SMS outages)', async () => {
    respond = () => json(503, { message: 'down' });
    const t = await checkIn(shop.agent, { phone: usPhone() });
    const start = afterGrace();
    await tick(app, start);
    let m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(m).toMatchObject({ status: 'QUEUED', attempts: 1, errorCode: 'PROVIDER_UNAVAILABLE' });
    expect(m.nextAttemptAt!.getTime() - start.getTime()).toBe(30_000);
    await tick(app, new Date(start.getTime() + 10_000)); // not yet due
    expect((await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } })).attempts).toBe(1);
    await tick(app, new Date(start.getTime() + 31_000));
    await tick(app, new Date(start.getTime() + 31_000 + 121_000));
    await tick(app, new Date(start.getTime() + 31_000 + 121_000 + 601_000));
    m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(m).toMatchObject({ status: 'FAILED', attempts: 4, errorCode: 'PROVIDER_UNAVAILABLE' });
    expect(await adminDb.message.count({ where: { ticketId: t.id } })).toBe(1);
  });

  it('review M2: a timeout after the request was sent → FAILED (INTERRUPTED), never resent, no fallback, no refund', async () => {
    const email = `int-${Date.now()}@example.com`;
    respond = () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const t = await checkIn(shop.agent, { phone: usPhone(), email });
    const start = afterGrace();
    await tick(app, start);
    const before = calls.length;
    let m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(m).toMatchObject({ status: 'FAILED', attempts: 1, errorCode: 'INTERRUPTED', nextAttemptAt: expect.any(Date) });
    expect(m.segmentsCharged).toBeGreaterThan(0); // it may have gone out: the segments stay charged
    respond = () => json(201, { sid: 'SMnever0000000000000000000000000001', status: 'queued' });
    for (const s of [31_000, 200_000, 1_000_000]) await tick(app, new Date(start.getTime() + s));
    expect(calls.length).toBe(before);
    m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(m).toMatchObject({ status: 'FAILED', attempts: 1, errorCode: 'INTERRUPTED' });
    expect(await adminDb.message.count({ where: { ticketId: t.id } })).toBe(1); // no email fallback either
  });

  it('review M2: a connection reset or a 500 is INTERRUPTED; a refused connection (pre-send) and 429 are retried', async () => {
    const outcome = async (r: () => Response) => {
      respond = r;
      const t = await checkIn(shop.agent, { phone: usPhone() });
      await tick(app, afterGrace());
      return adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
    };
    const reset = () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    };
    expect(await outcome(reset)).toMatchObject({ status: 'FAILED', errorCode: 'INTERRUPTED', attempts: 1 });
    expect(await outcome(() => json(500, { message: 'oops' }))).toMatchObject({ status: 'FAILED', errorCode: 'INTERRUPTED', attempts: 1 });
    const refused = () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    };
    expect(await outcome(refused)).toMatchObject({ status: 'QUEUED', errorCode: 'PROVIDER_UNAVAILABLE', attempts: 1, sendStartedAt: null });
    expect(await outcome(() => json(429, { code: 20429, message: 'slow down' }))).toMatchObject({ status: 'QUEUED', errorCode: 'RATE_LIMITED', attempts: 1 });
  });

  it('review M3: STOP while a retry is pending → the retry is not sent (SKIPPED OPTED_OUT, segments refunded)', async () => {
    const phone = usPhone();
    respond = () => json(503, { message: 'down' });
    const t = await checkIn(shop.agent, { phone });
    const start = afterGrace();
    await tick(app, start);
    let m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(m).toMatchObject({ status: 'QUEUED', attempts: 1 });
    expect(m.segmentsCharged).toBeGreaterThan(0);
    const usage = async () => (await adminDb.smsUsageMonth.findFirstOrThrow({ where: { shopId: shop.shopId, month: m.usageMonth! } })).segments;
    const used = await usage();
    const stop = twilioRequest(acc, 'inbound', inboundParams(acc, phone, 'STOP'));
    await agentFor(app).post(stop.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', stop.signature).send(stop.body).expect(200);
    // The STOP itself skips the pending message and refunds its segment.
    expect(await usage()).toBe(used - m.segmentsCharged);
    expect(await adminDb.message.findFirstOrThrow({ where: { id: m.id } })).toMatchObject({ status: 'SKIPPED', skipReason: 'OPTED_OUT' });
    respond = () => json(201, { sid: `SMafterstop${String(calls.length).padStart(24, '0')}`, status: 'queued' });
    const before = calls.length;
    await tick(app, new Date(start.getTime() + 31_000));
    expect(sentToSince(before)).not.toContain(phone);
    m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id, direction: 'OUTBOUND' } });
    expect(m).toMatchObject({ status: 'SKIPPED', skipReason: 'OPTED_OUT', segmentsCharged: 0 });
  });

  it('review M3: the send-time re-check skips a queued message whose customer opted out (the claim reloads the customer)', async () => {
    const phone = usPhone();
    respond = () => json(503, { message: 'down' });
    const t = await checkIn(shop.agent, { phone });
    const start = afterGrace();
    await tick(app, start);
    // Opted out behind the engine's back (e.g. staff edit racing the queue): only the claim's re-check can catch it.
    await adminDb.customer.update({ where: { id: t.customer.id }, data: { serviceOptOutSms: true } });
    respond = () => json(201, { sid: `SMrecheck${String(calls.length).padStart(26, '0')}`, status: 'queued' });
    const before = calls.length;
    await tick(app, new Date(start.getTime() + 31_000));
    expect(sentToSince(before)).not.toContain(phone);
    expect(await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } })).toMatchObject({ status: 'SKIPPED', skipReason: 'OPTED_OUT', segmentsCharged: 0 });
  });

  it('review M3: an address change while a retry is pending → nothing goes to the old number', async () => {
    const oldPhone = usPhone();
    respond = () => json(503, { message: 'down' });
    const t = await checkIn(shop.agent, { phone: oldPhone });
    const start = afterGrace();
    await tick(app, start);
    const c = (await shop.agent.get(`/api/customers/${t.customer.id}`).expect(200)).body as { version: number };
    const newPhone = usPhone();
    await shop.agent.patch(`/api/customers/${t.customer.id}`).send({ version: c.version, phones: [{ number: newPhone, label: 'MOBILE', isPrimary: true }] }).expect(200);
    respond = () => json(201, { sid: `SMnewnumber${String(calls.length).padStart(24, '0')}`, status: 'queued' });
    const before = calls.length;
    await tick(app, new Date(start.getTime() + 31_000));
    expect(sentToSince(before)).not.toContain(oldPhone);
    expect(await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } })).toMatchObject({ status: 'SKIPPED', skipReason: 'CONTACT_CHANGED', segmentsCharged: 0 });
  });

  it('review M3: quiet hours that started while a retry was pending → rescheduled to the end of quiet hours, refunded', async () => {
    respond = () => json(503, { message: 'down' });
    const phone = usPhone();
    const t = await checkIn(shop.agent, { phone });
    const start = afterGrace();
    await tick(app, start);
    const s = (await shop.agent.get('/api/shop/messaging-settings').expect(200)).body;
    await shop.agent.patch('/api/shop/messaging-settings').send({ version: s.version, quietHoursEnabled: true, quietStart: '00:00', quietEnd: '23:59' }).expect(200);
    try {
      const before = calls.length;
      await tick(app, new Date(start.getTime() + 31_000));
      expect(sentToSince(before)).not.toContain(phone);
      const m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
      expect(m).toMatchObject({ status: 'SCHEDULED', segmentsCharged: 0 });
      expect(m.scheduledFor!.getTime()).toBeGreaterThan(start.getTime());
    } finally {
      const s2 = (await shop.agent.get('/api/shop/messaging-settings').expect(200)).body;
      await shop.agent.patch('/api/shop/messaging-settings').send({ version: s2.version, quietHoursEnabled: false }).expect(200);
    }
  });

  it('review L1: RECIPIENT_OPTED_OUT follows the lock order: the engine never holds the message while waiting for the customer', async () => {
    respond = () => json(503, { message: 'down' });
    const t = await checkIn(shop.agent, { phone: usPhone(), email: `l1-${Date.now()}@example.com` });
    const start = afterGrace();
    await tick(app, start);
    const m = await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(m.status).toBe('QUEUED');
    respond = () => json(400, { code: 21610, message: 'Attempt to send to unsubscribed recipient', status: 400 });
    // Another transaction (e.g. a STOP webhook) holds the customer (level 3) and will want the message (level 8) next.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = adminDb.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ${t.customer.id} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const sending = engineOf(app).sendMessage(shop.shopId, m.id, new Date(start.getTime() + 31_000));
    let messageHeldByEngine = false;
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const r = await adminDb
        .$transaction(async (tx) => tx.$queryRaw`SELECT "id" FROM "messages" WHERE "id" = ${m.id} FOR UPDATE NOWAIT`)
        .then(() => 'free')
        .catch(() => 'held');
      if (r === 'held') messageHeldByEngine = true;
    }
    release();
    await holder;
    await sending;
    expect(messageHeldByEngine).toBe(false);
    expect(await adminDb.message.findFirstOrThrow({ where: { id: m.id } })).toMatchObject({ status: 'FAILED', errorCode: 'RECIPIENT_OPTED_OUT' });
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: t.customer.id } })).serviceOptOutSms).toBe(true);
    // The fallback is planned after the opt-out (never the opted-out channel).
    expect(await adminDb.message.findFirst({ where: { fallbackOfMessageId: m.id } })).toMatchObject({ channel: 'EMAIL' });
  });

  it('review M4: an inbound STOP whose processing fails once is processed on the provider retry (not dropped as a duplicate)', async () => {
    const phone = usPhone();
    const t = await checkIn(shop.agent, { phone });
    const engine = engineOf(app);
    const spy = vi.spyOn(engine, 'applyOptOutToCustomers').mockRejectedValueOnce(new Error('database hiccup'));
    const params = inboundParams(acc, phone, 'STOP', 'SMm4retry00000000000000000000000001');
    const req = twilioRequest(acc, 'inbound', params);
    const post = () => agentFor(app).post(req.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', req.signature).send(req.body);
    try {
      expect((await post()).status).toBe(500); // Twilio retries on 5xx
      expect((await adminDb.customer.findUniqueOrThrow({ where: { id: t.customer.id } })).serviceOptOutSms).toBe(false);
      await post().expect(200);
    } finally {
      spy.mockRestore();
    }
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: t.customer.id } })).serviceOptOutSms).toBe(true);
    expect(await adminDb.message.count({ where: { providerMessageId: 'SMm4retry00000000000000000000000001', direction: 'INBOUND' } })).toBe(1);
    // A third delivery is a real duplicate: ignored.
    await post().expect(200);
    expect(await adminDb.message.count({ where: { providerMessageId: 'SMm4retry00000000000000000000000001', direction: 'INBOUND' } })).toBe(1);
  });

  it('review L2: applyProviderStatus returns the fallback it created (no module-global queue)', async () => {
    const engine = engineOf(app);
    expect('takeFallbacks' in engine).toBe(false);
    const phone = usPhone();
    const t = await checkIn(shop.agent, { phone });
    await adminDb.message.updateMany({ where: { ticketId: t.id }, data: { status: 'SKIPPED', skipReason: 'DISMISSED' } });
    const sid = 'SMl2whatsapp0000000000000000000001';
    const ticket = await adminDb.ticket.findUniqueOrThrow({ where: { id: t.id } });
    const wa = await adminDb.message.create({
      data: {
        shopId: shop.shopId,
        ticketId: t.id,
        customerId: t.customer.id,
        direction: 'OUTBOUND',
        trigger: 'STATUS',
        statusId: ticket.statusId,
        templateKey: `status:${ticket.statusId}`,
        channel: 'WHATSAPP',
        to: '+12125550123',
        body: 'Your repair update',
        status: 'SENT',
        provider: 'TWILIO_WHATSAPP',
        providerMessageId: sid,
        sentAt: new Date(),
      },
    });
    const ev = { type: 'status' as const, provider: 'twilio-whatsapp', channel: 'whatsapp' as const, providerMessageId: sid, status: 'undelivered' as const, rawStatus: 'undelivered', errorCode: '63003' };
    const r = await engine.applyProviderStatus(shop.shopId, ev, { provider: 'TWILIO', eventId: `${sid}:undelivered`, providerMessageId: sid, payload: null });
    expect(r.result).toBe('applied');
    expect(r.fallbacks).toHaveLength(1);
    expect(await adminDb.message.findUniqueOrThrow({ where: { id: r.fallbacks[0]! } })).toMatchObject({ channel: 'SMS', fallbackOfMessageId: wa.id, to: phone });
    // The same event again is a duplicate: nothing applied, no fallback.
    expect(await engine.applyProviderStatus(shop.shopId, ev, { provider: 'TWILIO', eventId: `${sid}:undelivered`, providerMessageId: sid, payload: null })).toEqual({ result: 'duplicate', fallbacks: [] });
  });

  it('a delivery callback that arrives before the provider id is stored is kept and applied once the send completes', async () => {
    const sid = 'SMrace0000000000000000000000000001';
    // The callback arrives first (signed, recorded with its status, no message yet).
    const cb = twilioRequest(acc, 'status', statusParams(acc, sid, 'delivered'));
    await agentFor(app).post(cb.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', cb.signature).send(cb.body).expect(204);
    respond = () => json(201, { sid, status: 'queued' });
    const t = await checkIn(shop.agent, { phone: usPhone() });
    await tick(app, afterGrace());
    expect(await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } })).toMatchObject({ providerMessageId: sid, status: 'DELIVERED' });
    // The fallback/sending machinery does not depend on the engine's process: a second engine call is a no-op.
    expect(await engineOf(app).sendMessage(shop.shopId, (await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } })).id)).toEqual([]);
  });
});
