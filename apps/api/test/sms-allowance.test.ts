/**
 * Backlog leftovers: the trial SMS allowance (every shop until billing exists; BILLING_ASSUME_PAID=1 → plan) and the
 * owners' 80 % / 100 % SMS usage emails (once per month per threshold).
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DEFAULT_SMS_SEGMENTS_PLAN, DEFAULT_SMS_SEGMENTS_TRIAL, type MessagingSettings } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { loadShopCtx } from '@repairos/notifications';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp, testConfig } from './helpers';
import { emailOutboxTo, engineOf, quiesce } from './s3b';

let app: NestExpressApplication;
let adminDb: PrismaClient;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  await quiesce(adminDb);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const allowanceOf = async (o: OwnerWithShop) => ((await o.agent.get('/api/shop/messaging-settings').expect(200)).body as MessagingSettings).smsMonthlyAllowance;

describe('SMS allowance: trial until billing exists', () => {
  it('a shop gets SMS_SEGMENTS_TRIAL; BILLING_ASSUME_PAID=1 gives SMS_SEGMENTS_PLAN; a shop override wins', async () => {
    const trial = await ownerWithShop(app, { shopName: 'Trial Shop' });
    expect(await allowanceOf(trial)).toBe(DEFAULT_SMS_SEGMENTS_TRIAL);
    const base = testConfig();
    const paidApp = await createTestApp({ notify: { ...base.notify, billingAssumePaid: true } });
    try {
      const paid = await ownerWithShop(paidApp, { shopName: 'Paid Demo Shop' });
      expect(await allowanceOf(paid)).toBe(DEFAULT_SMS_SEGMENTS_PLAN);
    } finally {
      await paidApp.close();
    }
    await adminDb.shopMessagingSettings.updateMany({ where: { shopId: trial.shopId }, data: { smsMonthlyAllowance: 7 } });
    expect(await allowanceOf(trial)).toBe(7);
  });
});

describe("owners' SMS usage emails (80 % / 100 %, once per month each)", () => {
  it('80 % → one email; 100 % → one email; further sends → none', async () => {
    const o = await ownerWithShop(app, { shopName: 'Usage Shop' });
    await adminDb.shopMessagingSettings.updateMany({ where: { shopId: o.shopId }, data: { smsMonthlyAllowance: 10, smsOverflowAllowance: 0 } });
    const engine = engineOf(app);
    const now = new Date();
    const charge = async (segments: number) => {
      const m = await adminDb.message.create({ data: { shopId: o.shopId, direction: 'OUTBOUND', channel: 'SMS', status: 'QUEUED', trigger: 'STATUS', to: '+12125550100', body: 'x' } });
      return engine.db(o.shopId).tx(async (tx) => engine.chargeSms(tx, await loadShopCtx(tx, engine.config), { id: m.id, trigger: 'STATUS' }, segments, now));
    };
    await charge(7);
    expect(await emailOutboxTo(o.email)).toHaveLength(0);
    await charge(1); // 8/10 = 80 %
    let mails = await emailOutboxTo(o.email);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe("Usage Shop: 80% of this month's SMS allowance used");
    await charge(1); // 90 %: no second 80 % email
    expect(await emailOutboxTo(o.email)).toHaveLength(1);
    await charge(1); // 100 %
    mails = await emailOutboxTo(o.email);
    expect(mails).toHaveLength(2);
    expect(mails.map((m) => m.subject)).toContain("Usage Shop: this month's SMS allowance is used up");
    expect((await charge(1)).ok).toBe(false); // automatic SMS over the allowance is refused; no more emails
    expect(await emailOutboxTo(o.email)).toHaveLength(2);
  });
});
