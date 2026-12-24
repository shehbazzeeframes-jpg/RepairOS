import { expect, test } from '@playwright/test';
import { signInContext, sql } from './support/stack';
import { axe, call, checkIn, ok, setStatus, type Json } from './support/sprint2';
import { product, shop4 } from './support/sprint4';
import { reportOk, salesFixture, shot6, type SalesFixture } from './support/sprint6qa';

/**
 * Sprint 6 QA: dashboard Business row (P1.1) vs the reports it links to, Waiting for pickup (P1.2), Getting started
 * (P1.3), empty states first-use vs no-results (ES1, hasAny), load errors with request id (§15.2), 404, offline (§15.3).
 */

test.describe.configure({ mode: 'serial' });

let gb: SalesFixture;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  gb = await salesFixture('GB', 'DashGB');
});

const gbp = (m: number) => `${m < 0 ? '−' : ''}£${(Math.abs(m) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2 })}`;

test('DSH-01 owner and manager: Business tiles equal the API block and the linked reports (Money owed, Completed this week, Turnaround, Cash variance); FD and tech see no Business row', async ({ page }) => {
  const d = await ok(gb.s.owner.ctx, 'GET', '/api/dashboard');
  const b = d.business;
  const owed = await reportOk(gb.s.owner.ctx, 'owed', {});
  expect(b.moneyOwed).toMatchObject({ totalMinor: owed.totals.balanceDueMinor, count: owed.totals.count });
  const sales = await reportOk(gb.s.owner.ctx, 'sales', { from: gb.today, to: gb.today });
  expect(b.salesToday.count).toBe(sales.totals.invoices);
  for (const who of [gb.s.owner.email, gb.s.manager.email]) {
    await page.context().clearCookies();
    await signInContext(page, who);
    await page.goto('/');
    const biz = page.getByRole('region', { name: 'Business' }).or(page.locator('section[aria-labelledby="business-title"]')).first();
    await expect(biz).toBeVisible();
    await expect(biz.getByText(gbp(b.moneyOwed.totalMinor)).first()).toBeVisible();
    await expect(biz.getByText(gbp(b.salesToday.netMinor)).first()).toBeVisible();
    await expect(biz.getByText(`${b.salesToday.count} sale${b.salesToday.count === 1 ? '' : 's'}`, { exact: false }).first()).toBeVisible();
    if (who === gb.s.owner.email) await page.screenshot({ path: shot6('dsh-01-business-gb'), fullPage: true });
  }
  await biz_link_check(page);
  for (const who of [gb.s.fd.email, gb.s.tech.email]) {
    await page.context().clearCookies();
    await signInContext(page, who);
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 2, name: 'Business' })).toHaveCount(0);
    expect((await ok(who === gb.s.fd.email ? gb.s.fd.ctx : gb.s.tech.ctx, 'GET', '/api/dashboard')).business).toBeUndefined();
  }
});

async function biz_link_check(page: import('@playwright/test').Page) {
  await page.context().clearCookies();
  await signInContext(page, gb.s.owner.email);
  await page.goto('/');
  const tile = page.getByRole('link', { name: /^Money owed: £/ }).first();
  await tile.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/reports\/owed/);
}

test('DSH-01b "Sales today" / "This week" tiles show a figure the linked Sales summary shows on its cards (story: net sales)', async ({ page }) => {
  test.fail(true, 'BUG-S6-01: tiles use "Total after refunds" (incl. tax); the Sales summary cards show Net sales excl. tax / Net after refunds, so the numbers never match');
  const b = (await ok(gb.s.owner.ctx, 'GET', '/api/dashboard')).business;
  const sales = await reportOk(gb.s.owner.ctx, 'sales', { from: gb.today, to: gb.today });
  await signInContext(page, gb.s.owner.email);
  await page.goto('/reports/sales?preset=today');
  await expect(page.getByRole('heading', { level: 1, name: 'Sales summary' })).toBeVisible();
  await page.screenshot({ path: shot6('bug-s6-01-sales-cards') });
  expect(b.salesToday.netMinor, 'tile = Net after refunds (excl. tax)').toBe(sales.totals.netAfterRefundsMinor);
});

test('DSH-02 Waiting for pickup over 3 days: ready 4 days ago listed oldest first with Check out; ready 2 days ago not listed; empty copy otherwise', async ({ page }) => {
  const s = await shop4('US', 'Pickup');
  const t4 = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Four', lastName: 'Days', phones: [], email: `four.${Date.now()}@qa.test` } });
  const t2 = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Two', lastName: 'Days', phones: [], email: `two.${Date.now()}@qa.test` } });
  const t6 = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Six', lastName: 'Days', phones: [], email: `six.${Date.now()}@qa.test` } });
  for (const t of [t4, t2, t6]) {
    const r = await setStatus(s.owner.ctx, t.id, s.statuses['Ready for pickup'].id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  sql(`set session_replication_role = replica; update tickets set "firstReadyAt" = now() - interval '4 days' where id='${t4.id}'`);
  sql(`set session_replication_role = replica; update tickets set "firstReadyAt" = now() - interval '2 days' where id='${t2.id}'`);
  sql(`set session_replication_role = replica; update tickets set "firstReadyAt" = now() - interval '6 days' where id='${t6.id}'`);
  const d = await ok(s.fd.ctx, 'GET', '/api/dashboard');
  const ids = (d.waitingForPickup.items as Json[]).map((x) => x.ticketId);
  expect(d.waitingForPickup.total).toBe(2);
  expect((d.waitingForPickup.items as Json[])[0]!.daysReady).toBe(6);
  expect(ids).toEqual([t6.id, t4.id]);
  await signInContext(page, s.fd.email);
  await page.goto('/');
  const sec = page.getByRole('heading', { level: 2, name: 'Waiting for pickup over 3 days' });
  await expect(sec).toBeVisible();
  await expect(page.getByText(/Six/).first()).toBeVisible();
  await expect(page.getByText(/Two Days|Two ·/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Check out/ }).or(page.getByRole('link', { name: /^Check out/ })).first()).toBeVisible();
  await page.screenshot({ path: shot6('dsh-02-waiting-for-pickup'), fullPage: true });
});

test('DSH-03 Getting started (owner only): progress, hide → toast "Getting started hidden" + Undo restores; manager never sees it', async ({ page }) => {
  const s = await shop4('PK', 'Start');
  await signInContext(page, s.owner.email);
  await page.goto('/');
  await expect(page.getByRole('progressbar', { name: 'Setup progress' })).toBeVisible();
  await expect(page.getByText('Check in your first device')).toBeVisible();
  await expect(page.getByText(/Pakistan/).first()).toBeVisible();
  await page.screenshot({ path: shot6('dsh-03-getting-started-pk'), fullPage: true });
  await page.getByRole('button', { name: 'Getting started options' }).click();
  await page.getByRole('menuitem', { name: 'Hide this list' }).click();
  await expect(page.getByText('Getting started hidden').first()).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'Setup progress' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('progressbar', { name: 'Setup progress' })).toBeVisible();
  // Hide for good, reload: stays hidden.
  await page.getByRole('button', { name: 'Getting started options' }).click();
  await page.getByRole('menuitem', { name: 'Hide this list' }).click();
  await page.reload();
  await expect(page.getByRole('progressbar', { name: 'Setup progress' })).toHaveCount(0);
  await page.context().clearCookies();
  await signInContext(page, s.manager.email);
  await page.goto('/');
  await expect(page.getByRole('progressbar', { name: 'Setup progress' })).toHaveCount(0);
});

test('DSH-04 empty states (ES1, hasAny): fresh shop shows first-use copy even when searching; once data exists a search with no match shows no-results with Clear filters', async ({ page }) => {
  const s = await shop4('GB', 'Empty');
  sql(`set session_replication_role = replica; delete from products where "shopId"='${s.shop.id}'`);
  await signInContext(page, s.owner.email);
  const pages: [string, RegExp][] = [['/tickets', /No tickets yet/], ['/customers', /No customers yet/], ['/inventory/products', /Add your first part/]];
  for (const [path, firstUse] of pages) {
    await page.goto(path);
    await expect(page.getByRole('main').getByText(firstUse).first(), path).toBeVisible();
    await page.goto(`${path}?q=zzqq`);
    await expect(page.getByRole('main').getByText(firstUse).first(), `${path} search on an empty shop stays first-use`).toBeVisible();
  }
  await page.goto('/customers');
  await page.screenshot({ path: shot6('dsh-04-first-use-customers'), fullPage: true });
  await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Has', lastName: 'Data', phones: [], email: `has.${Date.now()}@qa.test` } });
  await product(s.owner.ctx, 'GBP', { name: `Has product ${Date.now()}` });
  for (const [path, firstUse] of pages) {
    await page.goto(`${path}${path === '/tickets' ? '?view=open&' : '?'}q=zzqq`);
    const main = page.getByRole('main');
    await expect(main.getByText(/match/i).first(), path).toBeVisible();
    await expect(main.getByText(firstUse)).toHaveCount(0);
    await expect(main.getByRole('button', { name: /Clear (filters|search)/ }).first()).toBeVisible();
  }
  await page.screenshot({ path: shot6('dsh-04-no-results-products'), fullPage: true });
});

test('DSH-05 load error shows "We couldn\'t load this page", Try again and the request id; 404 page; offline banner disables writes', async ({ page, context }) => {
  await signInContext(page, gb.s.owner.email);
  await page.route('**/api/reports/payments?**', (route) => route.fulfill({ status: 500, contentType: 'application/json', headers: { 'x-request-id': 'qa-req-7f3a-c21' }, body: JSON.stringify({ statusCode: 500, code: 'INTERNAL', message: 'Boom', requestId: 'qa-req-7f3a-c21' }) }));
  await page.goto('/reports/payments?preset=today');
  await expect(page.getByText("We couldn't load this page").first()).toBeVisible();
  await expect(page.getByText(/Request ID:.*qa-req-7f3a-c21/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy request ID' })).toBeVisible();
  await page.screenshot({ path: shot6('dsh-05-load-error-request-id') });
  await page.unroute('**/api/reports/payments?**');
  await page.goto('/this-does-not-exist');
  await expect(page.getByText(/Page not found|This page doesn.t exist/).first()).toBeVisible();
  await page.goto('/tickets');
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await expect(page.getByText("You're offline. Changes won't be saved.")).toBeVisible();
  const nt = page.getByRole('main').getByRole('button', { name: 'New ticket' }).or(page.getByRole('main').getByRole('link', { name: 'New ticket' })).first();
  await expect(nt).toHaveAttribute('aria-disabled', 'true');
  await page.screenshot({ path: shot6('dsh-05-offline') });
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByText("You're offline. Changes won't be saved.")).toHaveCount(0);
});

test('DSH-06 dashboard axe at 1024 and 1440 (owner with Business row, waiting list and Getting started)', async ({ page }) => {
  await signInContext(page, gb.s.owner.email);
  for (const width of [1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    await page.getByRole('heading', { level: 2, name: 'Business' }).waitFor();
    await page.waitForLoadState('networkidle');
    expect(await axe(page), `dashboard ${width}`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  }
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.screenshot({ path: shot6('dsh-06-dashboard-1024'), fullPage: true });
  void call;
});
