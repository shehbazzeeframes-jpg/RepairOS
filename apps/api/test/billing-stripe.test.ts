/**
 * Sprint 6 B2–B5 with BILLING_PROVIDER=stripe against a mocked Stripe client (no network): price lookup at startup,
 * the Checkout / Portal / subscription-update calls and their parameters, and the webhook: signature over the raw
 * body, event id stored first (duplicates are no-ops), retrieve-then-apply (out-of-order safe), the shop cross-check,
 * idempotent bundle credits and the two-tab race (the newer live subscription wins, support is alerted).
 */
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { BillingDetails } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import {
  eventOf,
  fixture,
  makeSubscription,
  signedEvent,
  StripeMock,
  TEST_WEBHOOK_SECRET,
} from './stripe-mock';

const stripeConfig: Partial<AppConfig> = {
  billing: {
    provider: 'stripe',
    automaticTax: false,
    warnings: [],
    stripe: { secretKey: 'sk_test_repairos_fixture', webhookSecret: TEST_WEBHOOK_SECRET },
  },
};

let app: NestExpressApplication;
let adminDb: PrismaClient;
const mock = new StripeMock();
const logs: string[] = [];
const sink = new Writable({
  write(chunk, _enc, cb) {
    logs.push(String(chunk));
    cb();
  },
});

beforeAll(async () => {
  app = await createTestApp(
    { ...stripeConfig, logLevel: 'info' },
    { overrides: { billingStripeClient: mock.client() }, logDestination: sink },
  );
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const key = () => ({ 'Idempotency-Key': randomUUID() });
const auditsOf = (shopId: string, action: string) =>
  adminDb.auditLog.findMany({ where: { shopId, action } });
const billingRow = (shopId: string) => adminDb.shopBilling.findUniqueOrThrow({ where: { shopId } });

function post(
  path: string,
  event: object,
  opts: { secret?: string; timestamp?: number; signature?: string | null; tamper?: boolean } = {},
) {
  const { body, signature } = signedEvent(event, opts);
  const req = request(app.getHttpServer()).post(path).set('Content-Type', 'application/json');
  if (opts.signature !== null) req.set('Stripe-Signature', opts.signature ?? signature);
  return req.send(opts.tamper ? body.replace('"livemode":false', '"livemode":true') : body);
}
const hook = (event: object, opts: Parameters<typeof post>[2] = {}) =>
  post('/api/billing/webhooks/stripe', event, opts);

/** Owner starts Checkout; the mock "pays" it with a subscription in `status`. */
async function subscribed(o: OwnerWithShop, status = 'trialing', created?: number) {
  await o.agent.post('/api/billing/checkout').set(key()).send({ interval: 'month' }).expect(200);
  const row = await billingRow(o.shopId);
  const subId = `sub_${randomUUID().slice(0, 8)}`;
  mock.subscriptions.set(
    subId,
    makeSubscription({
      id: subId,
      customer: row.stripeCustomerId!,
      shopId: o.shopId,
      status,
      created,
      trialEnd: status === 'trialing' ? Math.floor(row.trialEndsAt.getTime() / 1000) : null,
    }),
  );
  const session = mock.complete(row.pendingCheckoutSessionId!, {
    subscription: subId,
    customer: row.stripeCustomerId,
  });
  return { subId, session, row };
}

describe('startup and Checkout parameters', () => {
  it('a missing price lookup key fails startup naming it (F24)', async () => {
    const broken = new StripeMock();
    broken.missingPrices.add('extra_user_year_gbp');
    await expect(
      createTestApp(stripeConfig, { overrides: { billingStripeClient: broken.client() } }),
    ).rejects.toThrow(/extra_user_year_gbp/);
  });

  it('creates the customer once and a subscription Checkout with the plan price, the remaining trial, tax ID and billing address', async () => {
    const o = await ownerWithShop(app, { shopName: 'Stripe A' });
    const k = key();
    const { url } = (
      await o.agent.post('/api/billing/checkout').set(k).send({ interval: 'year' }).expect(200)
    ).body as { url: string };
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const customer = mock.calls.find(
      (c) =>
        c.method === 'customers.create' &&
        (c.params as { metadata: { shopId: string } }).metadata.shopId === o.shopId,
    )!;
    expect(customer).toMatchObject({
      params: { name: 'Stripe A', email: o.email },
      options: { idempotencyKey: `customer-${o.shopId}` },
    });
    const create = mock.calls.filter((c) => c.method === 'checkout.sessions.create').at(-1)!;
    const row = await billingRow(o.shopId);
    expect(create.params).toMatchObject({
      mode: 'subscription',
      customer: row.stripeCustomerId,
      client_reference_id: o.shopId,
      line_items: [{ price: 'price_standard_year_usd', quantity: 1 }],
      billing_address_collection: 'required',
      tax_id_collection: { enabled: true },
      customer_update: { address: 'auto', name: 'auto' },
      allow_promotion_codes: true,
      automatic_tax: { enabled: false },
      success_url:
        'http://localhost:3000/settings/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'http://localhost:3000/settings/billing?checkout=cancelled',
      subscription_data: {
        metadata: { shopId: o.shopId },
        trial_end: Math.floor(row.trialEndsAt.getTime() / 1000),
      },
    });
    expect(create.options).toEqual({
      idempotencyKey: `checkout-${o.shopId}-${k['Idempotency-Key']}`,
    });
    const expiresAt = (create.params as { expires_at: number }).expires_at;
    expect(expiresAt - Date.now() / 1000).toBeGreaterThanOrEqual(30 * 60);
    expect(row.pendingCheckoutSessionId).toBeTruthy();

    // Same key: the open session is reused (no second session, no expire). New key: the earlier session is expired.
    const again = (
      await o.agent.post('/api/billing/checkout').set(k).send({ interval: 'year' }).expect(200)
    ).body as { url: string };
    expect(again.url).toBe(url);
    expect(mock.expired).not.toContain(row.pendingCheckoutSessionId);
    await o.agent.post('/api/billing/checkout').set(key()).send({ interval: 'year' }).expect(200);
    expect(mock.expired).toContain(row.pendingCheckoutSessionId);
    expect(
      mock.calls.filter(
        (c) =>
          c.method === 'customers.create' &&
          (c.params as { metadata: { shopId: string } }).metadata.shopId === o.shopId,
      ),
    ).toHaveLength(1);
  });

  it('Stripe down: 502 BILLING_PROVIDER_ERROR and nothing changes', async () => {
    const o = await ownerWithShop(app, { shopName: 'Stripe down' });
    mock.down = true;
    try {
      const res = await o.agent
        .post('/api/billing/checkout')
        .set(key())
        .send({ interval: 'month' })
        .expect(502);
      expect(res.body).toMatchObject({
        code: 'BILLING_PROVIDER_ERROR',
        message: 'Stripe is not responding. Try again in a minute.',
      });
    } finally {
      mock.down = false;
    }
    expect(await billingRow(o.shopId)).toMatchObject({
      stripeCustomerId: null,
      pendingCheckoutSessionId: null,
      status: 'TRIALING',
    });
    expect(await auditsOf(o.shopId, 'billing.checkout_started')).toHaveLength(0);
  });
});

describe('webhook (B5)', () => {
  it('signature: missing, wrong secret, tampered body and old timestamps are 400; nothing is recorded', async () => {
    const e = eventOf('invoice.paid', fixture('invoice-payment-failed'));
    for (const opts of [
      { signature: null },
      { secret: 'whsec_wrong' },
      { tamper: true },
      { timestamp: Math.floor(Date.now() / 1000) - 600 },
      { signature: 'garbage' },
    ]) {
      const res = await hook(e, opts).expect(400);
      expect(res.body.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    }
    expect(await adminDb.billingWebhookEvent.count({ where: { eventId: e.id } })).toBe(0);
    expect(logs.join('')).not.toContain('in_1Qfixture');
  });

  it('checkout.session.completed: retrieve-then-apply; a repeated event id is a no-op; /api/webhooks/stripe works too', async () => {
    const o = await ownerWithShop(app, { shopName: 'Stripe hook' });
    const { subId, session } = await subscribed(o);
    const e = eventOf('checkout.session.completed', session);
    expect((await hook(e).expect(200)).body).toEqual({ received: true, outcome: 'processed' });
    const row = await billingRow(o.shopId);
    expect(row).toMatchObject({
      stripeSubscriptionId: subId,
      stripeStatus: 'trialing',
      status: 'TRIALING',
      hasPaymentMethod: true,
      pendingCheckoutSessionId: null,
      priceRegion: 'US',
    });
    expect(await auditsOf(o.shopId, 'billing.subscribed')).toHaveLength(1);
    expect((await post('/api/webhooks/stripe', e).expect(200)).body.outcome).toBe('duplicate');
    expect((await hook(e).expect(200)).body.outcome).toBe('duplicate');
    expect(await auditsOf(o.shopId, 'billing.subscribed')).toHaveLength(1);
    const ev = await adminDb.billingWebhookEvent.findUniqueOrThrow({ where: { eventId: e.id } });
    expect(ev).toMatchObject({ shopId: o.shopId, type: 'checkout.session.completed' });
    expect(ev.processedAt).not.toBeNull();
    // Unhandled types are acknowledged.
    expect(
      (await hook(eventOf('customer.created', { id: 'cus_x', object: 'customer' })).expect(200))
        .body.outcome,
    ).toBe('ignored');
  });

  it('out of order: the current subscription is applied, never the event payload', async () => {
    const o = await ownerWithShop(app, { shopName: 'Stripe order' });
    const { subId, session } = await subscribed(o, 'active');
    await hook(eventOf('checkout.session.completed', session)).expect(200);
    // Stripe now says past_due; a late "updated" event still carries the old active object.
    const stale = structuredClone(mock.subscriptions.get(subId)!);
    mock.subscriptions.get(subId)!.status = 'past_due';
    await hook(eventOf('customer.subscription.updated', stale)).expect(200);
    let row = await billingRow(o.shopId);
    expect(row).toMatchObject({ status: 'PAST_DUE', stripeStatus: 'past_due' });
    const since = row.pastDueSince!;
    // invoice.payment_failed again (Stripe retry): pastDueSince is kept.
    const invoice = fixture<Record<string, unknown>>('invoice-payment-failed', o.shopId);
    (
      invoice.parent as { subscription_details: { subscription: string } }
    ).subscription_details.subscription = subId;
    invoice.customer = row.stripeCustomerId;
    await hook(eventOf('invoice.payment_failed', invoice)).expect(200);
    expect((await billingRow(o.shopId)).pastDueSince!.getTime()).toBe(since.getTime());
    // Paid: ACTIVE, pastDueSince cleared; an even older event later changes nothing.
    mock.subscriptions.get(subId)!.status = 'active';
    await hook(eventOf('invoice.paid', invoice)).expect(200);
    await hook(eventOf('customer.subscription.created', stale)).expect(200);
    row = await billingRow(o.shopId);
    expect(row).toMatchObject({ status: 'ACTIVE', pastDueSince: null });
    const statuses = (
      await adminDb.auditLog.findMany({
        where: { shopId: o.shopId, action: 'billing.status_changed' },
        orderBy: { createdAt: 'asc' },
      })
    ).map((a) => (a.after as { status: string }).status);
    expect(statuses).toEqual(['ACTIVE', 'PAST_DUE', 'ACTIVE']);
    // Deleted in the dashboard: CANCELED → read-only.
    mock.subscriptions.get(subId)!.status = 'canceled';
    await hook(eventOf('customer.subscription.deleted', stale)).expect(200);
    expect(
      BillingDetails.parse((await o.agent.get('/api/billing').expect(200)).body),
    ).toMatchObject({ status: 'CANCELED', mode: 'READ_ONLY' });
  });

  it('unknown shop or mismatched metadata: ALERT, 200, nothing applied', async () => {
    const o = await ownerWithShop(app, { shopName: 'Stripe stranger' });
    mock.subscriptions.set(
      'sub_stranger',
      makeSubscription({
        id: 'sub_stranger',
        customer: 'cus_nobody',
        shopId: o.shopId,
        status: 'active',
      }),
    );
    const res = await hook(
      eventOf('customer.subscription.created', mock.subscriptions.get('sub_stranger')!),
    ).expect(200);
    expect(res.body.outcome).toBe('unknown_shop');
    expect(await billingRow(o.shopId)).toMatchObject({
      stripeSubscriptionId: null,
      status: 'TRIALING',
    });
    expect(logs.join('')).toContain('ALERT billing-webhook-unknown-shop');
  });

  it('SMS bundle: credited once per Checkout Session, whatever the events', async () => {
    const o = await ownerWithShop(app, { shopName: 'Stripe bundle' });
    const { session } = await subscribed(o, 'active');
    await hook(eventOf('checkout.session.completed', session)).expect(200);
    await o.agent.post('/api/billing/sms-bundles/checkout').set(key()).send({}).expect(200);
    const create = mock.calls.filter((c) => c.method === 'checkout.sessions.create').at(-1)!;
    expect(create.params).toMatchObject({
      mode: 'payment',
      line_items: [{ price: 'price_sms_1000_usd', quantity: 1 }],
      metadata: { shopId: o.shopId, kind: 'sms_bundle', segments: '1000' },
    });
    const id = [...mock.sessions.values()].filter(
      (s) =>
        (s.metadata as { kind?: string }).kind === 'sms_bundle' &&
        (s.metadata as { shopId: string }).shopId === o.shopId,
    )[0]!.id as string;
    const paid = mock.complete(id, { amount_total: 1500, currency: 'usd' });
    await hook(eventOf('checkout.session.completed', paid)).expect(200);
    await hook(eventOf('checkout.session.async_payment_succeeded', paid)).expect(200);
    await o.agent.post('/api/billing/sync').send({ sessionId: id }).expect(200);
    expect(
      (await adminDb.shopSmsCredits.findUniqueOrThrow({ where: { shopId: o.shopId } })).balance,
    ).toBe(1000);
    expect(await adminDb.smsCreditGrant.count({ where: { shopId: o.shopId } })).toBe(1);
  });

  it('two tabs both paid: the newer live subscription wins and support is alerted (F22)', async () => {
    const o = await ownerWithShop(app, { shopName: 'Stripe tabs' });
    const now = Math.floor(Date.now() / 1000);
    const first = await subscribed(o, 'active', now - 60);
    await hook(eventOf('checkout.session.completed', first.session)).expect(200);
    const row = await billingRow(o.shopId);
    mock.subscriptions.set(
      'sub_newer',
      makeSubscription({
        id: 'sub_newer',
        customer: row.stripeCustomerId!,
        shopId: o.shopId,
        status: 'active',
        created: now,
      }),
    );
    await hook(
      eventOf('customer.subscription.created', mock.subscriptions.get('sub_newer')!),
    ).expect(200);
    expect((await billingRow(o.shopId)).stripeSubscriptionId).toBe('sub_newer');
    expect(logs.join('')).toContain('ALERT billing-duplicate-subscription');
    // A late event for the older one doesn't switch back.
    await hook(
      eventOf('customer.subscription.updated', mock.subscriptions.get(first.subId)!),
    ).expect(200);
    expect((await billingRow(o.shopId)).stripeSubscriptionId).toBe('sub_newer');
  });

  it('seats and annual go through subscriptions.update with the right proration and idempotency key; portal opens', async () => {
    const o = await ownerWithShop(app, { shopName: 'Stripe seats' });
    const { session } = await subscribed(o, 'active');
    await hook(eventOf('checkout.session.completed', session)).expect(200);
    const d = BillingDetails.parse((await o.agent.get('/api/billing').expect(200)).body);
    const k = key();
    const after = BillingDetails.parse(
      (
        await o.agent
          .put('/api/billing/seats')
          .set(k)
          .send({ extraSeats: 3, version: d.version })
          .expect(200)
      ).body,
    );
    expect(after.seats.limit).toBe(8);
    const upd = mock.calls.filter((c) => c.method === 'subscriptions.update').at(-1)!;
    expect(upd.params).toMatchObject({
      proration_behavior: 'always_invoice',
      items: [
        { price: 'price_standard_month_usd' },
        { price: 'price_extra_user_month_usd', quantity: 3 },
      ],
    });
    expect(upd.options).toEqual({ idempotencyKey: `seats-${o.shopId}-${k['Idempotency-Key']}` });
    const preview = (await o.agent.get('/api/billing/plan/preview?interval=year').expect(200)).body;
    expect(preview).toMatchObject({
      amountDueNowMinor: 43400,
      creditMinor: 4600,
      nextAmountMinor: 48000 + 3 * 4800,
      currency: 'USD',
    });
    await o.agent.post('/api/billing/plan').set(key()).send({ interval: 'year' }).expect(200);
    const yearly = mock.calls.filter((c) => c.method === 'subscriptions.update').at(-1)!;
    expect(yearly.params).toMatchObject({
      items: [
        { price: 'price_standard_year_usd' },
        { price: 'price_extra_user_year_usd', quantity: 3 },
      ],
    });
    expect((await billingRow(o.shopId)).interval).toBe('year');
    const portal = (await o.agent.post('/api/billing/portal').expect(200)).body as { url: string };
    expect(portal.url).toMatch(/^https:\/\/billing\.stripe\.test\//);
    // Test controls don't exist with Stripe.
    await o.agent.post('/api/billing/test/end_trial_now').send({}).expect(404);
  });
});
