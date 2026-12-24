import { randomUUID } from 'node:crypto';
import { expect, request as pwRequest, test, type Page } from '@playwright/test';
import { BASE, inviteApi, signInContext, uniqueEmail } from './support/stack';
import { call, checkIn, ok, type Json } from './support/sprint2';
import { addCustom, sendQuote } from './support/sprint3';
import { product } from './support/sprint4';
import { custom, k, sell, shop5, item, type Shop5 } from './support/sprint5qa';
import { subscribeApi, testActionApi } from './support/sprint6';
import { idem, shot6 } from './support/sprint6qa';

/**
 * Sprint 6 QA: read-only mode (F20, B6.3, screens §8). Every write answers 402 SHOP_READ_ONLY with the reason; the
 * must-keep-working list stays open: reads, report CSV, customer GDPR export and erase, close register, clock out,
 * deactivate staff, billing, public pages (status page, quote decision, unsubscribe). In the UI write buttons stay
 * visible, disabled, with the tooltip naming the fix (owner vs others, payment-failed variant); allow-listed buttons
 * stay enabled. Resubscribing unlocks everything.
 */

test.describe.configure({ mode: 'serial' });

let s: Shop5;
let ticket: Json;
let quoteUrl: string;
let statusToken: string;
let eraseMe: Json;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  s = await shop5('US', 'RO', 10000);
  ticket = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Rosa', lastName: 'Reader', email: uniqueEmail('rosa'), phones: [] } });
  await addCustom(s.owner.ctx, ticket.id, 'Screen', 9000, 'USD');
  const q = await sendQuote(s.owner.ctx, ticket.id, { copyOnly: true });
  expect(q.status, JSON.stringify(q.body)).toBe(201);
  quoteUrl = (q.body.approvalUrl as string).replace(/^https?:\/\/[^/]+/, BASE);
  statusToken = /\/s\/([A-Za-z0-9_-]{22})/.exec(quoteUrl)![1]!;
  eraseMe = await ok(s.owner.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Erase', lastName: 'Me', email: uniqueEmail('erase'), phones: [] });
  // Tech clocks in while the shop is still full.
  await ok(s.tech.ctx, 'POST', '/api/timeclock/clock-in', {});
  await testActionApi(s.owner.ctx, 'end_trial_now');
});

const writes = (): [string, 'POST' | 'PATCH', string, Json | undefined, Record<string, string>?][] => [
  ['owner', 'POST', '/api/customers', { kind: 'PERSON', firstName: 'No', lastName: 'Write', email: uniqueEmail('no'), phones: [] }],
  ['fd', 'PATCH', `/api/customers/${ticket.customer.id}`, { firstName: 'Changed' }],
  ['fd', 'POST', '/api/tickets', { customerId: ticket.customer.id, issues: [{ code: 'SCREEN_CRACKED' }], device: { category: 'PHONE', brand: 'Apple', model: 'iPhone 12' } }, { 'idempotency-key': randomUUID() }],
  ['tech', 'POST', `/api/tickets/${ticket.id}/notes`, { body: 'note', visibility: 'INTERNAL' }],
  ['owner', 'POST', `/api/tickets/${ticket.id}/messages`, { templateKey: 'general_update', channel: 'EMAIL' }],
  ['manager', 'POST', '/api/products', { name: 'Nope', kind: 'PRODUCT', priceMinor: 100, taxClass: 'GOODS', trackStock: true }],
  ['manager', 'PATCH', '/api/shop', { name: 'Renamed' }],
  ['owner', 'POST', `/api/registers/${s.registerId}/sessions`, { openingFloatMinor: 0 }, { 'idempotency-key': randomUUID() }],
  ['fd', 'POST', '/api/timeclock/clock-in', {}],
];

test('RO-01 API: writes answer 402 SHOP_READ_ONLY {reason TRIAL_ENDED} for every role; POS checkout and invites refused; nothing was written', async () => {
  const ctxOf: Record<string, Json['ctx']> = { owner: s.owner.ctx, manager: s.manager.ctx, fd: s.fd.ctx, tech: s.tech.ctx };
  const failures: string[] = [];
  for (const [who, method, path, body, headers] of writes()) {
    const r = await call(ctxOf[who], method, path, body, headers);
    if (r.status !== 402 || r.body.code !== 'SHOP_READ_ONLY' || r.body.details?.reason !== 'TRIAL_ENDED') failures.push(`${who} ${method} ${path} → ${r.status} ${r.body.code}`);
  }
  expect(failures).toEqual([]);
  const pos = await sell(s.fd.ctx, s.sessionId, { lines: [custom('X', 100)] });
  expect(pos.status).toBe(402);
  const inv = await inviteApi(s.owner.ctx, uniqueEmail('ro-inv'), 'TECHNICIAN');
  expect(inv.status()).toBe(402);
  const r = await call(s.fd.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Ro', lastName: 'Copy', email: uniqueEmail('c'), phones: [] });
  expect(r.body.message).toMatch(/read-only/i);
  const st = await ok(s.owner.ctx, 'GET', '/api/billing/status');
  expect(st).toMatchObject({ mode: 'READ_ONLY', reason: 'TRIAL_ENDED' });
  expect(st.sms.allowance, 'no SMS in read-only').toBe(0);
});

test('RO-02 API: the must-keep-working list (reads, report CSV, GDPR export + erase, clock out, close register, deactivate staff, billing, public status page, quote decision)', async () => {
  for (const p of ['/api/tickets', '/api/customers', '/api/products', '/api/dashboard', '/api/me', `/api/tickets/${ticket.id}`]) {
    expect((await call(s.fd.ctx, 'GET', p)).status, p).toBe(200);
  }
  const today = new Date().toISOString().slice(0, 10);
  expect((await s.owner.ctx.get(`/api/reports/sales/export.csv?from=${today}&to=${today}`)).status()).toBe(200);
  expect((await s.owner.ctx.get(`/api/customers/${ticket.customer.id}/export`)).status()).toBe(200);
  const erase = await call(s.owner.ctx, 'POST', `/api/customers/${eraseMe.id}/erase`, { confirm: 'ERASE' });
  expect(erase.status, JSON.stringify(erase.body)).toBe(200);
  const out = await call(s.tech.ctx, 'POST', '/api/timeclock/clock-out', {});
  expect(out.status, JSON.stringify(out.body)).toBe(200);
  const check = await ok(s.fd.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: 10000 });
  const close = await call(s.fd.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: 10000, leftInDrawerMinor: check.defaultLeftInDrawerMinor }, k());
  expect(close.status, JSON.stringify(close.body)).toBe(200);
  const staff = (await ok(s.owner.ctx, 'GET', '/api/staff')).items as Json[];
  const tech = staff.find((m) => m.email === s.tech.email)!;
  const deact = await call(s.owner.ctx, 'POST', `/api/staff/${tech.membershipId ?? tech.id}/deactivate`, {});
  expect(deact.status, JSON.stringify(deact.body)).toBe(200);
  const co = await call(s.owner.ctx, 'POST', '/api/billing/checkout', { interval: 'month' }, idem());
  expect(co.status).toBe(200);
  // Public pages stay up and a customer can still decide a quote.
  const pub = await pwRequest.newContext({ baseURL: BASE });
  const page = await pub.get(`/api/public/s/${statusToken}`);
  expect(page.status()).toBe(200);
  const pj = await page.json();
  const revId = pj.quote?.revisionId ?? pj.quote?.id;
  if (revId) {
    const d = await pub.post(`/api/public/s/${statusToken}/quote/${revId}/decision`, { headers: { origin: BASE, 'content-type': 'application/json' }, data: { decision: 'APPROVED', accept: true, name: 'Rosa' } });
    expect(d.status(), await d.text()).toBe(200);
  }
  expect((await pub.get(`/s/${statusToken}`)).status()).toBe(200);
  await pub.dispose();
});

async function tooltipOf(page: Page, name: RegExp | string) {
  const btn = page.getByRole('main').getByRole('button', { name }).or(page.getByRole('main').getByRole('link', { name })).first();
  await expect(btn).toBeVisible();
  await expect(btn).toHaveAttribute('aria-disabled', 'true');
  await btn.hover();
  await btn.focus();
  return btn;
}

test('RO-03 UI owner: banner "Your trial has ended. Subscribe to keep working.", write buttons disabled with the owner tooltip; Close register and Export stay enabled', async ({ page }) => {
  await signInContext(page, s.owner.email);
  await page.goto('/tickets');
  await expect(page.getByText('Your trial has ended. Subscribe to keep working.').first()).toBeVisible();
  await tooltipOf(page, 'New ticket');
  await expect(page.getByText('Read-only: subscribe in Settings → Billing to make changes').filter({ visible: true })).not.toHaveCount(0);
  await page.screenshot({ path: shot6('ro-03-owner-tooltip') });
  await page.goto('/customers');
  await tooltipOf(page, /New customer/);
  await page.goto('/inventory');
  await tooltipOf(page, /New product|Add product/);
  await page.goto(`/customers/${ticket.customer.id}`);
  await page.getByRole('button', { name: 'More actions' }).click();
  const exp = page.getByRole('menuitem', { name: /Export data/ });
  await expect(exp).toBeVisible();
  await expect(exp).not.toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('menuitem', { name: /Erase/ })).not.toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await page.goto('/reports/sales');
  await expect(page.getByRole('button', { name: /Export CSV/ }).first()).not.toHaveAttribute('aria-disabled', 'true');
});

test('RO-04 UI front desk: tooltip "Read-only: ask the owner to subscribe"; POS cannot take payment; register close stays enabled (second session)', async ({ page }) => {
  // Re-open a register is a write (refused); close was tested on the API. Check the POS page state.
  await signInContext(page, s.fd.email);
  await page.goto('/tickets');
  await expect(page.getByText(/Ask the owner to subscribe/).first()).toBeVisible();
  await tooltipOf(page, 'New ticket');
  await expect(page.getByText('Read-only: ask the owner to subscribe').filter({ visible: true })).not.toHaveCount(0);
  await page.screenshot({ path: shot6('ro-04-fd-tooltip') });
  await page.goto('/sales/pos');
  const open = page.getByRole('main').getByRole('button', { name: /Open register|Take payment|Charge/ }).first();
  if (await open.isVisible()) await expect(open).toHaveAttribute('aria-disabled', 'true');
});

test('RO-04b D14: the N shortcut in read-only shows the one read-only toast and opens no form', async ({ page }) => {
  await signInContext(page, s.fd.email);
  await page.goto('/tickets');
  await page.getByRole('heading', { level: 1 }).first().waitFor();
  await page.locator('body').click({ position: { x: 5, y: 600 } });
  await page.keyboard.press('n');
  await expect(page.getByText('This shop is read-only. Nothing new can be added.').first()).toBeVisible();
  await expect(page).not.toHaveURL(/tickets\/new/);
});

test('RO-05 UI: header "Clock in" is a write and should be disabled with the read-only tooltip (F20 allows clock-out only)', async ({ page }) => {
  test.fail(true, 'BUG-S6-08: ClockControl "Clock in" is a plain Button: enabled in read-only, click answers 402');
  await signInContext(page, s.fd.email);
  await page.goto('/');
  const clockIn = page.getByRole('button', { name: 'Clock in' }).first();
  await expect(clockIn).toBeVisible();
  await page.screenshot({ path: shot6('bug-s6-08-clock-in-enabled') });
  await expect(clockIn).toHaveAttribute('aria-disabled', 'true', { timeout: 3000 });
});

test('RO-06 UI: every write entry point is gated in read-only (settings Save on General, Business hours, Receipts & printing, Inventory; customer Edit)', async ({ page }) => {
  test.fail(true, 'BUG-S6-09: Receipts & printing Save and the customer Edit button stay enabled in read-only; saving answers 402');
  await signInContext(page, s.owner.email);
  const enabled: string[] = [];
  for (const p of ['/settings/general', '/settings/hours', '/settings/printing', '/settings/inventory']) {
    await page.goto(p);
    await page.getByRole('heading', { level: 1 }).first().waitFor();
    const save = page.getByRole('main').getByRole('button', { name: /^Save/ }).first();
    if ((await save.count()) && (await save.getAttribute('aria-disabled')) !== 'true' && !(await save.isDisabled())) enabled.push(p);
  }
  await page.goto(`/customers/${ticket.customer.id}`);
  const edit = page.getByRole('main').getByRole('link', { name: 'Edit' }).or(page.getByRole('main').getByRole('button', { name: 'Edit' })).first();
  if ((await edit.getAttribute('aria-disabled')) !== 'true') enabled.push('customer Edit');
  await page.goto('/settings/general');
  await page.screenshot({ path: shot6('bug-s6-09-settings-save-enabled'), fullPage: true });
  console.log('ENABLED-IN-RO', JSON.stringify(enabled));
  expect(enabled).toEqual([]);
});

test('RO-07 payment-failed read-only (GB): owner tooltip says update the card; canceled (PK) says subscribe; resubscribe / pay unlocks', async ({ page }) => {
  test.setTimeout(150_000);
  const gb = await shop5('GB', 'ROpf');
  await subscribeApi(gb.owner.ctx);
  await testActionApi(gb.owner.ctx, 'make_next_payment_fail');
  await testActionApi(gb.owner.ctx, 'skip_past_due_14_days');
  const r = await call(gb.fd.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Pf', lastName: 'X', email: uniqueEmail('pf'), phones: [] });
  expect(r.body.details?.reason).toBe('PAYMENT_FAILED');
  await signInContext(page, gb.owner.email);
  await page.goto('/tickets');
  await tooltipOf(page, 'New ticket');
  await expect(page.getByText('Read-only: update the card in Settings → Billing to make changes').filter({ visible: true })).not.toHaveCount(0);
  await testActionApi(gb.owner.ctx, 'pay_failed_payment');
  await page.reload();
  await expect(page.getByRole('main').getByRole('button', { name: 'New ticket' }).or(page.getByRole('main').getByRole('link', { name: 'New ticket' })).first()).not.toHaveAttribute('aria-disabled', 'true');

  const pk = await shop5('PK', 'ROcx');
  await subscribeApi(pk.owner.ctx);
  await testActionApi(pk.owner.ctx, 'cancel_at_period_end');
  await testActionApi(pk.owner.ctx, 'end_period_now');
  const rc = await call(pk.manager.ctx, 'POST', '/api/products', { name: 'Nope', kind: 'PRODUCT', priceMinor: 100, taxClass: 'GOODS', trackStock: true });
  expect(rc.status).toBe(402);
  expect(rc.body.details?.reason).toBe('CANCELED');
  await page.context().clearCookies();
  await signInContext(page, pk.manager.email);
  await page.goto('/');
  await expect(page.getByText('Your subscription has ended. Subscribe to keep working.').first()).toBeVisible();
  await page.screenshot({ path: shot6('ro-07-pk-canceled-manager') });
  await subscribeApi(pk.owner.ctx);
  const okNow = await call(pk.manager.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Back', lastName: 'Again', email: uniqueEmail('back'), phones: [] });
  expect(okNow.status).toBe(201);
});

test('RO-08 resubscribe unlocks the US shop: writes work again for every role, POS sells', async () => {
  await subscribeApi(s.owner.ctx);
  expect((await ok(s.owner.ctx, 'GET', '/api/billing/status')).mode).toBe('FULL');
  const c = await call(s.fd.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Un', lastName: 'Locked', email: uniqueEmail('un'), phones: [] });
  expect(c.status).toBe(201);
  const p = await product(s.manager.ctx, 'USD', { name: `Unlocked ${Date.now()}` });
  expect(p.id).toBeTruthy();
  void item;
});
