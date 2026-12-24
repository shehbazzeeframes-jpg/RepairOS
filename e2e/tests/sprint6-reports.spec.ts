import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { CSV_TRUNCATION_MARKER, REPORT_KEYS, REPORTS } from '@repairos/contracts';
import { meAs } from './support/fixtures';
import { apiError, toast } from './support/mock-api';
import { mockSprint6, owedReport, salesReport } from './support/sprint6';

/** Sprint 6 reports hub, report pages, filters, export and print (spec sprint6 §2–§6). */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

test('hub lists every report in four groups, search narrows it and / focuses search', async ({ page }) => {
  await mockSprint6(page);
  await page.goto('/reports');
  await expect(page.getByRole('heading', { level: 1, name: 'Reports' })).toBeVisible();
  for (const g of ['Money', 'Repairs', 'Stock', 'Cash']) await expect(page.getByRole('heading', { level: 2, name: g })).toBeVisible();
  for (const k of REPORT_KEYS) await expect(page.getByRole('link', { name: REPORTS[k].title })).toBeVisible();
  await axe(page);
  await page.keyboard.press('/');
  await expect(page.getByRole('searchbox', { name: 'Search reports' })).toBeFocused();
  await page.keyboard.type('tax');
  await expect(page.getByRole('link', { name: REPORTS.tax.title })).toBeVisible();
  await expect(page.getByRole('link', { name: REPORTS.sales.title })).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search reports' }).fill('zzz');
  await expect(page.getByRole('heading', { name: 'No reports match “zzz”' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(page.getByRole('link', { name: REPORTS.sales.title })).toBeVisible();
});

test('sales summary shows totals, chart, table with a totals row and cost columns for owners', async ({ page }) => {
  const api = await mockSprint6(page);
  await page.goto('/reports/sales');
  await expect(page.getByRole('heading', { level: 1, name: 'Sales summary' })).toBeVisible();
  await expect(page.getByText(/This month: .* · Europe\/London/)).toBeVisible();
  await expect(page.getByText('Net after refunds').first()).toBeVisible();
  await expect(page.getByText('Gross profit').first()).toBeVisible();
  await expect(page.getByRole('figure')).toBeVisible();
  const table = page.getByRole('table', { name: /Sales summary/ });
  await expect(table.getByRole('rowheader', { name: 'Total' })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Margin (%)' })).toBeVisible();
  await expect(page.getByText(/Cost unknown for 2 lines/)).toBeVisible();
  await axe(page);
  const call = api.calls('GET', '/api/reports/sales')[0]!;
  const q = new URLSearchParams(call.search);
  expect(q.get('preset')).toBe('this_month');
  expect(q.get('groupBy')).toBe('day');
});

test('front desk without reports.view sees no Reports nav and no access on the page', async ({ page }) => {
  await mockSprint6(page, { me: meAs('FRONT_DESK') });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
  await page.goto('/reports/sales');
  await expect(page.getByRole('heading', { level: 1, name: "You don't have access to this page" })).toBeVisible();
});

test('manager sees sales without cost columns when the API sends no cost', async ({ page }) => {
  await mockSprint6(page, { me: meAs('MANAGER'), reports: { sales: (s) => salesReport(s, { cost: false }) } });
  await page.goto('/reports/sales');
  const table = page.getByRole('table', { name: /Sales summary/ });
  await expect(table.getByRole('rowheader', { name: 'Total' })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Margin (%)' })).toHaveCount(0);
  await expect(page.getByText('Gross profit')).toHaveCount(0);
});

test('a period change pushes the URL, refetches, and Back restores it', async ({ page }) => {
  const api = await mockSprint6(page);
  await page.goto('/reports/sales');
  await expect(page.getByRole('table', { name: /Sales summary/ })).toBeVisible();
  await page.getByRole('combobox', { name: 'Period' }).click();
  await page.getByRole('option', { name: 'Last month' }).click();
  await expect(page).toHaveURL(/preset=last_month/);
  await expect.poll(() => api.calls('GET', '/api/reports/sales').some((c) => c.search.includes('preset=last_month'))).toBe(true);
  await page.goBack();
  await expect(page).not.toHaveURL(/last_month/);
  await expect(page.getByRole('combobox', { name: 'Period' })).toContainText('This month');
});

test('first-use empty state vs no-results with Reset filters', async ({ page }) => {
  await mockSprint6(page, { reports: { sales: (s) => salesReport(s, { empty: true }) } });
  await page.goto('/reports/sales');
  await expect(page.getByRole('heading', { name: 'No sales in this period' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try a longer period' })).toBeVisible();
  await page.goto('/reports/sales?registerId=reg_1');
  await expect(page.getByRole('heading', { name: 'No sales match these filters' })).toBeVisible();
  await page.getByRole('button', { name: 'Reset filters' }).first().click();
  await expect(page).not.toHaveURL(/registerId/);
});

test('over a year shows the range error and makes no request', async ({ page }) => {
  const api = await mockSprint6(page);
  await page.goto('/reports/sales?from=2025-01-01&to=2026-12-01');
  await expect(page.getByText('Pick up to one year.').first()).toBeVisible();
  expect(api.calls('GET', '/api/reports/sales')).toHaveLength(0);
});

test('report timeout offers a shorter period, with the request id', async ({ page }) => {
  await mockSprint6(page, {
    handlers: {
      'GET /api/reports/:key': (r) => r.fulfill({ status: 503, json: apiError(503, 'REPORT_TIMEOUT', 'Too slow'), headers: { 'x-request-id': 'req_abc123' } }),
    },
  });
  await page.goto('/reports/payments');
  await expect(page.getByRole('heading', { name: 'This report took too long' })).toBeVisible();
  await expect(page.getByText('req_abc123')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Last 30 days' })).toBeVisible();
});

test('unknown report key', async ({ page }) => {
  await mockSprint6(page);
  await page.goto('/reports/nope');
  await expect(page.getByRole('heading', { level: 1, name: "This report doesn't exist" })).toBeVisible();
  await page.getByRole('link', { name: 'All reports' }).click();
  await expect(page).toHaveURL(/\/reports$/);
});

test('money owed is a snapshot with age buckets and a search', async ({ page }) => {
  const api = await mockSprint6(page);
  await page.goto('/reports/owed');
  await expect(page.getByRole('heading', { level: 1, name: 'Money owed' })).toBeVisible();
  await expect(page.getByText(/^As of now/)).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Period' })).toHaveCount(0);
  await expect(page.getByText('1 invoice over 90 days')).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search customer or invoice' }).fill('jane');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/q=jane/);
  await expect.poll(() => api.calls('GET', '/api/reports/owed').some((c) => c.search.includes('q=jane'))).toBe(true);
  await axe(page);
});

test('money owed empty state', async ({ page }) => {
  await mockSprint6(page, { reports: { owed: (s) => owedReport(s, { empty: true }) } });
  await page.goto('/reports/owed');
  await expect(page.getByRole('heading', { name: 'Nobody owes you money' })).toBeVisible();
});

test('tax summary for GB shows the VAT note and reconciliation line', async ({ page }) => {
  await mockSprint6(page);
  await page.goto('/reports/tax');
  await expect(page.getByText(/^This is not a VAT return/)).toBeVisible();
  await expect(page.getByText('Matches the tax on 12 invoices and 1 credit note in this period.')).toBeVisible();
  await axe(page);
});

test('low stock groups by supplier with Create purchase order', async ({ page }) => {
  await mockSprint6(page);
  await page.goto('/reports/low-stock');
  await expect(page.getByRole('heading', { level: 2, name: 'Parts Direct' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'No supplier' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Create purchase order' })).toHaveAttribute('href', /supplierId=sup_1/);
  await axe(page);
});

// ---------- CSV export (§6) ----------

test('export downloads the CSV and confirms with a toast', async ({ page }) => {
  await mockSprint6(page);
  await page.goto('/reports/payments');
  await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  expect((await download).suggestedFilename()).toBe('payments-report.csv');
  await expect(toast(page, 'Downloaded payments-report.csv')).toBeVisible();
});

test('export: 429 names the retry time; 422 offers Last 30 days; a cut file is flagged', async ({ page }) => {
  let mode: 'rate' | 'large' | 'cut' = 'rate';
  await mockSprint6(page, {
    csv: () =>
      mode === 'rate'
        ? { status: 429, body: JSON.stringify(apiError(429, 'RATE_LIMITED', 'Slow down')), headers: { 'retry-after': '600' } }
        : mode === 'large'
          ? { status: 422, body: JSON.stringify(apiError(422, 'EXPORT_TOO_LARGE', 'Too big')) }
          : { status: 200, body: `Day,Net\r\n2026-12-01,1.00\r\n${CSV_TRUNCATION_MARKER}\r\n` },
  });
  await page.goto('/reports/payments');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await expect(page.getByText("You've exported a lot this hour")).toBeVisible();
  await expect(page.getByText(/Try again after \d{1,2}:\d{2}/)).toBeVisible();
  mode = 'large';
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await expect(page.getByText('This export is too large')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Last 30 days' })).toBeVisible();
  mode = 'cut';
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await expect(page.getByText('The export stopped before the end')).toBeVisible();
});

test('managers without reports.export? owners export; sales has the detail export menu', async ({ page }) => {
  await mockSprint6(page);
  await page.goto('/reports/sales');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await expect(page.getByRole('menuitem', { name: /Invoice lines \(detail\)/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /This report/ })).toBeVisible();
});

// ---------- Print (§5) ----------

test('print view: A4 portrait for few columns, header and filters print-only', async ({ page }) => {
  await mockSprint6(page);
  await page.goto('/reports/payments');
  await expect(page.getByRole('table', { name: /Payments by method/ })).toBeVisible();
  const root = page.locator('[data-report-root]');
  await expect(root).toHaveAttribute('data-paper', 'a4');
  await expect(root).toHaveAttribute('data-orientation', 'portrait');
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('[data-print-only]').getByText('Fix It Phones')).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Report filters' })).toBeHidden();
  await expect(page.getByRole('navigation').first()).toBeHidden();
});

test('a wide report prints landscape', async ({ page }) => {
  await mockSprint6(page);
  await page.goto('/reports/sales');
  await expect(page.getByRole('table', { name: /Sales summary/ })).toBeVisible();
  await expect(page.locator('[data-report-root]')).toHaveAttribute('data-orientation', 'landscape');
});

for (const [key, heading, sample] of [
  ['items', 'Sales by item', 'iPhone 13 screen replacement'],
  ['staff', 'Staff sales', 'Sam Lee'],
  ['refunds', 'Refunds and voids', 'CN-00007'],
  ['tickets', 'Tickets and turnaround', 'Waiting for parts'],
  ['technicians', 'Technician performance', 'Priya Shah'],
  ['inventory-value', 'Inventory value', 'Galaxy S22 screen'],
  ['registers', 'Register sessions and variance', 'Front counter'],
] as const) {
  test(`${key} report renders its real data with totals`, async ({ page }) => {
    await mockSprint6(page);
    await page.goto(`/reports/${key}`);
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    await expect(page.getByRole('table').first()).toBeVisible();
    await expect(page.getByText(sample).first()).toBeVisible();
    await expect(page.getByText("We couldn't load this page")).toHaveCount(0);
  });
}
