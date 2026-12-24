import { execFileSync } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { auditEvents, createShopApi, inviteApi, jsonHeaders, signInContext, sql, uniqueEmail } from './support/stack';
import { call, ok, type Json } from './support/sprint2';
import { shop4, type Shop4 } from './support/sprint4';
import { setTrialDaysLeft, subscribeApi, testActionApi } from './support/sprint6';
import { idem, shot6 } from './support/sprint6qa';

/**
 * Sprint 6 QA: billing on the fake provider (B1–B8, B11, F18–F35, screens §7, §9–§12): trial banners and countdown for
 * every role, subscribe monthly/annual through the test checkout (remaining trial kept), payment fails → past due →
 * grace → read-only → pay, cancel at period end / resume / end → canceled → resubscribe without a trial, switch to
 * annual (and refused), extra users (and SEATS_IN_USE), SMS bundles (trial / PK refused), complimentary shops and the
 * support scripts, seat limit, and F28 (a second shop needs the first one paid).
 */

const status = async (ctx: Json['ctx']) => ok(ctx, 'GET', '/api/billing/status');
const details = async (ctx: Json['ctx']) => ok(ctx, 'GET', '/api/billing');
const ROOT = new URL('../../', import.meta.url).pathname;

async function banner(page: Page) {
  // The frame's billing banner sits in a polite live region at the top of the content column.
  return page.getByRole('main').locator('[role="status"], [aria-live="polite"]').first();
}

test('BQA-01 trial countdown: no banner at 5 days, "ends in 4 days" from 4, "tomorrow" at 1, "today" on the last day; owner Subscribe, others "Ask the owner"', async ({ page }) => {
  test.setTimeout(120_000);
  const s = await shop4('US', 'Trial');
  const st0 = await status(s.owner.ctx);
  expect(st0).toMatchObject({ mode: 'FULL', effectiveStatus: 'TRIALING', canManage: true, banner: null });
  // F18: trial ends 23:59:59 shop time on day 14 after creation.
  const tz = sql(`select timezone from shops where id='${s.shop.id}'`);
  const endLocal = sql(`select to_char(("trialEndsAt" at time zone 'UTC') at time zone '${tz}', 'HH24:MI:SS') from shop_billing where "shopId"='${s.shop.id}'`);
  expect(endLocal).toBe('23:59:59');
  expect(st0.trialDaysLeft).toBeGreaterThanOrEqual(13);
  // Nothing in the provider during the trial.
  expect(sql(`select coalesce("stripeCustomerId",'') || coalesce("stripeSubscriptionId",'') from shop_billing where "shopId"='${s.shop.id}'`)).toBe('');

  setTrialDaysLeft(s.shop.id, 5);
  expect((await status(s.owner.ctx)).banner).toBeNull();
  setTrialDaysLeft(s.shop.id, 4);
  const st4 = await status(s.owner.ctx);
  expect(st4.banner).toMatchObject({ kind: 'TRIAL_ENDING', daysLeft: 4 });
  for (const [who, email, owner] of [['owner', s.owner.email, true], ['manager', s.manager.email, false], ['front desk', s.fd.email, false], ['tech', s.tech.email, false]] as const) {
    await page.context().clearCookies();
    await signInContext(page, email);
    await page.goto('/');
    await expect(page.getByText('Your trial ends in 4 days').first(), who).toBeVisible();
    if (owner) await expect(page.getByRole('link', { name: 'Subscribe' }).or(page.getByRole('button', { name: 'Subscribe' })).first()).toBeVisible();
    else await expect(page.getByText(/Ask the owner to subscribe/).first(), who).toBeVisible();
    if (who === 'manager') await page.screenshot({ path: shot6('bqa-01-trial-4-days-manager') });
  }
  // Dismiss lasts the rest of the day.
  await page.context().clearCookies();
  await signInContext(page, s.owner.email);
  await page.goto('/');
  const dismiss = page.getByRole('button', { name: /Dismiss|Close/ }).first();
  if (await dismiss.isVisible()) {
    await dismiss.click();
    await page.reload();
    await expect(page.getByText('Your trial ends in 4 days')).toHaveCount(0);
  }
  setTrialDaysLeft(s.shop.id, 1);
  expect((await status(s.owner.ctx)).banner).toMatchObject({ kind: 'TRIAL_ENDING', daysLeft: 1 });
  // Last day: ends tonight.
  sql(`update shop_billing set "trialEndsAt" = ((date_trunc('day', now() at time zone '${tz}') + interval '23 hours 59 minutes 59 seconds') at time zone '${tz}') at time zone 'UTC', version = version + 1 where "shopId"='${s.shop.id}'`);
  const stToday = await status(s.owner.ctx);
  expect(stToday.banner?.kind).toBe('TRIAL_ENDS_TODAY');
  await page.goto('/');
  await expect(page.getByText('Your trial ends today').first()).toBeVisible();
  await page.goto('/settings/billing');
  await expect(page.getByRole('progressbar', { name: 'Trial' })).toBeVisible();
  await page.screenshot({ path: shot6('bqa-01-billing-last-day') });
});

test('BQA-02 subscribe annual during the trial (remaining trial kept), audit, manager status-only view, FD/T no access', async ({ page }) => {
  test.setTimeout(120_000);
  const s = await shop4('GB', 'Annual');
  await signInContext(page, s.owner.email);
  await page.goto('/settings/billing');
  await expect(page.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
  const plan = page.getByRole('region', { name: 'Plan' });
  await expect(plan.getByText(/£40/).first()).toBeVisible();
  await plan.getByRole('radio', { name: /Annual/ }).click();
  await expect(plan.getByText(/won.t be charged until your trial ends/)).toBeVisible();
  await plan.getByRole('button', { name: 'Subscribe' }).click();
  await expect(page).toHaveURL(/test-checkout/);
  await expect(page.getByText('Standard · Annual')).toBeVisible();
  await expect(page.getByText(/end of trial/i).first()).toBeVisible();
  await page.screenshot({ path: shot6('bqa-02-test-checkout-annual') });
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByRole('heading', { name: "You're subscribed. Thank you!" })).toBeVisible();
  const d = await details(s.owner.ctx);
  expect(d).toMatchObject({ hasSubscription: true, interval: 'year', status: 'TRIALING', mode: 'FULL', priceRegion: 'GB' });
  expect(d.nextPayment).toMatchObject({ amountMinor: 38400, currency: 'GBP' });
  // F21: first charge at the trial end (more than 48 h left).
  expect(d.nextPayment.date).toBe(sql(`select to_char(("trialEndsAt" at time zone 'UTC') at time zone 'Europe/London', 'YYYY-MM-DD') from shop_billing where "shopId"='${s.shop.id}'`));
  const actions = (await auditEvents(s.owner.ctx)).map((e) => e.action);
  expect(actions).toEqual(expect.arrayContaining(['billing.checkout_started', 'billing.subscribed']));
  // A second checkout is refused: SUBSCRIPTION_EXISTS.
  const again = await call(s.owner.ctx, 'POST', '/api/billing/checkout', { interval: 'month' }, idem());
  expect(again.status).toBe(409);
  expect(again.body.code).toBe('SUBSCRIPTION_EXISTS');

  // Manager: status only, no amounts, "Only the shop owner can change billing."
  await page.context().clearCookies();
  await signInContext(page, s.manager.email);
  await page.goto('/settings/billing');
  await expect(page.getByText('Only the shop owner can change billing.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Subscribe' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Manage billing/ })).toHaveCount(0);
  expect(await page.getByRole('main').innerText()).not.toMatch(/£384/);
  await page.screenshot({ path: shot6('bqa-02-manager-view') });
  expect((await call(s.manager.ctx, 'GET', '/api/billing')).status).toBe(403);
  expect((await call(s.manager.ctx, 'POST', '/api/billing/portal', {})).status).toBe(403);
  const mStatus = await status(s.manager.ctx);
  expect(mStatus.canManage).toBe(false);
  expect(JSON.stringify(mStatus)).not.toMatch(/amountMinor|nextPayment/);
  for (const ctx of [s.fd.ctx, s.tech.ctx]) {
    expect((await call(ctx, 'GET', '/api/billing')).status).toBe(403);
    expect((await call(ctx, 'POST', '/api/billing/checkout', { interval: 'month' }, idem())).status).toBe(403);
    expect((await call(ctx, 'POST', '/api/billing/test/end_trial_now', {})).status).toBe(403);
    expect((await status(ctx)).mode).toBe('FULL');
  }
  await page.context().clearCookies();
  await signInContext(page, s.fd.email);
  await page.goto('/settings/billing');
  await expect(page.getByRole('heading', { name: /don.t have access/i })).toBeVisible();
});

test('BQA-03 payment fails → past due (owner banner, members nothing until day 7) → 14 days → read-only → pay → full', async ({ page }) => {
  test.setTimeout(120_000);
  const s = await shop4('US', 'Dunning');
  await subscribeApi(s.owner.ctx);
  // The test checkout charged now? A fresh trial has > 48 h left, so the subscription trials until the trial end.
  await testActionApi(s.owner.ctx, 'make_next_payment_fail');
  const own = await status(s.owner.ctx);
  expect(own).toMatchObject({ mode: 'FULL', effectiveStatus: 'PAST_DUE' });
  expect(own.banner.kind).toBe('PAYMENT_FAILED_GRACE');
  expect((await status(s.manager.ctx)).banner, 'members: no banner before day 7').toBeNull();
  // Day 8 of past due → members see "Billing needs attention. Ask the owner."
  sql(`update shop_billing set "pastDueSince" = now() - interval '8 days', version = version + 1 where "shopId"='${s.shop.id}'`);
  expect((await status(s.manager.ctx)).banner?.kind).toBe('BILLING_NEEDS_ATTENTION');
  await signInContext(page, s.fd.email);
  await page.goto('/');
  await expect(page.getByText('Billing needs attention. Ask the owner.').first()).toBeVisible();
  // Plan changes refused while past due (the "declined" path on the fake provider).
  const sw = await call(s.owner.ctx, 'POST', '/api/billing/plan', { interval: 'year' }, idem());
  expect(sw.status).toBe(409);
  expect(sw.body.code).toBe('SUBSCRIPTION_REQUIRED');
  // Grace over → read-only PAYMENT_FAILED.
  await testActionApi(s.owner.ctx, 'skip_past_due_14_days');
  const ro = await status(s.owner.ctx);
  expect(ro).toMatchObject({ mode: 'READ_ONLY', reason: 'PAYMENT_FAILED' });
  expect(ro.banner.kind).toBe('PAYMENT_FAILED');
  const w = await call(s.fd.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Ro', lastName: 'Fd', email: uniqueEmail('ro'), phones: [] });
  expect(w.status).toBe(402);
  expect(w.body).toMatchObject({ code: 'SHOP_READ_ONLY', details: { reason: 'PAYMENT_FAILED' } });
  await page.context().clearCookies();
  await signInContext(page, s.owner.email);
  await page.goto('/settings/billing');
  await expect(page.getByText('Payment failed. Update the card to unlock.').first()).toBeVisible();
  await expect(page.getByText('Read-only · payment failed').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update card' }).first()).toBeVisible();
  await page.screenshot({ path: shot6('bqa-03-read-only-payment-failed') });
  // Owner pays the failed payment in the portal → full again, nothing lost.
  await testActionApi(s.owner.ctx, 'pay_failed_payment');
  expect(await status(s.owner.ctx)).toMatchObject({ mode: 'FULL', effectiveStatus: 'ACTIVE', banner: null });
  expect(sql(`select "pastDueSince" is null from shop_billing where "shopId"='${s.shop.id}'`)).toBe('t');
  expect((await call(s.fd.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Ok', lastName: 'Again', email: uniqueEmail('ok'), phones: [] })).status).toBe(201);
});

test('BQA-04 cancel at period end → owner banner + Resume → resume → cancel → end period → CANCELED read-only → resubscribe (no trial) unlocks', async ({ page }) => {
  test.setTimeout(120_000);
  const s = await shop4('GB', 'Cancel');
  await subscribeApi(s.owner.ctx);
  await testActionApi(s.owner.ctx, 'end_trial_now');
  await testActionApi(s.owner.ctx, 'cancel_at_period_end');
  const c = await details(s.owner.ctx);
  expect(c).toMatchObject({ cancelAtPeriodEnd: true, mode: 'FULL' });
  expect(c.banner.kind).toBe('CANCEL_SCHEDULED');
  expect((await status(s.manager.ctx)).banner, 'cancel banner is owners only').toBeNull();
  await signInContext(page, s.owner.email);
  await page.goto('/settings/billing');
  await expect(page.getByText(/Your subscription ends on .* Everything works until then\./).first()).toBeVisible();
  await page.getByRole('region', { name: 'Plan' }).getByRole('button', { name: 'Resume subscription' }).click();
  await expect(page.getByText(/Subscription resumed/).first()).toBeVisible();
  expect((await details(s.owner.ctx)).cancelAtPeriodEnd).toBe(false);
  // Cancel again and let the period end.
  await testActionApi(s.owner.ctx, 'cancel_at_period_end');
  await testActionApi(s.owner.ctx, 'end_period_now');
  const ended = await status(s.owner.ctx);
  expect(ended).toMatchObject({ mode: 'READ_ONLY', reason: 'CANCELED', effectiveStatus: 'CANCELED' });
  await page.goto('/settings/billing');
  await expect(page.getByText(/free trial isn.t repeated/).first()).toBeVisible();
  await page.screenshot({ path: shot6('bqa-04-canceled') });
  // Resubscribe: same flow, charged today (no trial).
  const co = await call(s.owner.ctx, 'POST', '/api/billing/checkout', { interval: 'month' }, idem());
  expect(co.status, JSON.stringify(co.body)).toBe(200);
  const sid = new URL(co.body.url).searchParams.get('session')!;
  const sess = await ok(s.owner.ctx, 'GET', `/api/billing/test/checkout?session=${encodeURIComponent(sid)}`);
  expect(sess.firstChargeAt, 'no trial on resubscribe').toBeNull();
  await testActionApi(s.owner.ctx, 'checkout_pay', { sessionId: sid });
  await ok(s.owner.ctx, 'POST', '/api/billing/sync', { sessionId: sid });
  expect(await status(s.owner.ctx)).toMatchObject({ mode: 'FULL', effectiveStatus: 'ACTIVE' });
});

test('BQA-05 switch to annual (preview, dialog, proration) and annual → monthly refused; extra users up, seat limit follows, SEATS_IN_USE on the way down', async ({ page }) => {
  test.setTimeout(150_000);
  const s = await shop4('US', 'Seats');
  await subscribeApi(s.owner.ctx);
  // End the Stripe trial so the subscription is ACTIVE (charged now).
  await testActionApi(s.owner.ctx, 'end_trial_now');
  expect((await details(s.owner.ctx)).status).toBe('ACTIVE');
  const pv = await ok(s.owner.ctx, 'GET', '/api/billing/plan/preview?interval=year');
  expect(pv).toMatchObject({ nextAmountMinor: 48000, currency: 'USD' });
  await signInContext(page, s.owner.email);
  await page.goto('/settings/billing');
  await page.getByRole('button', { name: 'Switch to annual' }).first().click();
  const dlg = page.getByRole('dialog', { name: /Switch to annual billing/ });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByText(/\$480\.00/).first()).toBeVisible();
  await page.screenshot({ path: shot6('bqa-05-switch-annual') });
  await dlg.getByRole('button', { name: 'Switch to annual' }).click();
  await expect(page.getByText(/Switched to annual billing/).first()).toBeVisible();
  expect((await details(s.owner.ctx)).interval).toBe('year');
  expect((await auditEvents(s.owner.ctx)).map((e) => e.action)).toContain('billing.plan_changed');
  const back = await call(s.owner.ctx, 'POST', '/api/billing/plan', { interval: 'year' }, idem());
  expect(back.status).toBe(409);
  expect(back.body.code).toBe('PLAN_CHANGE_NOT_ALLOWED');
  await expect(page.getByText('To switch back to monthly, contact support.').first()).toBeVisible();

  // Seats: shop4 has O/M/FD/T = 4 used of 5. Invite 1 → 5/5, 6th refused with the subscribed-owner copy.
  expect((await inviteApi(s.owner.ctx, uniqueEmail('s5'), 'TECHNICIAN')).status()).toBe(201);
  const sixth = await inviteApi(s.owner.ctx, uniqueEmail('s6'), 'TECHNICIAN');
  expect(sixth.status()).toBe(403);
  const sixthBody = await sixth.json();
  expect(sixthBody).toMatchObject({ code: 'SEAT_LIMIT_REACHED', details: { limit: 5 } });
  expect(sixthBody.message).toMatch(/Your plan includes 5 users\. Add users in Settings → Billing\./);
  const mgrInvite = await inviteApi(s.manager.ctx, uniqueEmail('s6m'), 'TECHNICIAN');
  expect((await mgrInvite.json()).message ?? '').toMatch(/Ask the owner to add users|plan includes 5 users/);
  // Add 2 extra users.
  const v = (await details(s.owner.ctx)).version;
  const up = await call(s.owner.ctx, 'PUT', '/api/billing/seats', { extraSeats: 2, version: v }, idem());
  expect(up.status, JSON.stringify(up.body)).toBe(200);
  expect(up.body.seats).toMatchObject({ used: 5, extra: 2, limit: 7 });
  expect(up.body.nextPayment.amountMinor).toBe(48000 + 2 * 4800);
  expect((await inviteApi(s.owner.ctx, uniqueEmail('s6b'), 'TECHNICIAN')).status()).toBe(201);
  expect((await inviteApi(s.owner.ctx, uniqueEmail('s7'), 'TECHNICIAN')).status()).toBe(201);
  expect((await inviteApi(s.owner.ctx, uniqueEmail('s8'), 'TECHNICIAN')).status()).toBe(403);
  // 7 used: removing an extra seat is refused.
  const down = await call(s.owner.ctx, 'PUT', '/api/billing/seats', { extraSeats: 1, version: up.body.version }, idem());
  expect(down.status).toBe(409);
  expect(down.body.code).toBe('SEATS_IN_USE');
  expect(down.body.message).toMatch(/You have 7 users\. Deactivate 1 before removing a seat\./);
  // Stale version.
  const stale = await call(s.owner.ctx, 'PUT', '/api/billing/seats', { extraSeats: 3, version: v }, idem());
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('STALE_RECORD');
  // Over the max (20) is a validation error; Idempotency-Key required.
  expect((await call(s.owner.ctx, 'PUT', '/api/billing/seats', { extraSeats: 21, version: up.body.version }, idem())).status).toBe(400);
  expect((await call(s.owner.ctx, 'PUT', '/api/billing/seats', { extraSeats: 3, version: up.body.version })).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  await page.goto('/settings/billing');
  await expect(page.getByRole('progressbar', { name: 'Users' })).toBeVisible();
  await expect(page.getByText('7 of 7 used').first()).toBeVisible();
  await page.screenshot({ path: shot6('bqa-05-users'), fullPage: true });
});

test('BQA-06 SMS bundles: trial refused (SUBSCRIPTION_REQUIRED), PK refused (SMS_BUNDLE_UNAVAILABLE + copy), US paid → +1,000 credits once', async ({ page }) => {
  test.setTimeout(120_000);
  const us = await shop4('US', 'Sms');
  const trial = await call(us.owner.ctx, 'POST', '/api/billing/sms-bundles/checkout', {}, idem());
  expect(trial.status).toBe(409);
  expect(trial.body.code).toBe('SUBSCRIPTION_REQUIRED');
  expect((await status(us.owner.ctx)).sms).toMatchObject({ allowance: 50 });
  await subscribeApi(us.owner.ctx);
  await testActionApi(us.owner.ctx, 'end_trial_now');
  expect((await status(us.owner.ctx)).sms.allowance, 'paid plan: 300').toBe(300);
  const co = await call(us.owner.ctx, 'POST', '/api/billing/sms-bundles/checkout', {}, idem());
  expect(co.status, JSON.stringify(co.body)).toBe(200);
  const sid = new URL(co.body.url).searchParams.get('session')!;
  await testActionApi(us.owner.ctx, 'sms_bundle_pay', { sessionId: sid });
  // Paying the same session twice credits once.
  const twice = await call(us.owner.ctx, 'POST', '/api/billing/test/sms_bundle_pay', { sessionId: sid });
  expect((await status(us.owner.ctx)).sms.credits).toBe(1000);
  expect(Number(sql(`select count(*) from sms_credit_grants where "shopId"='${us.shop.id}'`))).toBe(1);
  void twice;

  const pk = await shop4('PK', 'SmsPK');
  await subscribeApi(pk.owner.ctx);
  const pd = await details(pk.owner.ctx);
  expect(pd.prices).toMatchObject({ currency: 'USD', standard: { month: 2000, year: 19200 }, smsBundle: null });
  expect(pd.smsBundle.available).toBe(false);
  const pkBuy = await call(pk.owner.ctx, 'POST', '/api/billing/sms-bundles/checkout', {}, idem());
  expect(pkBuy.status).toBe(409);
  expect(pkBuy.body.code).toBe('SMS_BUNDLE_UNAVAILABLE');
  await signInContext(page, pk.owner.email);
  await page.goto('/settings/billing');
  await expect(page.getByText("SMS bundles aren't available in Pakistan yet. WhatsApp messages don't use SMS.").first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Buy 1,000 SMS/ })).toHaveCount(0);
  await page.screenshot({ path: shot6('bqa-06-pk-billing'), fullPage: true });
});

test('BQA-07 complimentary: seeded demo shops are FULL with no banner and nothing to pay; support scripts comp / extend-trial / sms-credits; complimentary end → read-only', async ({ page }) => {
  test.setTimeout(180_000);
  const { apiAs } = await import('./support/stack');
  for (const email of ['owner@demo.test', 'owner.uk@demo.test', 'owner.pk@demo.test']) {
    const ctx = await apiAs(email);
    const d = await details(ctx);
    expect(d).toMatchObject({ status: 'COMPLIMENTARY', mode: 'FULL', banner: null, complimentaryUntil: null });
    expect(d.sms.allowance).toBe(300);
    await ctx.dispose();
  }
  await signInContext(page, 'owner.uk@demo.test');
  await page.goto('/settings/billing');
  await expect(page.getByText(/Complimentary/).first()).toBeVisible();
  await expect(page.getByText(/Nothing to pay/).first()).toBeVisible();
  await page.screenshot({ path: shot6('bqa-07-complimentary') });

  // Support scripts against a fresh trial shop (actor "system", audited with the note).
  const s = await shop4('PK', 'Comp');
  const run = (script: string, args: string[]) => execFileSync('pnpm', [script, ...args], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' });
  run('billing:extend-trial', ['--shop', s.shop.id, '--days', '7', '--note', 'QA extend']);
  expect((await status(s.owner.ctx)).trialDaysLeft).toBeGreaterThanOrEqual(20);
  expect(() => run('billing:extend-trial', ['--shop', s.shop.id, '--days', '31', '--note', 'too long'])).toThrow();
  run('billing:sms-credits', ['--shop', s.shop.id, '--adjust', '500', '--note', 'QA credits']);
  expect((await status(s.owner.ctx)).sms.credits).toBe(500);
  // "never below 0": an adjustment that would go negative is refused and changes nothing.
  expect(() => run('billing:sms-credits', ['--shop', s.shop.id, '--adjust', '-900', '--note', 'QA remove'])).toThrow(/cannot go below zero/);
  expect((await status(s.owner.ctx)).sms.credits).toBe(500);
  run('billing:sms-credits', ['--shop', s.shop.id, '--adjust', '-500', '--note', 'QA remove']);
  expect((await status(s.owner.ctx)).sms.credits).toBe(0);
  const until = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
  run('billing:comp', ['--shop', s.shop.id, '--until', until, '--note', 'PK pilot']);
  const comp = await details(s.owner.ctx);
  expect(comp).toMatchObject({ status: 'COMPLIMENTARY', mode: 'FULL' });
  const audits = (await auditEvents(s.owner.ctx)).map((e) => e.action);
  expect(audits).toEqual(expect.arrayContaining(['billing.trial_extended', 'billing.sms_credits_adjusted', 'billing.complimentary_set']));
  // F28: a complimentary shop counts as paid for creating another shop.
  const second = await call(s.owner.ctx, 'POST', '/api/shops', { name: `QA comp second ${Date.now()}`, country: 'PK' });
  expect(second.status, JSON.stringify(second.body)).toBe(201);
  await ok(s.owner.ctx, 'POST', '/api/me/active-shop', { shopId: s.shop.id });
  // End it (staging test control) → read-only COMPLIMENTARY_ENDED.
  await testActionApi(s.owner.ctx, 'end_complimentary');
  expect(await status(s.owner.ctx)).toMatchObject({ mode: 'READ_ONLY', reason: 'COMPLIMENTARY_ENDED' });
});

test('BQA-08 F28: a second shop needs the first one paid (403 SHOP_LIMIT_REACHED UNPAID_SHOP with the blocking shop); paying unlocks; read-only first shop blocks again', async ({ page }) => {
  test.setTimeout(120_000);
  const s = await shop4('US', 'F28');
  const r = await call(s.owner.ctx, 'POST', '/api/shops', { name: `QA second ${Date.now()}`, country: 'US' });
  expect(r.status).toBe(403);
  expect(r.body).toMatchObject({ code: 'SHOP_LIMIT_REACHED', details: { reason: 'UNPAID_SHOP', blockingShop: { id: s.shop.id } } });
  expect(r.body.message).toMatch(new RegExp(`Subscribe ${s.shop.name} before creating another shop`));
  const me = await ok(s.owner.ctx, 'GET', '/api/me');
  expect(me.shopCreation).toMatchObject({ allowed: false, reason: 'UNPAID_SHOP' });
  // UI: user menu → Create a new shop → AlertDialog.
  await signInContext(page, s.owner.email);
  await page.goto('/');
  await page.getByRole('button', { name: /account|user menu|^[A-Z]{2}$/i }).last().click();
  await page.getByRole('menuitem', { name: /Create a new shop/ }).click();
  await expect(page.getByRole('alertdialog', { name: new RegExp(`Subscribe ${s.shop.name} first`) })).toBeVisible();
  await page.screenshot({ path: shot6('bqa-08-second-shop-blocked') });
  await page.keyboard.press('Escape');
  // Pay → allowed; the second shop gets its own trial.
  await subscribeApi(s.owner.ctx);
  const second = await createShopApi(s.owner.ctx, `QA second ${Date.now()}`, 'US');
  const secondBilling = sql(`select status || ':' || ("trialEndsAt" > now() + interval '13 days')::text from shop_billing where "shopId"='${second.id}'`);
  expect(secondBilling).toBe('TRIALING:true');
  // A third while the second is in trial: blocked by the second (unpaid).
  const third = await call(s.owner.ctx, 'POST', '/api/shops', { name: `QA third ${Date.now()}`, country: 'US' });
  expect(third.status).toBe(403);
  expect(third.body.details.blockingShop.id).toBe(second.id);
  void jsonHeaders;
});

test('BQA-03b read-only after the past-due grace: Billing page plan block says "Read-only since … The last payment failed." (not the grace copy)', async ({ page }) => {
  test.fail(true, 'BUG-S6-03: plan block still shows "Payment failed · update your card by … to avoid read-only mode." once read-only');
  const s = await shop4('GB', 'DunCopy');
  await subscribeApi(s.owner.ctx);
  await testActionApi(s.owner.ctx, 'make_next_payment_fail');
  await testActionApi(s.owner.ctx, 'skip_past_due_14_days');
  await signInContext(page, s.owner.email);
  await page.goto('/settings/billing');
  await expect(page.getByText('Read-only · payment failed').first()).toBeVisible();
  await page.screenshot({ path: shot6('bug-s6-03-read-only-grace-copy'), fullPage: true });
  await expect(page.getByText(/to avoid read-only mode/)).toHaveCount(0, { timeout: 3000 });
  await expect(page.getByText(/Read-only since .*The last payment failed\./).first()).toBeVisible({ timeout: 3000 });
});

test('BQA-04b cancel at period end while the remaining trial runs (subscribed in trial): owner sees "Your subscription ends on …" and Resume', async ({ page }) => {
  test.fail(true, 'BUG-S6-02: TRIALING-with-subscription + cancelAtPeriodEnd shows "Subscribed · Monthly." only: no ends-on banner, no Resume, no frame banner');
  const s = await shop4('US', 'CancelTrial');
  await subscribeApi(s.owner.ctx);
  await testActionApi(s.owner.ctx, 'cancel_at_period_end');
  const d = await details(s.owner.ctx);
  expect(d).toMatchObject({ cancelAtPeriodEnd: true, status: 'TRIALING' });
  expect(d.actions.resume, 'API allows resume').toBe(true);
  await signInContext(page, s.owner.email);
  await page.goto('/settings/billing');
  await expect(page.getByText(/Subscribed · Monthly/).first()).toBeVisible();
  await page.screenshot({ path: shot6('bug-s6-02-cancel-in-trial'), fullPage: true });
  await expect(page.getByRole('button', { name: 'Resume subscription' })).toBeVisible({ timeout: 3000 });
  expect((await status(s.owner.ctx)).banner?.kind).toBe('CANCEL_SCHEDULED');
});

test('BQA-07b complimentary shop with no end date: Billing page shows no Subscribe (screens §9 "none"; G10 only 14 days before the end)', async ({ page }) => {
  test.fail(true, 'BUG-S6-04: complimentary (no end) owners see the Subscribe block and can start a paid subscription');
  await signInContext(page, 'owner.pk@demo.test');
  await page.goto('/settings/billing');
  await expect(page.getByText(/Complimentary · no end date/).first()).toBeVisible();
  await page.screenshot({ path: shot6('bug-s6-04-complimentary-subscribe'), fullPage: true });
  await expect(page.getByRole('region', { name: 'Plan' }).getByRole('button', { name: 'Subscribe' })).toHaveCount(0, { timeout: 3000 });
});
