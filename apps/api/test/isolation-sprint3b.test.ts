/**
 * Tenant isolation for the Sprint 3 phase B tables (messaging/public): the scoped client and Postgres RLS keep shop A
 * from reading or writing shop B's messaging settings, accounts, templates, WhatsApp template states, messages, SMS
 * usage, public links, notification outbox and ticket notification flags; the platform webhook-event table is not
 * readable without a shop context; the SECURITY DEFINER lookups return ids + shopId only; every route answers 404
 * for another shop's ids.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient, tenantDb } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { agentFor, createTestApp } from './helpers';
import { statuses } from './s2';
import { activateAccount, afterGrace, checkIn, inboundParams, type SmsAccount, tick, twilioRequest, quiesce } from './s3b';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let a: OwnerWithShop;
let b: OwnerWithShop;
let aSms: SmsAccount;
let bSms: SmsAccount;
const ids = { a: {} as Record<string, string>, b: {} as Record<string, string> };

async function seedShop(o: OwnerWithShop, acc: SmsAccount, key: 'a' | 'b') {
  const t = await checkIn(o.agent, { email: `${key}-${Date.now()}@example.com` });
  ids[key].ticket = t.id;
  ids[key].customer = t.customer.id;
  await o.agent.patch(`/api/tickets/${t.id}/notifications`).send({ muted: false }).expect(200);
  await o.agent.post(`/api/tickets/${t.id}/public-link/copy`).expect(200);
  await o.agent.put('/api/notification-templates/general_update/SMS').send({ body: `Shop ${key}: {{ticket.number}}` }).expect(200);
  await adminDb.shopWhatsAppTemplateStatus.create({ data: { shopId: o.shopId, name: 'repair_received', state: 'APPROVED' } });
  await tick(app, afterGrace());
  ids[key].message = (await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } })).id;
  const msg = await adminDb.message.findFirstOrThrow({ where: { id: ids[key].message } });
  ids[key].phone = msg.to!;
  // An unmatched inbound message.
  const req = twilioRequest(acc, 'inbound', inboundParams(acc, '+12125559876', `hello ${key}`));
  await agentFor(app).post(req.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', req.signature).send(req.body).expect(200);
  ids[key].unmatched = (await adminDb.message.findFirstOrThrow({ where: { shopId: o.shopId, body: `hello ${key}` } })).id;
}

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  await quiesce(adminDb);
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  a = await ownerWithShop(app, { shopName: 'Iso3 A' });
  b = await ownerWithShop(app, { shopName: 'Iso3 B' });
  aSms = await activateAccount(adminDb, app, a.shopId);
  bSms = await activateAccount(adminDb, app, b.shopId);
  for (const o of [a, b]) {
    const s = (await o.agent.get('/api/shop/messaging-settings').expect(200)).body;
    await o.agent.patch('/api/shop/messaging-settings').send({ version: s.version, quietHoursEnabled: false }).expect(200);
  }
  await seedShop(a, aSms, 'a');
  await seedShop(b, bSms, 'b');
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

const TABLES = [
  { model: 'shopMessagingSettings', table: 'shop_messaging_settings', update: '"version" = "version" + 1' },
  { model: 'messagingAccount', table: 'messaging_accounts', update: '"status" = \'DISABLED\'' },
  { model: 'notificationTemplate', table: 'notification_templates', update: '"body" = \'x\'' },
  { model: 'shopWhatsAppTemplateStatus', table: 'shop_whatsapp_template_statuses', update: '"state" = \'REJECTED\'' },
  { model: 'message', table: 'messages', update: '"body" = \'x\'' },
  { model: 'smsUsageMonth', table: 'sms_usage_months', update: '"segments" = 999' },
  { model: 'publicTicketLink', table: 'public_ticket_links', update: '"viewCount" = 999' },
  { model: 'notificationOutbox', table: 'notification_outbox', update: '"attempts" = 99' },
  { model: 'ticketNotificationState', table: 'ticket_notification_states', update: '"muted" = true' },
] as const;

type Delegate = {
  findMany: (args?: unknown) => Promise<{ shopId: string }[]>;
  updateMany: (args: unknown) => Promise<{ count: number }>;
  deleteMany: (args: unknown) => Promise<{ count: number }>;
};

describe('scoped client (app role)', () => {
  for (const { model, table } of TABLES) {
    it(`${model}: shop A sees only its own rows and cannot change shop B rows`, async () => {
      const db = tenantDb(appDb, { shopId: a.shopId, userId: a.userId });
      const delegate = (db.client as unknown as Record<string, Delegate>)[model]!;
      const rows = await delegate.findMany();
      expect(rows.length, model).toBeGreaterThan(0);
      expect(rows.every((r) => r.shopId === a.shopId)).toBe(true);
      expect(await delegate.findMany({ where: { shopId: b.shopId } })).toEqual([]);
      expect((await delegate.updateMany({ where: { shopId: b.shopId }, data: {} })).count).toBe(0);
      expect((await delegate.deleteMany({ where: { shopId: b.shopId } })).count).toBe(0);
      const [bRows] = await adminDb.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table}" WHERE "shopId" = $1`, b.shopId);
      expect(bRows!.n).toBeGreaterThan(0);
    });
  }
});

describe('row-level security (raw SQL, app role)', () => {
  const inShopA = <T>(fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) =>
    appDb.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.shop_id', ${a.shopId}, true)`;
      return fn(tx);
    });

  for (const { table, update } of TABLES) {
    it(`${table}: no rows without a shop context; shop A cannot read or write shop B's rows`, async () => {
      expect(await appDb.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}"`)).toEqual([]);
      expect(await inShopA((tx) => tx.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}" WHERE "shopId" = $1`, b.shopId))).toEqual([]);
      expect(await inShopA((tx) => tx.$executeRawUnsafe(`UPDATE "${table}" SET ${update} WHERE "shopId" = $1`, b.shopId))).toBe(0);
    });
  }

  it('provider_webhook_events (platform): unreadable without a shop context, never writable by the app role directly', async () => {
    expect(await adminDb.providerWebhookEvent.count()).toBeGreaterThan(0);
    expect(await appDb.$queryRawUnsafe<unknown[]>('SELECT 1 FROM "provider_webhook_events"')).toEqual([]);
    await expect(inShopA((tx) => tx.$executeRaw`INSERT INTO provider_webhook_events (id, provider, "eventId") VALUES ('x', 'TWILIO', 'y')`)).rejects.toThrow(/permission denied/);
    await expect(inShopA((tx) => tx.$executeRaw`DELETE FROM provider_webhook_events`)).rejects.toThrow(/permission denied/);
  });

  it('whatsapp_template_library (platform reference data): readable, not writable', async () => {
    expect((await appDb.$queryRawUnsafe<unknown[]>('SELECT 1 FROM "whatsapp_template_library"')).length).toBe(6);
    await expect(appDb.$executeRawUnsafe(`UPDATE "whatsapp_template_library" SET "bodyText" = 'x'`)).rejects.toThrow(/permission denied/);
  });

  it('a shop A row cannot be inserted for shop B, nor point at shop B tickets or customers (composite FKs)', async () => {
    await expect(
      inShopA((tx) => tx.$executeRaw`INSERT INTO messages (id, "shopId", direction, channel, status, "updatedAt") VALUES ('evil', ${b.shopId}, 'OUTBOUND', 'SMS', 'SKIPPED', now())`),
    ).rejects.toThrow(/row-level security/);
    await expect(
      inShopA((tx) => tx.$executeRaw`INSERT INTO messages (id, "shopId", "ticketId", direction, channel, status, "updatedAt") VALUES ('evil2', ${a.shopId}, ${ids.b.ticket}, 'OUTBOUND', 'SMS', 'SKIPPED', now())`),
    ).rejects.toThrow(/foreign key/i);
    await expect(
      inShopA((tx) => tx.$executeRaw`INSERT INTO messages (id, "shopId", "customerId", direction, channel, status, "updatedAt") VALUES ('evil3', ${a.shopId}, ${ids.b.customer}, 'OUTBOUND', 'SMS', 'SKIPPED', now())`),
    ).rejects.toThrow(/foreign key/i);
    await expect(
      inShopA(
        (tx) => tx.$executeRaw`INSERT INTO public_ticket_links (id, "shopId", purpose, "customerId", "tokenHash", "tokenEnc", "tokenIv", "tokenTag", "tokenKeyVersion") VALUES ('evil4', ${a.shopId}, 'EMAIL_OPT_OUT', ${ids.b.customer}, ${'0'.repeat(64)}, '\\x00', '\\x00', '\\x00', 1)`,
      ),
    ).rejects.toThrow(/foreign key/i);
  });

  it('the outbox trigger copies only events of the transaction shop', async () => {
    await expect(
      inShopA((tx) => tx.$executeRaw`INSERT INTO ticket_events (id, "shopId", "ticketId", type) VALUES ('evil-ev', ${b.shopId}, ${ids.b.ticket}, 'created')`),
    ).rejects.toThrow(/row-level security/);
  });

  it('SECURITY DEFINER lookups return ids + shopId only, and nothing for unknown input', async () => {
    const hook = await appDb.$queryRaw<Record<string, unknown>[]>`SELECT * FROM app_messaging_account_by_webhook_key(${aSms.webhookKey})`;
    expect(hook).toEqual([{ id: aSms.id, shopId: a.shopId, channel: 'SMS' }]);
    expect(await appDb.$queryRaw<unknown[]>`SELECT * FROM app_messaging_account_by_webhook_key('nope')`).toEqual([]);
    expect(await appDb.$queryRaw<unknown[]>`SELECT * FROM app_public_link_by_token_hash('00')`).toEqual([]);
  });

  it("review L3: a pending status callback of shop A is never taken by shop B (scoped by shopId and the shop context)", async () => {
    const sid = `SMl3${Date.now()}`;
    await adminDb.providerWebhookEvent.create({ data: { provider: 'TWILIO', eventId: `${sid}:delivered`, shopId: a.shopId, providerMessageId: sid, payload: { status: 'delivered', errorCode: null, at: new Date().toISOString() } } });
    const take = (ctx: string, arg: string) =>
      tenantDb(appDb, { shopId: ctx }).tx((tx) => tx.$queryRaw<{ eventId: string }[]>`SELECT * FROM app_take_pending_webhook_events(${arg}, 'TWILIO', ${sid})`);
    expect(await take(b.shopId, b.shopId)).toEqual([]);
    expect(await take(b.shopId, a.shopId)).toEqual([]); // naming shop A from shop B's context
    expect((await take(a.shopId, a.shopId)).map((r) => r.eventId)).toEqual([`${sid}:delivered`]);
    expect(await take(a.shopId, a.shopId)).toEqual([]); // taken once
  });
});

describe('routes: another shop’s ids are 404', () => {
  it('ticket messages, compose, send, mute, links, message actions, link-to-ticket, update-channel', async () => {
    const ag = a.agent;
    const bt = ids.b.ticket!;
    await ag.get(`/api/tickets/${bt}/messages`).expect(404);
    await ag.get(`/api/tickets/${bt}/messages/compose`).expect(404);
    await ag.post(`/api/tickets/${bt}/messages`).send({ templateKey: 'general_update' }).expect(404);
    await ag.patch(`/api/tickets/${bt}/notifications`).send({ muted: true }).expect(404);
    await ag.post(`/api/tickets/${bt}/public-link/copy`).expect(404);
    await ag.post(`/api/tickets/${bt}/public-link/reset`).expect(404);
    await ag.post(`/api/messages/${ids.b.message}/retry`).send({}).expect(404);
    await ag.post(`/api/messages/${ids.b.message}/mark-sent`).expect(404);
    await ag.post(`/api/messages/${ids.b.message}/dismiss`).expect(404);
    await ag.post(`/api/messages/${ids.b.unmatched}/link`).send({ ticketId: ids.a.ticket }).expect(404);
    await ag.post(`/api/messages/${ids.a.unmatched}/link`).send({ ticketId: bt }).expect(404);
    await ag.get(`/api/customers/${ids.b.customer}/update-channel`).expect(404);
    await ag.post('/api/notification-templates/preview').send({ channel: 'SMS', key: 'general_update', ticketId: bt }).expect(404);
    const bStatus = Object.values(await statuses(b.agent))[0]!.id;
    await ag.put(`/api/notification-templates/status:${bStatus}/SMS`).send({ body: 'x' }).expect(404);
    // Lists never show the other shop's rows.
    const log = (await ag.get('/api/messages?limit=100').expect(200)).body.items as { id: string }[];
    expect(log.some((m) => m.id === ids.b.message || m.id === ids.b.unmatched)).toBe(false);
    const unmatched = (await ag.get('/api/messages/unmatched').expect(200)).body.items as { id: string }[];
    expect(unmatched.map((m) => m.id)).toContain(ids.a.unmatched);
    expect(unmatched.map((m) => m.id)).not.toContain(ids.b.unmatched);
    // Template list holds shop A's own text only.
    const tpl = (await ag.get('/api/notification-templates').expect(200)).body.items as { key: string; channel: string; body: string }[];
    expect(tpl.find((t) => t.key === 'general_update' && t.channel === 'SMS')!.body).toBe('Shop a: {{ticket.number}}');
  });

  it("a webhook signed for shop A's key cannot touch shop B's messages; shop B's key with shop A's token is refused", async () => {
    const bMsg = await adminDb.message.findUniqueOrThrow({ where: { id: ids.b.message } });
    const viaA = twilioRequest(aSms, 'status', { AccountSid: aSms.accountSid, MessageSid: bMsg.providerMessageId!, MessageStatus: 'failed', ErrorCode: '30003' });
    await agentFor(app).post(viaA.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', viaA.signature).send(viaA.body).expect(204);
    expect((await adminDb.message.findUniqueOrThrow({ where: { id: ids.b.message } })).status).toBe('SENT');
    const forged = twilioRequest(bSms, 'status', { AccountSid: bSms.accountSid, MessageSid: bMsg.providerMessageId!, MessageStatus: 'failed' }, aSms.authToken);
    await agentFor(app).post(forged.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', forged.signature).send(forged.body).expect(403);
    // STOP sent to shop A's number from shop B's customer number only opts out shop A's customers with it.
    const stop = twilioRequest(aSms, 'inbound', inboundParams(aSms, ids.b.phone!, 'STOP'));
    await agentFor(app).post(stop.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', stop.signature).send(stop.body).expect(200);
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: ids.b.customer } })).serviceOptOutSms).toBe(false);
  });
});
