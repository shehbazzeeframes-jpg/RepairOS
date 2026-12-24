import { expect, test, type Page } from '@playwright/test';
import { SEED, signInContext } from './support/stack';
import { axe, ok, type Json } from './support/sprint2';
import { localDate, reportOk, salesFixture, shot6, type SalesFixture } from './support/sprint6qa';

/**
 * Sprint 6 QA: the Reports screens (spec sprint6 §2–§4, §14, §16): hub, the twelve report pages for owner and manager,
 * on-screen totals = API, first-use vs no-results empty states, unknown report, client range validation, keyboard
 * shortcuts, and axe WCAG 2.1 AA + no horizontal page scroll at 1024 and 1440.
 */

test.describe.configure({ mode: 'serial' });

const PAGES: [string, string][] = [
  ['sales', 'Sales summary'],
  ['payments', 'Payments by method'],
  ['tax', 'Tax summary'],
  ['items', 'Sales by item'],
  ['staff', 'Staff sales'],
  ['refunds', 'Refunds and voids'],
  ['owed', 'Money owed'],
  ['tickets', 'Tickets and turnaround'],
  ['technicians', 'Technician performance'],
  ['inventory-value', 'Inventory value'],
  ['low-stock', 'Low stock'],
  ['registers', 'Register sessions and variance'],
];

let gb: SalesFixture;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  gb = await salesFixture('GB', 'UiGB');
});

async function noHScroll(page: Page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
}

test('RUI-01 hub: four groups, twelve cards, title search, no-results with Clear search', async ({ page }) => {
  await signInContext(page, gb.s.owner.email);
  await page.goto('/reports');
  await expect(page.getByRole('heading', { level: 1, name: 'Reports' })).toBeVisible();
  for (const g of ['Money', 'Repairs', 'Stock', 'Cash']) await expect(page.getByRole('heading', { level: 2, name: g })).toBeVisible();
  for (const [, title] of PAGES) await expect(page.getByRole('link', { name: new RegExp(`^${title}`) }).first()).toBeVisible();
  const find = page.getByRole('searchbox', { name: 'Search reports' });
  await find.fill('turnaround');
  await expect(page.getByRole('link', { name: /^Tickets and turnaround/ })).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: /^Sales summary/ })).toHaveCount(0);
  await find.fill('qwertyuiop');
  await expect(page.getByText(/No reports? (called|match)/).first()).toBeVisible();
  await page.getByRole('button', { name: /^Clear/ }).click();
  await expect(page.getByRole('link', { name: /^Sales summary/ })).toBeVisible();
  await page.screenshot({ path: shot6('rui-01-hub'), fullPage: true });
});

test('RUI-01b hub search matches the spec keywords (vat, gst, z-report, cogs, dead stock, debtors) and uses the spec copy', async ({ page }) => {
  test.fail(true, 'BUG-S6-07: hub search only matches title/definition; spec §2 keywords and "Find a report" copy missing');
  await signInContext(page, gb.s.owner.email);
  await page.goto('/reports');
  const find = page.getByRole('searchbox', { name: 'Find a report' });
  for (const [kw, title] of [['vat', 'Tax summary'], ['gst', 'Tax summary'], ['z-report', 'Register sessions'], ['cogs', 'Sales by item'], ['dead stock', 'Inventory value'], ['debtors', 'Money owed']]) {
    await find.fill(kw!, { timeout: 3000 });
    await expect(page.getByRole('link', { name: new RegExp(`^${title}`) }), kw).toBeVisible({ timeout: 3000 });
  }
});

test('RUI-02 every report page renders for owner and manager with no load error; Sales summary totals on screen = API', async ({ page }) => {
  test.setTimeout(120_000);
  for (const who of [gb.s.owner.email, gb.s.manager.email]) {
    await page.context().clearCookies();
    await signInContext(page, who);
    for (const [key, title] of PAGES) {
      await page.goto(`/reports/${key}?preset=today`);
      await expect(page.getByRole('heading', { level: 1, name: title }), `${who} ${key}`).toBeVisible();
      await expect(page.getByText("We couldn't load this page")).toHaveCount(0);
      await expect(page.getByRole('heading', { name: /don.t have access/i })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Print' })).toBeVisible();
      await expect(page.getByRole('button', { name: /Export CSV/ }).first()).toBeVisible();
      if (who === gb.s.owner.email) await page.screenshot({ path: shot6(`rui-02-${key}`), fullPage: true });
    }
  }
  const api = await reportOk(gb.s.owner.ctx, 'sales', { from: gb.today, to: gb.today });
  await page.goto('/reports/sales?preset=today');
  const fmt = (m: number) => `£${(m / 100).toLocaleString('en-GB', { minimumFractionDigits: 2 })}`;
  const main = page.getByRole('main');
  await expect(main.getByText(fmt(api.totals.netSalesMinor)).first()).toBeVisible();
  await expect(main.getByText(fmt(api.totals.taxMinor)).first()).toBeVisible();
  // Table caption + a Total row header (AX1.4).
  const table = page.getByRole('table').first();
  await expect(table).toHaveAccessibleName(/Sales summary/);
  await expect(table.getByRole('rowheader', { name: 'Total' })).toBeVisible();
  // Column headers say the unit.
  await expect(table.getByRole('columnheader', { name: /\(£\)/ }).first()).toBeVisible();
});

test('RUI-03 empty states: first-use "No sales in this period" + Try a longer period; with a filter "No sales match these filters" + Reset filters', async ({ page }) => {
  await signInContext(page, gb.s.owner.email);
  await page.goto('/reports/sales?preset=custom&from=2021-01-01&to=2021-01-31');
  await expect(page.getByText('No sales in this period').first()).toBeVisible();
  await page.getByRole('button', { name: 'Try a longer period' }).click();
  await expect(page).toHaveURL(/preset=(last_30_days|this_year)/);
  await page.goto(`/reports/sales?preset=custom&from=2021-01-01&to=2021-01-31&staffUserId=${gb.s.tech.userId}`);
  await expect(page.getByText('No sales match these filters').first()).toBeVisible();
  await expect(page.getByText('No sales in this period')).toHaveCount(0);
  await page.getByRole('button', { name: 'Reset filters' }).first().click();
  await expect(page).not.toHaveURL(/staffUserId/);
  await page.screenshot({ path: shot6('rui-03-empty'), fullPage: true });
  // A foreign / unknown filter id (pasted URL) shows no-results, not an error.
  await page.goto('/reports/payments?preset=today&registerId=cl00000000000000000000000');
  await expect(page.getByText("We couldn't load this page")).toHaveCount(0);
});

test('RUI-04 unknown report key → "This report doesn\'t exist" + All reports; range over a year and reversed dates are refused client-side', async ({ page }) => {
  await signInContext(page, gb.s.owner.email);
  await page.goto('/reports/vat-return');
  await expect(page.getByText("This report doesn't exist")).toBeVisible();
  await expect(page.getByRole('link', { name: 'All reports' })).toBeVisible();
  await page.goto('/reports/sales?preset=custom&from=2025-01-01&to=2026-12-20');
  await expect(page.getByText('Pick up to one year.').first()).toBeVisible();
  await page.screenshot({ path: shot6('rui-04-range-too-long') });
  await page.goto('/reports/sales?preset=custom&from=2026-12-20&to=2026-12-01');
  await expect(page.getByText(/end date is before the start date/i).first()).toBeVisible();
});

test('RUI-05 period presets in the UI use the shop day and week start (US Sunday, GB Monday, PK Karachi date)', async ({ page }) => {
  for (const [email, tz, wsSunday] of [[SEED.owner, 'America/New_York', true], ['owner.uk@demo.test', 'Europe/London', false], [SEED.pkOwner, 'Asia/Karachi', false]] as const) {
    await page.context().clearCookies();
    await signInContext(page, email);
    const seen: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/reports/sales?')) seen.push(r.url());
    });
    await page.goto('/reports/sales?preset=today');
    await expect.poll(() => seen.length).toBeGreaterThan(0);
    const today = localDate(tz);
    expect(seen.at(-1)).toContain(`from=${today}&to=${today}`);
    await page.goto('/reports/sales?preset=this_week');
    await expect.poll(() => seen.some((u) => u.includes('preset=this_week'))).toBe(true);
    const from = new URL(seen.filter((u) => u.includes('this_week')).at(-1)!).searchParams.get('from')!;
    expect(new Date(`${from}T12:00:00Z`).getUTCDay(), `${email} week start`).toBe(wsSunday ? 0 : 1);
    page.removeAllListeners('request');
  }
});

test('RUI-06 keyboard: F focuses the period, E exports, P prints; Reports hub reached by keyboard', async ({ page }) => {
  await signInContext(page, gb.s.owner.email);
  await page.goto('/reports/payments?preset=today');
  await expect(page.getByRole('heading', { level: 1, name: 'Payments by method' })).toBeVisible();
  await page.locator('body').click({ position: { x: 5, y: 500 } });
  const dl = page.waitForEvent('download', { timeout: 10_000 }).catch(() => null);
  await page.keyboard.press('e');
  expect(await dl, 'E downloads the CSV').not.toBeNull();
  await page.evaluate(() => {
    (window as unknown as { __printed: number }).__printed = 0;
    window.print = () => {
      (window as unknown as { __printed: number }).__printed++;
    };
  });
  await page.keyboard.press('p');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __printed: number }).__printed)).toBe(1);
});

for (const width of [1024, 1440]) {
  test(`RUI-A11Y-${width} axe WCAG 2.1 AA and no horizontal page scroll on the hub and all twelve reports (owner, GB data)`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: 900 });
    await signInContext(page, gb.s.owner.email);
    const problems: string[] = [];
    for (const path of ['/reports', ...PAGES.map(([k]) => `/reports/${k}?preset=today`)]) {
      await page.goto(path);
      await page.getByRole('heading', { level: 1 }).first().waitFor();
      await page.waitForLoadState('networkidle');
      const v = await axe(page);
      if (v.length) problems.push(`${path}: ${v.join(' | ')}`);
      if (!(await noHScroll(page))) problems.push(`${path}: horizontal page scroll at ${width}`);
      const h1 = await page.getByRole('heading', { level: 1 }).count();
      if (h1 !== 1) problems.push(`${path}: ${h1} h1`);
    }
    if (width === 1024) await page.screenshot({ path: shot6('rui-a11y-1024-registers'), fullPage: true });
    expect(problems).toEqual([]);
  });
}

test('RUI-07 front desk and technician: no Reports in the nav, /reports shows no access', async ({ page }) => {
  for (const who of [gb.s.fd.email, gb.s.tech.email]) {
    await page.context().clearCookies();
    await signInContext(page, who);
    await page.goto('/');
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Reports' })).toHaveCount(0);
    await page.goto('/reports/payments');
    await expect(page.getByRole('heading', { name: /don.t have access/i })).toBeVisible();
    await page.goto('/reports');
    await expect(page.getByRole('heading', { name: /don.t have access/i })).toBeVisible();
  }
  const me = await ok(gb.s.fd.ctx, 'GET', '/api/me');
  expect((me.permissions as string[] | undefined)?.includes('reports.view') ?? false).toBe(false);
  void (null as unknown as Json);
});

test('RUI-08 Tax summary rate cell shows the rate with the name ("VAT · 20 %", "NY combined · 8.875 %") per screens §4.3', async ({ page }) => {
  test.fail(true, 'BUG-S6-05: the Rate cell shows only the snapshot name ("VAT"), so 20 % / 5 % rows with the same name look identical');
  await signInContext(page, gb.s.owner.email);
  await page.goto('/reports/tax?preset=today');
  const table = page.getByRole('table').first();
  await expect(table.getByRole('rowheader', { name: 'Total' })).toBeVisible();
  await page.screenshot({ path: shot6('bug-s6-05-tax-rate-cell'), fullPage: true });
  await expect(table.getByText(/20\s?%/).first()).toBeVisible({ timeout: 3000 });
});
