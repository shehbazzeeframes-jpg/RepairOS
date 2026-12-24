import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { apiAs, SEED, shot, signInContext } from './support/stack';
import { csvEnds } from './support/sprint6';

/*
 * Sprint 6 reports on the real stack (seeded US demo shop, COMPLIMENTARY billing): the owner sees the hub and a report
 * with data; front desk (no reports.view) gets the no-access page and a 403 from the API; a CSV export downloads with
 * the UTF-8 BOM and ends with the Total row.
 */

test('RPT-01 owner sees the reports hub and the sales summary with totals', async ({ page }) => {
  await signInContext(page, SEED.owner);
  await page.goto('/reports');
  await expect(page.getByRole('heading', { level: 1, name: 'Reports' })).toBeVisible();
  for (const name of ['Sales summary', 'Money owed', 'Low stock', 'Register sessions and variance'])
    await expect(page.getByRole('link', { name: new RegExp(name) }).first()).toBeVisible();
  await page.goto('/reports/sales?preset=last_30_days');
  await expect(page.getByRole('heading', { level: 1, name: 'Sales summary' })).toBeVisible();
  await expect(page.getByRole('table').first()).toBeVisible();
  await expect(page.getByText("We couldn't load this page")).toHaveCount(0);
  await page.screenshot({ path: shot('rpt-01-sales'), fullPage: true });

  const ctx = await apiAs(SEED.owner);
  // The API takes the dates (the web turns the preset into from/to; a bare preset is a 400).
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
  const res = await ctx.get(`/api/reports/sales?from=${from}&to=${to}&preset=last_30_days`);
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body.meta.key).toBe('sales');
  expect(body.totals).toHaveProperty('netSalesMinor');
});

test('RPT-02 front desk has no Reports nav, sees no access, and the API answers 403', async ({ page }) => {
  await signInContext(page, SEED.frontdesk);
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Reports' })).toHaveCount(0);
  await page.goto('/reports/sales');
  await expect(page.getByRole('heading', { name: /don.t have access/i })).toBeVisible();
  const ctx = await apiAs(SEED.frontdesk);
  expect((await ctx.get('/api/reports/sales')).status()).toBe(403);
  expect((await ctx.get('/api/reports/sales/export.csv')).status()).toBe(403);
});

test('RPT-03 Export CSV downloads a file with the BOM that ends with the Total row', async ({ page }) => {
  await signInContext(page, SEED.owner);
  await page.goto('/reports/payments?preset=last_30_days');
  await expect(page.getByRole('heading', { level: 1, name: 'Payments by method' })).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^repairos-payments-.*\.csv$/);
  const ends = csvEnds(readFileSync((await download.path())!));
  expect(ends.bom, 'the saved file keeps the UTF-8 BOM').toBe(true);
  expect(ends.last.split(',')[0]!.replace(/"/g, '')).toBe('Total');
  await expect(page.getByText(/^Downloaded /).first()).toBeVisible();

  // The API stream itself: BOM first, Total last.
  const ctx = await apiAs(SEED.owner);
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
  const res = await ctx.get(`/api/reports/sales/export.csv?from=${from}&to=${to}`);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/text\/csv/);
  const api = csvEnds(await res.body());
  expect(api.bom).toBe(true);
  expect(api.last.split(',')[0]!.replace(/"/g, '')).toBe('Total');
});
