/**
 * QA support (review item 12): a configurable notification grace delay (NOTIFICATION_GRACE_SECONDS) and a dev/test
 * way to activate an SMS account without SQL.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@repairos/db';
import { devActivateSmsAccount, loadNotifyConfig, parseGraceSeconds } from '@repairos/notifications';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONFIG, type AppConfig } from '../src/config';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { agentFor, createTestApp, testConfig } from './helpers';
import { usPhone } from './s2';
import { checkIn, inboundParams, quiesce, tick, twilioRequest } from './s3b';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let shop: OwnerWithShop;

beforeAll(async () => {
  const base = testConfig();
  app = await createTestApp({ notify: { ...base.notify, graceSeconds: 5 } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  await quiesce(adminDb);
  shop = await ownerWithShop(app, { shopName: 'QA Support Shop' });
  const s = (await shop.agent.get('/api/shop/messaging-settings').expect(200)).body;
  await shop.agent.patch('/api/shop/messaging-settings').send({ version: s.version, quietHoursEnabled: false }).expect(200);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

describe('NOTIFICATION_GRACE_SECONDS', () => {
  it('default 60; 0–600; below 60 only in development/test', () => {
    expect(parseGraceSeconds(undefined, false)).toBe(60);
    expect(parseGraceSeconds('5', true)).toBe(5);
    expect(parseGraceSeconds('0', true)).toBe(0);
    expect(parseGraceSeconds('120', false)).toBe(120);
    expect(() => parseGraceSeconds('5', false)).toThrow(/only allowed in development\/test/);
    expect(() => parseGraceSeconds('601', true)).toThrow(/0 to 600/);
    expect(() => parseGraceSeconds('-1', true)).toThrow(/0 to 600/);
    expect(() => parseGraceSeconds('1.5', true)).toThrow(/0 to 600/);
    expect(loadNotifyConfig({ ...process.env, NODE_ENV: 'test', NOTIFICATION_GRACE_SECONDS: '7' }).graceSeconds).toBe(7);
  });

  it('a shortened grace delay sends the automatic message after 5 s instead of 60 s', async () => {
    const acc = await devActivateSmsAccount(adminDb, app.get<AppConfig>(CONFIG).notify.keyring, 'test', { shopId: shop.shopId });
    expect(acc.fromNumber).toBe('+18885550100');
    const t = await checkIn(shop.agent, { phone: usPhone() });
    const start = new Date();
    await tick(app, new Date(start.getTime() + 2_000));
    expect((await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } })).status).toBe('PLANNED');
    await tick(app, new Date(start.getTime() + 6_000));
    expect((await adminDb.message.findFirstOrThrow({ where: { ticketId: t.id } })).status).toBe('SENT');
  });
});

describe('devActivateSmsAccount', () => {
  it('makes a working ACTIVE SMS account (signed inbound webhooks accepted); refuses outside dev/test', async () => {
    const other = await ownerWithShop(app, { shopName: 'QA Activate' });
    const { keyring } = app.get<AppConfig>(CONFIG).notify;
    // A PENDING request from the API is activated in place.
    await other.agent
      .post('/api/shop/messaging-accounts/request')
      .send({ channel: 'SMS', businessDetails: { legalName: 'QA Activate LLC', contactName: 'Q', contactEmail: 'q@example.com' } })
      .expect(201);
    expect((await adminDb.messagingAccount.findFirstOrThrow({ where: { shopId: other.shopId, channel: 'SMS' } })).status).toBe('PENDING');
    const acc = await devActivateSmsAccount(adminDb, keyring, 'development', { shopId: other.shopId, fromNumber: '+18885550199' });
    const rows = await adminDb.messagingAccount.findMany({ where: { shopId: other.shopId, channel: 'SMS' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: acc.accountId, status: 'ACTIVE', fromNumber: '+18885550199', subaccountSid: acc.accountSid });
    const sms = { id: acc.accountId, webhookKey: acc.webhookKey, authToken: acc.authToken, accountSid: acc.accountSid };
    const req = twilioRequest(sms, 'inbound', inboundParams(sms, '+12125550123', 'hello'));
    await agentFor(app).post(req.path).set('Content-Type', 'application/x-www-form-urlencoded').set('X-Twilio-Signature', req.signature).send(req.body).expect(200);
    await expect(devActivateSmsAccount(adminDb, keyring, 'production', { shopId: other.shopId })).rejects.toThrow(/only available in development\/test/);
  });
});

