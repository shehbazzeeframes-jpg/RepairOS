/**
 * Sprint 6 Part B billing through the API with BILLING_PROVIDER=fake (the staging default, R2): the subscribe flow
 * (keeps the trial, two tabs), the test checkout / portal / test controls through the same `applySubscription`, seats,
 * annual, bundles and SMS credits, the read-only state machine, the seat limit, the extra-shop rule (F28), the daily
 * job (trial emails, derived transitions, reconciliation), the support scripts and route permissions.
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  BillingDetails,
  BillingStatusResponse,
  FakeBillingActionResult,
  FakeCheckoutSession,
  MeResponse,
  type TicketMessage,
} from '@repairos/contracts';
import { billingDueShops, billingFakeShops, PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BillingAccessService } from '../src/billing/billing-access.service';
import type { BillingCore } from '../src/billing/billing-core';
import { BillingJobsService } from '../src/billing/billing-jobs.service';
import { BILLING_CORE } from '../src/billing/billing.service';
import {
  adjustSmsCredits,
  clearFakeBillingIds,
  extendTrial,
  setComplimentary,
  SupportActionError,
} from '../src/billing/support';
import { addMember, emailsTo, ownerWithShop, type OwnerWithShop } from './fixtures';
import { type Agent, createTestApp, uniqueEmail } from './helpers';
import {
  activateAccount,
  afterGrace,
  checkIn,
  messagesOf,
  patchSettings,
  quiesce,
  tick,
} from './s3b';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

const key = () => ({ 'Idempotency-Key': randomUUID() });
const details = async (agent: Agent) =>
  BillingDetails.parse((await agent.get('/api/billing').expect(200)).body);
const sessionOf = (url: string) => new URL(url).searchParams.get('session')!;
const auditsOf = (shopId: string, action: string) =>
  adminDb.auditLog.findMany({ where: { shopId, action }, orderBy: { createdAt: 'asc' } });

async function test(
  agent: Agent,
  action: string,
  body: Record<string, unknown> = {},
  status = 200,
) {
  const res = await agent.post(`/api/billing/test/${action}`).send(body).expect(status);
  return status === 200 ? FakeBillingActionResult.parse(res.body) : res.body;
}

/** Subscribe through the fake checkout (monthly unless given). */
async function subscribe(o: OwnerWithShop, interval: 'month' | 'year' = 'month') {
  const { url } = (
    await o.agent.post('/api/billing/checkout').set(key()).send({ interval }).expect(200)
  ).body as { url: string };
  const r = (await test(o.agent, 'checkout_pay', {
    sessionId: sessionOf(url),
  })) as FakeBillingActionResult;
  return { url, result: r };
}

describe('billing page and permissions', () => {
  it('owner: trial details with display prices and test controls; manager: status only; billing routes need billing.manage', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill A' });
    const d = await details(o.agent);
    expect(d).toMatchObject({
      provider: 'fake',
      status: 'TRIALING',
      effectiveStatus: 'TRIALING',
      mode: 'FULL',
      priceRegion: 'US',
      hasSubscription: false,
      canManage: true,
      seats: { used: 1, included: 5, extra: 0, limit: 5 },
      sms: { used: 0, allowance: 50, credits: 0 },
      actions: {
        subscribe: true,
        managePortal: false,
        switchToAnnual: false,
        changeSeats: false,
        buySmsBundle: false,
        resume: false,
      },
    });
    expect(d.prices).toMatchObject({ currency: 'USD', standard: { month: 5000, year: 48000 } });
    expect(d.trial).toMatchObject({ daysLeft: 14, daysUsed: 0 });
    expect(d.test).toMatchObject({
      checkout_pay: true,
      end_trial_now: true,
      make_next_payment_fail: false,
      grant_credits: true,
    });

    const m = await addMember(app, adminDb, o.shopId, 'MANAGER');
    await m.agent.get('/api/billing').expect(403);
    await m.agent.post('/api/billing/checkout').set(key()).send({ interval: 'month' }).expect(403);
    await m.agent.post('/api/billing/test/end_trial_now').send({}).expect(403);
    const st = BillingStatusResponse.parse(
      (await m.agent.get('/api/billing/status').expect(200)).body,
    );
    expect(st).toMatchObject({
      canManage: false,
      seats: { used: 2, limit: 5 },
      effectiveStatus: 'TRIALING',
    });
  });

  it('writes need an Idempotency-Key (UUID); unknown test actions are 404', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill keys' });
    expect(
      (await o.agent.post('/api/billing/checkout').send({ interval: 'month' }).expect(400)).body
        .code,
    ).toBe('IDEMPOTENCY_KEY_REQUIRED');
    await o.agent
      .post('/api/billing/checkout')
      .set('Idempotency-Key', 'nope')
      .send({ interval: 'month' })
      .expect(400);
    await o.agent.post('/api/billing/test/teleport').send({}).expect(404);
  });
});

describe('subscribe (B2) with the fake provider', () => {
  it('keeps the remaining trial (F21), expires the earlier tab (F22), applies through the state machine and audits', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill sub' });
    const before = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    const tab1 = (
      await o.agent.post('/api/billing/checkout').set(key()).send({ interval: 'month' }).expect(200)
    ).body as { url: string };
    expect(tab1.url).toMatch(
      /^http:\/\/localhost:3000\/settings\/billing\/test-checkout\?session=fcs_/,
    );
    // Fits the return URL's session_id (Stripe ids are at most 255 characters).
    expect(sessionOf(tab1.url).length).toBeLessThanOrEqual(255);
    const k = key();
    const tab2 = (
      await o.agent.post('/api/billing/checkout').set(k).send({ interval: 'month' }).expect(200)
    ).body as { url: string };
    // Same Idempotency-Key → same session (no second audit row).
    const again = (
      await o.agent.post('/api/billing/checkout').set(k).send({ interval: 'month' }).expect(200)
    ).body as { url: string };
    expect(again.url).toBe(tab2.url);
    const s1 = FakeCheckoutSession.parse(
      (
        await o.agent
          .get(`/api/billing/test/checkout?session=${encodeURIComponent(sessionOf(tab1.url))}`)
          .expect(200)
      ).body,
    );
    expect(s1).toMatchObject({
      kind: 'subscription',
      expired: true,
      amountMinor: 5000,
      currency: 'USD',
      shopName: 'Bill sub',
    });
    expect(s1.firstChargeAt).toBe(before.trialEndsAt.toISOString());
    // The replaced tab can't be paid.
    expect(
      (await test(o.agent, 'checkout_pay', { sessionId: sessionOf(tab1.url) }, 409)).code,
    ).toBe('CONFLICT');
    // A forged or other shop's session is not found.
    const other = await ownerWithShop(app, { shopName: 'Bill other' });
    await other.agent
      .get(`/api/billing/test/checkout?session=${encodeURIComponent(sessionOf(tab2.url))}`)
      .expect(404);
    await o.agent.get(`/api/billing/test/checkout?session=fcs_${'x'.repeat(20)}.abc`).expect(404);

    const declined = (await test(o.agent, 'checkout_fail', {
      sessionId: sessionOf(tab2.url),
    })) as FakeBillingActionResult;
    expect(declined).toMatchObject({ ok: false, declined: true, redirectUrl: null });
    const paid = (await test(o.agent, 'checkout_pay', {
      sessionId: sessionOf(tab2.url),
    })) as FakeBillingActionResult;
    expect(paid.redirectUrl).toBe(
      `http://localhost:3000/settings/billing?checkout=success&session_id=${encodeURIComponent(sessionOf(tab2.url))}`,
    );
    // The success page's sync is harmless after the fact.
    await o.agent
      .post('/api/billing/sync')
      .send({ sessionId: sessionOf(tab2.url) })
      .expect(200);

    const row = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    expect(row).toMatchObject({
      status: 'TRIALING',
      stripeStatus: 'trialing',
      interval: 'month',
      priceRegion: 'US',
      hasPaymentMethod: true,
      pendingCheckoutSessionId: null,
    });
    expect(row.stripeCustomerId).toBe(`fcus_${o.shopId}`);
    expect(row.trialEndsAt.toISOString()).toBe(before.trialEndsAt.toISOString());
    const d = await details(o.agent);
    expect(d).toMatchObject({
      hasSubscription: true,
      effectiveStatus: 'TRIALING',
      trial: null,
      actions: { subscribe: false, changeSeats: true, switchToAnnual: true, managePortal: true },
    });
    expect(d.nextPayment).toMatchObject({ amountMinor: 5000, currency: 'USD' });
    expect(d.sms.allowance).toBe(300);

    expect(await auditsOf(o.shopId, 'billing.checkout_started')).toHaveLength(2);
    const [subscribed] = await auditsOf(o.shopId, 'billing.subscribed');
    expect(subscribed).toMatchObject({
      actorUserId: o.userId,
      entityType: 'ShopBilling',
      after: { interval: 'month', priceRegion: 'US' },
    });
    // TRIALING → TRIALING: no status change row.
    expect(await auditsOf(o.shopId, 'billing.status_changed')).toHaveLength(0);
    expect(
      (
        await o.agent
          .post('/api/billing/checkout')
          .set(key())
          .send({ interval: 'month' })
          .expect(409)
      ).body.code,
    ).toBe('SUBSCRIPTION_EXISTS');
    await o.agent
      .post('/api/billing/portal')
      .expect(200)
      .expect((r) => expect(r.body.url).toBe('http://localhost:3000/settings/billing/test-portal'));
  });

  it('less than 48 h of trial left: charged now (ACTIVE)', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill late' });
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { trialEndsAt: new Date(Date.now() + 24 * 3_600_000) },
    });
    const { url } = await subscribe(o, 'year');
    const s = FakeCheckoutSession.parse(
      (
        await o.agent
          .get(`/api/billing/test/checkout?session=${encodeURIComponent(sessionOf(url))}`)
          .expect(200)
      ).body,
    );
    expect(s).toMatchObject({ firstChargeAt: null, amountMinor: 48000, interval: 'year' });
    const row = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    expect(row).toMatchObject({ status: 'ACTIVE', stripeStatus: 'active', interval: 'year' });
    const [changed] = await auditsOf(o.shopId, 'billing.status_changed');
    expect(changed).toMatchObject({
      actorUserId: null,
      before: { status: 'TRIALING' },
      after: { status: 'ACTIVE' },
    });
    // Annual can't go back to monthly (F27).
    expect(
      (await o.agent.post('/api/billing/plan').set(key()).send({ interval: 'year' }).expect(409))
        .body.code,
    ).toBe('PLAN_CHANGE_NOT_ALLOWED');
  });
});

describe('plan, seats and the subscription lifecycle (B3, B4, B6)', () => {
  let o: OwnerWithShop;
  beforeAll(async () => {
    o = await ownerWithShop(app, {
      shopName: 'Bill life',
      country: 'GB',
      timezone: 'Europe/London',
    });
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { trialEndsAt: new Date(Date.now() + 3_600_000) },
    });
    await subscribe(o);
  });

  it('monthly → annual with a proration preview (G11)', async () => {
    const p = (await o.agent.get('/api/billing/plan/preview?interval=year').expect(200)).body;
    expect(p).toMatchObject({ currency: 'GBP', nextAmountMinor: 38400 });
    expect(p.amountDueNowMinor).toBeGreaterThan(0);
    expect(p.amountDueNowMinor).toBeLessThanOrEqual(38400);
    expect(p.creditMinor).toBeGreaterThan(0);
    const d = BillingDetails.parse(
      (await o.agent.post('/api/billing/plan').set(key()).send({ interval: 'year' }).expect(200))
        .body,
    );
    expect(d).toMatchObject({ interval: 'year', status: 'ACTIVE' });
    const [a] = await auditsOf(o.shopId, 'billing.plan_changed');
    expect(a).toMatchObject({
      actorUserId: o.userId,
      before: { interval: 'month' },
      after: { interval: 'year' },
    });
  });

  it('extra users (F29): preview, add, stale version, seat limit follows, SEATS_IN_USE on a cut', async () => {
    let d = await details(o.agent);
    const pv = (await o.agent.get('/api/billing/seats/preview?extraSeats=2').expect(200)).body;
    expect(pv).toMatchObject({ currency: 'GBP', nextAmountMinor: 38400 + 2 * 3840 });
    expect(
      (
        await o.agent
          .put('/api/billing/seats')
          .set(key())
          .send({ extraSeats: 2, version: d.version - 1 })
          .expect(409)
      ).body.code,
    ).toBe('STALE_RECORD');
    d = BillingDetails.parse(
      (
        await o.agent
          .put('/api/billing/seats')
          .set(key())
          .send({ extraSeats: 2, version: d.version })
          .expect(200)
      ).body,
    );
    expect(d.seats).toMatchObject({ limit: 7, extra: 2 });
    const [a] = await auditsOf(o.shopId, 'billing.seats_changed');
    expect(a).toMatchObject({ before: { extraSeats: 0 }, after: { extraSeats: 2 } });
    for (let i = 0; i < 6; i++) await addMember(app, adminDb, o.shopId, 'TECHNICIAN');
    // 7 used of 7: inviting an 8th is refused with the plan's limit; a cut to 1 extra is refused.
    const inv = await o.agent
      .post('/api/staff/invites')
      .send({ email: uniqueEmail('x'), role: 'TECHNICIAN' })
      .expect(403);
    expect(inv.body).toMatchObject({
      code: 'SEAT_LIMIT_REACHED',
      details: { limit: 7, canAddSeats: true, isTrial: false },
      message: 'Your plan includes 7 users. Add users in Settings → Billing.',
    });
    const cut = await o.agent
      .put('/api/billing/seats')
      .set(key())
      .send({ extraSeats: 1, version: d.version })
      .expect(409);
    expect(cut.body).toMatchObject({
      code: 'SEATS_IN_USE',
      message: 'You have 7 users. Deactivate 1 before removing a seat.',
      details: { used: 7, newLimit: 6, mustRemove: 1 },
    });
    expect((await o.agent.get('/api/staff').expect(200)).body.seats).toEqual({ used: 7, limit: 7 });
    await o.agent.get('/api/billing/seats/preview?extraSeats=21').expect(400);
  });

  it('cancel at period end → resume; payment fails → grace → read-only → recovered; period end → CANCELED', async () => {
    await test(o.agent, 'cancel_at_period_end');
    let d = await details(o.agent);
    expect(d).toMatchObject({
      cancelAtPeriodEnd: true,
      actions: { resume: true },
      banner: { kind: 'CANCEL_SCHEDULED' },
    });
    expect(d.cancelAt).not.toBeNull();
    d = BillingDetails.parse((await o.agent.post('/api/billing/resume').expect(200)).body);
    expect(d.cancelAtPeriodEnd).toBe(false);
    expect(await auditsOf(o.shopId, 'billing.cancel_scheduled')).toHaveLength(1);
    expect(await auditsOf(o.shopId, 'billing.resumed')).toHaveLength(1);

    await test(o.agent, 'make_next_payment_fail');
    d = await details(o.agent);
    expect(d).toMatchObject({
      status: 'PAST_DUE',
      mode: 'FULL',
      banner: { kind: 'PAYMENT_FAILED_GRACE' },
    });
    expect(d.graceEndsAt).not.toBeNull();
    await test(o.agent, 'skip_past_due_14_days');
    d = await details(o.agent);
    expect(d).toMatchObject({ mode: 'READ_ONLY', reason: 'PAYMENT_FAILED', sms: { allowance: 0 } });
    expect(d.readOnlySince).not.toBeNull();
    const blocked = await o.agent.patch('/api/shop').send({ name: 'Nope' }).expect(402);
    expect(blocked.body.details).toEqual({ reason: 'PAYMENT_FAILED' });
    // Every billing route stays allowed in read-only.
    await test(o.agent, 'pay_failed_payment');
    d = await details(o.agent);
    expect(d).toMatchObject({ status: 'ACTIVE', mode: 'FULL', pastDueSince: null });
    await o.agent.patch('/api/shop').send({ name: 'Bill life' }).expect(200);

    await test(o.agent, 'cancel_at_period_end');
    await test(o.agent, 'end_period_now');
    d = await details(o.agent);
    expect(d).toMatchObject({
      status: 'CANCELED',
      mode: 'READ_ONLY',
      reason: 'CANCELED',
      hasSubscription: false,
      actions: { subscribe: true },
    });
    const statuses = (await auditsOf(o.shopId, 'billing.status_changed')).map(
      (a) => (a.after as { status: string }).status,
    );
    expect(statuses).toEqual(['ACTIVE', 'PAST_DUE', 'ACTIVE', 'CANCELED']);
    // Resubscribe after cancellation: no trial again (B2.7), charged now.
    await subscribe(o);
    expect(
      await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } }),
    ).toMatchObject({ status: 'ACTIVE', stripeStatus: 'active' });
  });
});

describe('SMS bundles and credits (B7, F31, F32)', () => {
  it('trial: SUBSCRIPTION_REQUIRED; subscribed: one bundle credited once; credits pay for SMS after the allowance', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill sms' });
    expect(
      (await o.agent.post('/api/billing/sms-bundles/checkout').set(key()).send({}).expect(409)).body
        .code,
    ).toBe('SUBSCRIPTION_REQUIRED');
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { trialEndsAt: new Date(Date.now() + 3_600_000) },
    });
    await subscribe(o);
    const { url } = (
      await o.agent.post('/api/billing/sms-bundles/checkout').set(key()).send({}).expect(200)
    ).body as { url: string };
    const s = FakeCheckoutSession.parse(
      (
        await o.agent
          .get(`/api/billing/test/checkout?session=${encodeURIComponent(sessionOf(url))}`)
          .expect(200)
      ).body,
    );
    expect(s).toMatchObject({
      kind: 'sms_bundle',
      segments: 1000,
      amountMinor: 1500,
      currency: 'USD',
    });
    expect((await test(o.agent, 'checkout_pay', { sessionId: sessionOf(url) }, 409)).code).toBe(
      'CONFLICT',
    );
    const r = (await test(o.agent, 'sms_bundle_pay', {
      sessionId: sessionOf(url),
    })) as FakeBillingActionResult;
    expect(r.redirectUrl).toContain('/settings/billing?bundle=success&session_id=');
    expect(r.status.sms.credits).toBe(1000);
    // Paying (or syncing) the same session again never credits twice.
    await test(o.agent, 'sms_bundle_pay', { sessionId: sessionOf(url) });
    await o.agent
      .post('/api/billing/sync')
      .send({ sessionId: sessionOf(url) })
      .expect(200);
    expect(
      (await adminDb.shopSmsCredits.findUniqueOrThrow({ where: { shopId: o.shopId } })).balance,
    ).toBe(1000);
    const [audit] = await auditsOf(o.shopId, 'billing.sms_bundle_purchased');
    expect(audit).toMatchObject({ after: { segments: 1000, amountMinor: 1500, currency: 'USD' } });
    expect(await auditsOf(o.shopId, 'billing.sms_bundle_purchased')).toHaveLength(1);

    // Allowance used up (override 0): a manual SMS is paid from credits.
    await activateAccount(adminDb, app, o.shopId);
    await patchSettings(o.agent, { quietHoursEnabled: false });
    await adminDb.shopMessagingSettings.update({
      where: { shopId: o.shopId },
      data: { smsMonthlyAllowance: 0, smsOverflowAllowance: 0 },
    });
    const t = await checkIn(o.agent, { email: `c-${Date.now()}@example.com` });
    const m = (
      await o.agent
        .post(`/api/tickets/${t.id}/messages`)
        .send({ templateKey: 'general_update', channel: 'SMS' })
        .expect(201)
    ).body as TicketMessage;
    const row = await adminDb.message.findUniqueOrThrow({ where: { id: m.id } });
    expect(row).toMatchObject({ channel: 'SMS', segmentsCharged: 0, overflowCharged: 0 });
    expect(row.creditCharged).toBe(row.segments ?? 0);
    expect(
      (await adminDb.shopSmsCredits.findUniqueOrThrow({ where: { shopId: o.shopId } })).balance,
    ).toBe(1000 - (row.segments ?? 0));
    const month = await adminDb.smsUsageMonth.findFirstOrThrow({ where: { shopId: o.shopId } });
    expect(month.creditSegments).toBe(row.segments);
  });

  it('PK shops: no bundles (SMS_BUNDLE_UNAVAILABLE), PK prices in USD', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill PK', country: 'PK' });
    const d = await details(o.agent);
    expect(d).toMatchObject({
      priceRegion: 'PK',
      prices: { currency: 'USD', smsBundle: null },
      smsBundle: { available: false },
    });
    expect(
      (await o.agent.post('/api/billing/sms-bundles/checkout').set(key()).send({}).expect(409)).body
        .code,
    ).toBe('SMS_BUNDLE_UNAVAILABLE');
  });

  it('read-only shops send no queued customer messages ("Not sent: shop read-only")', async () => {
    await quiesce(adminDb); // the scheduler works across shops: only this test's message is due
    const o = await ownerWithShop(app, { shopName: 'Bill ro msg' });
    await activateAccount(adminDb, app, o.shopId);
    await patchSettings(o.agent, { quietHoursEnabled: false });
    const t = await checkIn(o.agent, { email: `ro-${Date.now()}@example.com` });
    await tick(app, new Date());
    const [planned] = await messagesOf(adminDb, { ticketId: t.id });
    expect(planned!.status).toBe('PLANNED');
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { trialEndsAt: new Date(Date.now() - 1000) },
    });
    await tick(app, afterGrace());
    const [after] = await messagesOf(adminDb, { ticketId: t.id });
    expect(after).toMatchObject({
      status: 'SKIPPED',
      skipReason: 'SHOP_READ_ONLY',
      segmentsCharged: 0,
    });
  });
});

describe('seat limit in the trial and the extra-shop rule (F28)', () => {
  it('trial: 5 users, isTrial details; reactivation is checked too', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill seats' });
    const members = [];
    for (let i = 0; i < 4; i++) members.push(await addMember(app, adminDb, o.shopId, 'TECHNICIAN'));
    const res = await o.agent
      .post('/api/staff/invites')
      .send({ email: uniqueEmail('y'), role: 'TECHNICIAN' })
      .expect(403);
    expect(res.body).toMatchObject({
      code: 'SEAT_LIMIT_REACHED',
      details: { limit: 5, canAddSeats: false, isTrial: true },
      message: 'Your trial includes 5 users. Extra users are available after you subscribe.',
    });
    await o.agent.post(`/api/staff/${members[0]!.membershipId}/deactivate`).send({}).expect(200);
    await o.agent
      .post('/api/staff/invites')
      .send({ email: uniqueEmail('z'), role: 'TECHNICIAN' })
      .expect(201);
    expect(
      (await o.agent.post(`/api/staff/${members[0]!.membershipId}/reactivate`).send({}).expect(403))
        .body.code,
    ).toBe('SEAT_LIMIT_REACHED');
  });

  it('a second shop needs the first paid for; /api/me says why', async () => {
    const o = await ownerWithShop(app, { shopName: 'First shop' });
    let me = MeResponse.parse((await o.agent.get('/api/me').expect(200)).body);
    expect(me.shopCreation).toEqual({
      allowed: false,
      reason: 'UNPAID_SHOP',
      blockingShop: { id: o.shopId, name: 'First shop' },
    });
    const blocked = await o.agent
      .post('/api/shops')
      .send({ name: 'Second', country: 'US' })
      .expect(403);
    expect(blocked.body).toMatchObject({
      code: 'SHOP_LIMIT_REACHED',
      message: 'Subscribe First shop before creating another shop.',
      details: { reason: 'UNPAID_SHOP', blockingShop: { id: o.shopId } },
    });
    await subscribe(o);
    me = MeResponse.parse((await o.agent.get('/api/me').expect(200)).body);
    expect(me.shopCreation).toEqual({ allowed: true, reason: null, blockingShop: null });
    const second = (
      await o.agent.post('/api/shops').send({ name: 'Second', country: 'US' }).expect(201)
    ).body as { id: string };
    // The second shop has its own trial; it now blocks a third.
    expect(
      await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: second.id } }),
    ).toMatchObject({ status: 'TRIALING', stripeCustomerId: null });
    me = MeResponse.parse((await o.agent.get('/api/me').expect(200)).body);
    expect(me.shopCreation).toMatchObject({
      allowed: false,
      reason: 'UNPAID_SHOP',
      blockingShop: { id: second.id },
    });
    // Review fix 11: /api/me reads the owned shops' billing in one query, not a transaction per owned shop.
    // PERF-01: that one read is in /api/me's own transaction (`inTx`), not a transaction of its own (`forShop`).
    const access = app.get(BillingAccessService);
    const spy = vi.spyOn(access, 'inTx');
    const own = vi.spyOn(access, 'forShop');
    try {
      await o.agent.get('/api/me').expect(200);
      expect(spy).toHaveBeenCalledTimes(1); // the active shop's banner only
      expect(own).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      own.mockRestore();
    }
  });
});

describe('daily billing job', () => {
  it('trial reminder 3 days before and the ended email once each; the derived transition is audited once', async () => {
    const jobs = app.get(BillingJobsService);
    const o = await ownerWithShop(app, {
      shopName: 'Bill daily',
      country: 'GB',
      timezone: 'Europe/London',
    });
    const co = await addMember(app, adminDb, o.shopId, 'OWNER');
    const mgr = await addMember(app, adminDb, o.shopId, 'MANAGER');
    const row = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    const early = new Date(row.trialEndsAt.getTime() - 5 * 86_400_000);
    expect((await jobs.runForShop(o.shopId, early)).reminder).toBe(false);
    const due = new Date(row.trialEndsAt.getTime() - 2.5 * 86_400_000);
    expect((await jobs.runForShop(o.shopId, due)).reminder).toBe(true);
    expect((await jobs.runForShop(o.shopId, due)).reminder).toBe(false);
    const [mail] = await emailsTo(o.email);
    expect(mail?.subject).toMatch(/^Your RepairOS trial ends on \d{1,2} [A-Z][a-z]{2}$/);
    expect(await emailsTo(co.email)).toHaveLength(1);
    expect(await emailsTo(mgr.email)).toHaveLength(0);

    const after = new Date(row.trialEndsAt.getTime() + 3_600_000);
    const r = await jobs.runForShop(o.shopId, after);
    expect(r).toMatchObject({ ended: true, transition: true });
    expect(await jobs.runForShop(o.shopId, after)).toMatchObject({
      ended: false,
      transition: false,
    });
    const ended = (await emailsTo(o.email)).find((e) =>
      e.subject.startsWith('Your RepairOS trial for'),
    );
    expect(ended?.subject).toBe('Your RepairOS trial for Bill daily has ended');
    const [t] = await auditsOf(o.shopId, 'billing.status_changed');
    expect(t).toMatchObject({
      actorUserId: null,
      before: { status: 'TRIALING' },
      after: { status: 'TRIAL_ENDED', access: 'READ_ONLY', reason: 'TRIAL_ENDED' },
    });

    const all = await jobs.runDaily(new Date());
    expect(all.failed).toBe(0);
  });

  it('reconciliation lets fake time pass: a period that ended renews; cancel-at-period-end cancels', async () => {
    const jobs = app.get(BillingJobsService);
    const o = await ownerWithShop(app, { shopName: 'Bill recon' });
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { trialEndsAt: new Date(Date.now() + 3_600_000) },
    });
    await subscribe(o);
    const row = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    const later = new Date(row.currentPeriodEnd!.getTime() + 86_400_000);
    expect((await jobs.runForShop(o.shopId, later)).synced).toBe(true);
    const renewed = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    expect(renewed.currentPeriodEnd!.getTime()).toBeGreaterThan(later.getTime());
    expect(renewed.status).toBe('ACTIVE');
    // Synced just now: not again within 24 h.
    expect((await jobs.runForShop(o.shopId, later)).synced).toBe(false);
  });

  it('complimentary end and past-due grace end are recorded once', async () => {
    const jobs = app.get(BillingJobsService);
    const o = await ownerWithShop(app, { shopName: 'Bill comp end' });
    await setComplimentary(appDb, { shopId: o.shopId, until: null, note: 'pilot' });
    // BUG-S6-04: no end date → nothing to subscribe to (G10); ending soon or ended → Subscribe.
    expect(await details(o.agent)).toMatchObject({ status: 'COMPLIMENTARY', actions: { subscribe: false } });
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { complimentaryUntil: new Date(Date.now() + 60 * 86_400_000) },
    });
    expect(await details(o.agent)).toMatchObject({ actions: { subscribe: false } });
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { complimentaryUntil: new Date(Date.now() + 5 * 86_400_000) },
    });
    expect(await details(o.agent)).toMatchObject({ actions: { subscribe: true } });
    await setComplimentary(appDb, { shopId: o.shopId, until: null, note: 'pilot' });
    await test(o.agent, 'end_complimentary');
    expect(await details(o.agent)).toMatchObject({
      mode: 'READ_ONLY',
      reason: 'COMPLIMENTARY_ENDED',
      actions: { subscribe: true },
    });
    expect((await jobs.runForShop(o.shopId, new Date())).transition).toBe(true);
    expect((await jobs.runForShop(o.shopId, new Date())).transition).toBe(false);
  });
});

describe('review fix 2: the daily job never undoes billing:comp', () => {
  it('subscribe → cancel → end period → comp → daily run (and a late canceled sync) → still COMPLIMENTARY', async () => {
    const jobs = app.get(BillingJobsService);
    const core = app.get<BillingCore>(BILLING_CORE);
    const o = await ownerWithShop(app, { shopName: 'Bill comp keep' });
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { trialEndsAt: new Date(Date.now() + 3_600_000) },
    });
    await subscribe(o);
    await test(o.agent, 'cancel_at_period_end');
    await test(o.agent, 'end_period_now');
    const canceled = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    expect(canceled).toMatchObject({ status: 'CANCELED', stripeStatus: 'canceled' });
    const oldSub = await core.provider.retrieveSubscription(canceled.stripeSubscriptionId!, new Date());
    expect(oldSub?.stripeStatus).toBe('canceled');

    await setComplimentary(appDb, { shopId: o.shopId, until: null, note: 'goodwill after cancel' });
    const comp = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    expect(comp).toMatchObject({
      status: 'COMPLIMENTARY',
      stripeSubscriptionId: null,
      stripeStatus: null,
      stripeCustomerId: canceled.stripeCustomerId,
    });

    const later = new Date(Date.now() + 2 * 86_400_000);
    expect(await billingDueShops(adminDb, later)).not.toContain(o.shopId);
    await jobs.runDaily(later);
    expect(await jobs.runForShop(o.shopId, later)).toMatchObject({ synced: false });
    expect((await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } })).status).toBe('COMPLIMENTARY');

    // A late webhook / sync carrying the old canceled subscription leaves the complimentary period alone.
    expect(await core.applySubscription(o.shopId, oldSub!, { actorUserId: null, now: later, current: null })).toEqual({
      applied: false,
      reason: 'complimentary_kept',
    });
    // Even with a pre-fix row that still points at the canceled subscription (stale id), the sync keeps COMPLIMENTARY
    // and drops the stale id; the due-shops function ignores it too.
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { stripeSubscriptionId: canceled.stripeSubscriptionId, stripeStatus: 'canceled', stripeSyncedAt: null },
    });
    expect(await billingDueShops(adminDb, later)).not.toContain(o.shopId);
    await core.syncShop(o.shopId, { actorUserId: null, now: later });
    const after = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    expect(after).toMatchObject({ status: 'COMPLIMENTARY', stripeSubscriptionId: null });
    expect(await details(o.agent)).toMatchObject({ status: 'COMPLIMENTARY', mode: 'FULL' });
  });
});

describe('support scripts (B11, F35)', () => {
  it('comp, extend-trial and sms-credits change the row and write an audit row with actor system and the note', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill support', timezone: 'America/Chicago' });
    await expect(
      extendTrial(appDb, { shopId: o.shopId, days: 31, note: 'x' }),
    ).rejects.toBeInstanceOf(SupportActionError);
    await expect(
      extendTrial(appDb, { shopId: o.shopId, days: 7, note: ' ' }),
    ).rejects.toBeInstanceOf(SupportActionError);
    const before = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    const { trialEndsAt } = await extendTrial(appDb, {
      shopId: o.shopId,
      days: 7,
      note: 'Slow start',
    });
    expect(Math.round((trialEndsAt.getTime() - before.trialEndsAt.getTime()) / 86_400_000)).toBe(7);
    const [ext] = await auditsOf(o.shopId, 'billing.trial_extended');
    expect(ext).toMatchObject({ actorUserId: null, after: { days: 7, note: 'Slow start' } });

    expect(
      await adjustSmsCredits(appDb, { shopId: o.shopId, adjust: 500, note: 'Goodwill' }),
    ).toEqual({ balance: 500 });
    await expect(
      adjustSmsCredits(appDb, { shopId: o.shopId, adjust: -600, note: 'Refund' }),
    ).rejects.toThrow();
    expect(
      await adjustSmsCredits(appDb, { shopId: o.shopId, adjust: -500, note: 'Refund' }),
    ).toEqual({ balance: 0 });
    expect(await auditsOf(o.shopId, 'billing.sms_credits_adjusted')).toHaveLength(2);

    await expect(
      setComplimentary(appDb, { shopId: o.shopId, until: '2020-01-01', note: 'past' }),
    ).rejects.toBeInstanceOf(SupportActionError);
    const { complimentaryUntil } = await setComplimentary(appDb, {
      shopId: o.shopId,
      until: '2099-03-31',
      note: 'PK pilot',
    });
    expect(complimentaryUntil!.toISOString()).toBe('2099-04-01T04:59:59.999Z');
    expect(await details(o.agent)).toMatchObject({
      status: 'COMPLIMENTARY',
      mode: 'FULL',
      complimentaryUntil: '2099-04-01T04:59:59.999Z',
    });
    const [comp] = await auditsOf(o.shopId, 'billing.complimentary_set');
    expect(comp).toMatchObject({
      actorUserId: null,
      before: { status: 'TRIALING' },
      after: { status: 'COMPLIMENTARY', note: 'PK pilot' },
    });
  });
});

describe('providers', () => {
  it('BILLING_PROVIDER=none: every shop complimentary; billing writes are 503; test routes 404', async () => {
    const none = await createTestApp({
      billing: { provider: 'none', automaticTax: false, warnings: [], stripe: null },
    });
    try {
      const o = await ownerWithShop(none, { shopName: 'Bill none' });
      const d = BillingDetails.parse((await o.agent.get('/api/billing').expect(200)).body);
      expect(d).toMatchObject({
        provider: 'none',
        effectiveStatus: 'COMPLIMENTARY',
        mode: 'FULL',
        test: null,
        actions: { subscribe: false },
      });
      expect(
        (
          await o.agent
            .post('/api/billing/checkout')
            .set(key())
            .send({ interval: 'month' })
            .expect(503)
        ).body.code,
      ).toBe('BILLING_NOT_CONFIGURED');
      await o.agent.post('/api/billing/test/end_trial_now').send({}).expect(404);
      await o.agent.get('/api/billing/test/checkout?session=x').expect(404);
      // Billing off: creating more shops is not blocked by F28.
      await o.agent.post('/api/shops').send({ name: 'Another', country: 'US' }).expect(201);
      // No Stripe webhooks without Stripe.
      await o.agent
        .post('/api/billing/webhooks/stripe')
        .set('Stripe-Signature', 't=1,v1=x')
        .send('{}')
        .expect(404);
    } finally {
      await none.close();
    }
  });
});

describe('review fix 12: billing:clear-fake after switching staging to Stripe', () => {
  it('clears the fake customer and subscription; a fake-paid shop goes back to its trial; audited', async () => {
    const o = await ownerWithShop(app, { shopName: 'Bill clear fake' });
    await adminDb.shopBilling.update({
      where: { shopId: o.shopId },
      data: { trialEndsAt: new Date(Date.now() + 3_600_000) },
    });
    await subscribe(o);
    await o.agent.put('/api/billing/seats').set(key()).send({ extraSeats: 1, version: (await details(o.agent)).version }).expect(200);
    const before = await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } });
    expect(before.stripeSubscriptionId).toMatch(/^fsub_/);
    expect(before.stripeCustomerId).toMatch(/^fcus_/);
    expect(await billingFakeShops(adminDb)).toContain(o.shopId);
    await expect(
      clearFakeBillingIds(appDb, { shopId: o.shopId, note: 'x', provider: 'fake' }),
    ).rejects.toBeInstanceOf(SupportActionError);
    await expect(
      clearFakeBillingIds(appDb, { shopId: o.shopId, note: ' ', provider: 'stripe' }),
    ).rejects.toBeInstanceOf(SupportActionError);
    expect(await clearFakeBillingIds(appDb, { shopId: o.shopId, note: 'staging on Stripe', provider: 'stripe' })).toEqual({
      cleared: [o.shopId],
    });
    expect(await adminDb.shopBilling.findUniqueOrThrow({ where: { shopId: o.shopId } })).toMatchObject({
      status: 'TRIALING',
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      stripeStatus: null,
      extraSeats: 0,
      interval: null,
      trialEndsAt: before.trialEndsAt,
    });
    expect(await billingFakeShops(adminDb)).not.toContain(o.shopId);
    const [a] = await auditsOf(o.shopId, 'billing.fake_ids_cleared');
    expect(a).toMatchObject({ actorUserId: null, before: { status: 'ACTIVE' }, after: { status: 'TRIALING', note: 'staging on Stripe' } });
    // Running it again changes nothing.
    expect(await clearFakeBillingIds(appDb, { shopId: o.shopId, note: 'again', provider: 'stripe' })).toEqual({ cleared: [] });
  });
});
