/**
 * Sprint 6 foundation: tenant isolation of the billing tables (shop_billing, sms_credit_grants, shop_sms_credits,
 * billing_webhook_events), the SQL trial end matching the contracts helper, the SMS credit ledger, the
 * firstReadyAt trigger (set once), the read-only report transaction, and the read-only guard (402 SHOP_READ_ONLY on
 * every shop-scoped write but the F20 allow-list; GET /api/me reports the access state).
 */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { MeResponse, READ_ONLY_ALLOWED_ACTIONS, trialEndsAtFor } from '@repairos/contracts';
import {
  consumeSmsCredits,
  grantSmsCredits,
  loadBillingSnapshot,
  PrismaClient,
  recordBillingWebhookEvent,
  reportTx,
  ReportTimeoutError,
  returnSmsCredits,
  tenantDb,
} from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTROLLERS } from '../src/app.module';
import { IS_PUBLIC, PERMISSION, SHOP_SCOPED } from '../src/auth/auth-context';
import { READ_ONLY_ACTION } from '../src/billing/read-only.guard';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew, statuses } from './s2';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let a: OwnerWithShop;
let b: OwnerWithShop;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  a = await ownerWithShop(app, { shopName: 'S6 A', timezone: 'America/New_York' });
  b = await ownerWithShop(app, { shopName: 'S6 B' });
  for (const o of [a, b]) {
    await tenantDb(appDb, { shopId: o.shopId }).tx((tx) => grantSmsCredits(tx, { shopId: o.shopId, segments: 10, source: 'SUPPORT', note: 'test' }));
    await tenantDb(appDb, { shopId: o.shopId }).tx((tx) => recordBillingWebhookEvent(tx, `evt_${o.shopId}`, 'invoice.paid', o.shopId));
  }
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

const TABLES = [
  { model: 'shopBilling', table: 'shop_billing', update: '"extraSeats" = 3' },
  { model: 'smsCreditGrant', table: 'sms_credit_grants', update: null },
  { model: 'shopSmsCredits', table: 'shop_sms_credits', update: '"balance" = 999' },
] as const;

type Delegate = { findMany: (args?: unknown) => Promise<{ shopId: string }[]> };

describe('billing tables: isolation', () => {
  for (const { model, table, update } of TABLES) {
    it(`${model}: scoped client sees own rows only; RLS hides and protects shop B rows`, async () => {
      const db = tenantDb(appDb, { shopId: a.shopId, userId: a.userId });
      const rows = await (db.client as unknown as Record<string, Delegate>)[model]!.findMany();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.shopId === a.shopId)).toBe(true);
      expect(await appDb.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}"`)).toEqual([]);
      const inA = <T>(fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) =>
        appDb.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.shop_id', ${a.shopId}, true)`;
          return fn(tx);
        });
      expect(await inA((tx) => tx.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}" WHERE "shopId" = $1`, b.shopId))).toEqual([]);
      if (update) expect(await inA((tx) => tx.$executeRawUnsafe(`UPDATE "${table}" SET ${update} WHERE "shopId" = $1`, b.shopId))).toBe(0);
      await expect(inA((tx) => tx.$executeRawUnsafe(`DELETE FROM "${table}"`))).rejects.toThrow(/permission denied/);
    });
  }

  it('sms_credit_grants is append-only and shop_sms_credits only allows a balance update', async () => {
    const inA = <T>(fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) =>
      appDb.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.shop_id', ${a.shopId}, true)`;
        return fn(tx);
      });
    await expect(inA((tx) => tx.$executeRaw`UPDATE sms_credit_grants SET segments = 1`)).rejects.toThrow(/permission denied/);
    await expect(inA((tx) => tx.$executeRaw`UPDATE shop_sms_credits SET "shopId" = 'x'`)).rejects.toThrow(/permission denied/);
    await expect(inA((tx) => tx.$executeRaw`INSERT INTO shop_billing (id, "shopId", "trialEndsAt", "updatedAt") VALUES ('evil', ${b.shopId}, now(), now())`)).rejects.toThrow(
      /row-level security|duplicate|unique/,
    );
  });

  it('billing_webhook_events: readable only with the shop context, written only through the DEFINER functions', async () => {
    expect(await adminDb.billingWebhookEvent.count({ where: { shopId: a.shopId } })).toBe(1);
    expect(await appDb.$queryRawUnsafe<unknown[]>('SELECT 1 FROM "billing_webhook_events"')).toEqual([]);
    const own = await tenantDb(appDb, { shopId: a.shopId }).client.billingWebhookEvent.findMany();
    expect(own.map((e) => e.eventId)).toEqual([`evt_${a.shopId}`]);
    await expect(appDb.$executeRaw`INSERT INTO billing_webhook_events (id, "eventId", type) VALUES ('x', 'y', 'z')`).rejects.toThrow(/permission denied/);
    // A duplicate event id is recorded once.
    expect(await tenantDb(appDb, { shopId: a.shopId }).tx((tx) => recordBillingWebhookEvent(tx, `evt_${a.shopId}`, 'invoice.paid', a.shopId))).toBe(false);
  });
});

describe('billing defaults and helpers', () => {
  it('a new shop is TRIALING until the end of the 14th shop-local day (SQL matches contracts)', async () => {
    const row = await tenantDb(appDb, { shopId: a.shopId }).tx((tx) => loadBillingSnapshot(tx, a.shopId));
    const shop = await adminDb.shop.findUniqueOrThrow({ where: { id: a.shopId } });
    expect(row).toMatchObject({ exists: true, status: 'TRIALING', timezone: 'America/New_York' });
    expect(row!.trialEndsAt.toISOString()).toBe(trialEndsAtFor(shop.createdAt, shop.timezone).toISOString());
    for (const [start, tz] of [
      ['2026-03-01T12:00:00Z', 'America/New_York'],
      ['2026-10-20T23:30:00Z', 'Europe/London'],
      ['2026-12-31T20:00:00Z', 'Asia/Karachi'],
    ] as const) {
      const [sql] = await adminDb.$queryRaw<{ t: Date }[]>`SELECT app_trial_ends_at(${new Date(start)}::timestamptz, ${tz}) AS t`;
      expect(sql!.t.toISOString(), `${start} ${tz}`).toBe(trialEndsAtFor(new Date(start), tz).toISOString());
    }
  });

  it('SMS credits: a bundle session is granted once; consumption never goes below zero; returns add back', async () => {
    const db = tenantDb(appDb, { shopId: b.shopId });
    const g1 = await db.tx((tx) => grantSmsCredits(tx, { shopId: b.shopId, segments: 1000, source: 'BUNDLE', stripeCheckoutSessionId: `cs_${b.shopId}`, amountMinor: 1500, currency: 'USD' }));
    const g2 = await db.tx((tx) => grantSmsCredits(tx, { shopId: b.shopId, segments: 1000, source: 'BUNDLE', stripeCheckoutSessionId: `cs_${b.shopId}`, amountMinor: 1500, currency: 'USD' }));
    expect(g1).toEqual({ granted: true, balance: 1010 });
    expect(g2).toEqual({ granted: false, balance: 1010 });
    expect(await db.tx((tx) => consumeSmsCredits(tx, b.shopId, 1005))).toBe(1005);
    expect(await db.tx((tx) => consumeSmsCredits(tx, b.shopId, 10))).toBe(5);
    expect(await db.tx((tx) => consumeSmsCredits(tx, b.shopId, 1))).toBe(0);
    await db.tx((tx) => returnSmsCredits(tx, b.shopId, 2));
    expect((await adminDb.shopSmsCredits.findUniqueOrThrow({ where: { shopId: b.shopId } })).balance).toBe(2);
  });

  it('firstReadyAt / firstReadyAssigneeUserId are set once, on the first move into a READY status', async () => {
    const st = await statuses(a.agent);
    const ready = Object.values(st).find((s) => s.category === 'READY')!;
    const inProgress = Object.values(st).find((s) => s.category === 'OPEN')!;
    const t = await checkInNew(a.agent);
    expect((await adminDb.ticket.findUniqueOrThrow({ where: { id: t.id } })).firstReadyAt).toBeNull();
    await a.agent.post(`/api/tickets/${t.id}/assign`).send({ userId: a.userId }).expect(200);
    await a.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: ready.id }).expect(200);
    const first = await adminDb.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(first.firstReadyAt).not.toBeNull();
    expect(first.firstReadyAssigneeUserId).toBe(a.userId);
    await a.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: inProgress.id }).expect(200);
    await a.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: ready.id }).expect(200);
    expect((await adminDb.ticket.findUniqueOrThrow({ where: { id: t.id } })).firstReadyAt!.getTime()).toBe(first.firstReadyAt!.getTime());
    // ready_asc lists it.
    const list = (await a.agent.get('/api/tickets?sort=ready_asc&limit=50').expect(200)).body.items as { id: string }[];
    expect(list.map((x) => x.id)).toContain(t.id);
  });

  it('reportTx is read-only and maps a statement timeout to ReportTimeoutError', async () => {
    const db = tenantDb(appDb, { shopId: a.shopId });
    expect(await reportTx(db, async (tx) => (await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM tickets`)[0]!.n)).toBeGreaterThanOrEqual(0);
    await expect(reportTx(db, (tx) => tx.$executeRaw`UPDATE tickets SET "updatedAt" = now()`)).rejects.toThrow(/read-only/);
    await expect(reportTx(db, (tx) => tx.$queryRaw`SELECT pg_sleep(1)`, { statementTimeoutMs: 50 })).rejects.toBeInstanceOf(ReportTimeoutError);
  });
});

describe('read-only guard', () => {
  it('the allow-list is exactly the F20 routes, each naming a READ_ONLY_ALLOWED_ACTIONS entry', () => {
    const allowed: string[] = [];
    for (const controller of CONTROLLERS) {
      const proto = controller.prototype as unknown as Record<string, object>;
      for (const key of Object.getOwnPropertyNames(proto)) {
        const h = proto[key]!;
        if (key === 'constructor' || typeof h !== 'function') continue;
        const m = Reflect.getMetadata(METHOD_METADATA, h) as RequestMethod | undefined;
        if (m === undefined || Reflect.getMetadata(IS_PUBLIC, h)) continue;
        const action = Reflect.getMetadata(READ_ONLY_ACTION, h) as string | undefined;
        if (!action) continue;
        expect(READ_ONLY_ALLOWED_ACTIONS as readonly string[]).toContain(action);
        expect(Reflect.getMetadata(PERMISSION, h) || Reflect.getMetadata(SHOP_SCOPED, h)).toBeTruthy();
        allowed.push(`${controller.name}.${key}:${action}`);
      }
    }
    expect(allowed.sort()).toEqual(
      [
        // Sprint 6 billing: everything under /api/billing (the owner can always pay).
        ...[
          'bundleCheckout',
          'changePlan',
          'checkout',
          'portal',
          'resume',
          'setSeats',
          'sync',
          'testAction',
        ].map((k) => `BillingController.${k}:billing`),
        'CustomersController.erase:customer_privacy',
        // Sprint 7: the first-sign-in welcome (membership only) and Contact support (CS1.4).
        'AccountController.welcomeSeen:auth',
        'BetaController.supportRequest:support',
        'InvoicePrintController.log:print_log',
        'NotificationSettingsController.preview:read',
        'PaymentPrintController.log:print_log',
        'ProductIoController.labelsPrintData:read',
        'ReceiptLabelsController.receiptLabels:read',
        'RefundPrintController.log:print_log',
        'RegisterSessionPrintController.log:print_log',
        'RegisterSessionsController.close:register_close',
        'RegisterSessionsController.closeCheck:register_close',
        'SalesController.preview:read',
        'StaffController.deactivate:staff_deactivate',
        'TicketPrintController.log:print_log',
        'TicketsController.reveal:read',
        'TimeclockController.clockOut:clock_out',
      ].sort(),
    );
  });

  it('FULL shop: /api/me reports the trial; writes work', async () => {
    const me = MeResponse.parse((await a.agent.get('/api/me').expect(200)).body);
    expect(me.billing).toMatchObject({ mode: 'FULL', reason: null, status: 'TRIALING', trialDaysLeft: 14, isOwnerBilling: true });
    expect(me.deployment?.billingProvider).toBe('fake');
    await a.agent.patch('/api/shop').send({ name: 'S6 A renamed' }).expect(200);
  });

  it('trial ended: writes are 402 SHOP_READ_ONLY; reads, allow-listed writes and signed-in routes still work', async () => {
    const c = await ownerWithShop(app, { shopName: 'S6 C' });
    await adminDb.shopBilling.update({ where: { shopId: c.shopId }, data: { trialEndsAt: new Date(Date.now() - 60_000) } });
    const me = MeResponse.parse((await c.agent.get('/api/me').expect(200)).body);
    expect(me.billing).toMatchObject({ mode: 'READ_ONLY', reason: 'TRIAL_ENDED', status: 'TRIAL_ENDED' });
    expect(me.billing!.banner).toMatchObject({ kind: 'TRIAL_ENDED' });
    const res = await c.agent.patch('/api/shop').send({ name: 'Nope' }).expect(402);
    expect(res.body).toMatchObject({ code: 'SHOP_READ_ONLY', details: { reason: 'TRIAL_ENDED' } });
    await c.agent.post('/api/customers').send({ firstName: 'X', lastName: 'Y', phone: '+12125550123' }).expect(402);
    await c.agent.get('/api/shop').expect(200);
    await c.agent.get('/api/tickets').expect(200);
    // Allow-listed: clock-out reaches its handler (409/422 "not clocked in", never 402).
    const out = await c.agent.post('/api/timeclock/clock-out').send({});
    expect(out.status).not.toBe(402);
    // Signed-in only: creating another shop is not blocked by the guard (the shop-creation rule belongs to billing).
    const created = await c.agent.post('/api/shops').send({ name: 'S6 C2', country: 'US' });
    expect(created.status).not.toBe(402);
    // Subscribing again unlocks on the next request.
    await adminDb.shopBilling.update({ where: { shopId: c.shopId }, data: { status: 'ACTIVE', stripeSubscriptionId: `sub_${c.shopId}` } });
    await c.agent.patch('/api/shop').send({ name: 'S6 C paid' }).expect(200);
  });

  it('COMPLIMENTARY shops are FULL', async () => {
    const d = await ownerWithShop(app, { shopName: 'S6 D' });
    await adminDb.shopBilling.update({ where: { shopId: d.shopId }, data: { status: 'COMPLIMENTARY', trialEndsAt: new Date(Date.now() - 86_400_000) } });
    const me = MeResponse.parse((await d.agent.get('/api/me').expect(200)).body);
    expect(me.billing).toMatchObject({ mode: 'FULL', status: 'COMPLIMENTARY' });
  });
});
