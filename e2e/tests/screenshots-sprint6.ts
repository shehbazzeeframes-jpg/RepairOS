import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { meAs } from './support/fixtures';
import { meWith, mockSprint6, type Sprint6Options } from './support/sprint6';

/** Sprint 6 reports, billing, dashboard and polish screens → docs/screens/sprint6/*.png at 1440×900 and 1024×768 (mocked API). */
const OUT_DIR = fileURLToPath(new URL('../../docs/screens/sprint6/', import.meta.url));

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

const BUSINESS = {
  salesToday: { netMinor: 115500, count: 14, refundsMinor: 6000 },
  thisWeek: { netMinor: 421000, lastWeekNetMinor: 375900, changePct: 12, daysCompared: 4 },
  completedThisWeek: 18,
  medianTurnaround30d: 57.6,
  moneyOwed: { count: 3, totalMinor: 41200 },
  lowStock: 6,
  cashVariance7d: { netMinor: -1250, sessions: 2, beyondThreshold: 2, thresholdMinor: 500 },
};

const DASHBOARD: Sprint6Options['dashboard'] = {
  business: BUSINESS,
  waitingForPickup: {
    items: [
      { ticketId: 'tkt_1', numberLabel: 'T-1042', customerName: 'Jane Smith', deviceLabel: 'iPhone 13', firstReadyAt: new Date(Date.now() - 5 * 86_400_000).toISOString(), daysReady: 5, paymentState: 'PAID' },
      { ticketId: 'tkt_2', numberLabel: 'T-1038', customerName: 'Ali Khan', deviceLabel: 'Galaxy S22', firstReadyAt: new Date(Date.now() - 4 * 86_400_000).toISOString(), daysReady: 4, paymentState: 'BALANCE_DUE' },
    ],
    total: 7,
  },
  gettingStarted: {
    dismissed: false,
    items: [
      { key: 'shop_details', done: true },
      { key: 'tax_rates', done: true },
      { key: 'price_list', done: false, progress: { value: 2, max: 5 } },
      { key: 'invite_team', done: false },
      { key: 'products', done: false },
      { key: 'open_register', done: false },
      { key: 'first_ticket', done: true },
      { key: 'subscribe', done: false },
    ],
  },
};

export function sprint6Screenshots() {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
  ]) {
    test.describe(`sprint 6 ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const shot = async (page: Page, name: string, fullPage = true) => {
        await settle(page);
        await page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png`, fullPage });
      };

      test('reports hub', async ({ page }) => {
        await mockSprint6(page);
        await page.goto('/reports');
        await expect(page.getByRole('heading', { level: 1, name: 'Reports' })).toBeVisible();
        await shot(page, 'reports-hub');
      });

      for (const [name, path, table] of [
        ['report-sales', '/reports/sales', /Sales summary/],
        ['report-payments', '/reports/payments', /Payments by method/],
        ['report-tax-gb', '/reports/tax', /Tax summary/],
        ['report-owed', '/reports/owed', /Money owed/],
      ] as const) {
        test(name, async ({ page }) => {
          await mockSprint6(page);
          await page.goto(path);
          await expect(page.getByRole('table', { name: table }).first()).toBeVisible();
          await shot(page, name);
        });
      }

      for (const [name, path, heading] of [
        ['report-items', '/reports/items', 'Sales by item'],
        ['report-staff', '/reports/staff', 'Staff sales'],
        ['report-refunds', '/reports/refunds', 'Refunds and voids'],
        ['report-tickets', '/reports/tickets', 'Tickets and turnaround'],
        ['report-technicians', '/reports/technicians', 'Technician performance'],
        ['report-inventory-value', '/reports/inventory-value', 'Inventory value'],
        ['report-registers', '/reports/registers', 'Register sessions and variance'],
      ] as const) {
        test(name, async ({ page }) => {
          await mockSprint6(page);
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
          await expect(page.getByRole('table').first()).toBeVisible();
          await shot(page, name);
        });
      }

      test('report-low-stock', async ({ page }) => {
        await mockSprint6(page);
        await page.goto('/reports/low-stock');
        await expect(page.getByRole('heading', { level: 2, name: 'Parts Direct' })).toBeVisible();
        await shot(page, 'report-low-stock');
      });

      test('report print view', async ({ page }) => {
        await mockSprint6(page);
        await page.goto('/reports/sales');
        await expect(page.getByRole('table', { name: /Sales summary/ })).toBeVisible();
        await page.emulateMedia({ media: 'print' });
        await shot(page, 'report-print-sales');
      });

      test('banner trial ending', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'trial_ending' }, dashboard: DASHBOARD });
        await page.goto('/');
        await expect(page.getByText('Your trial ends in 3 days')).toBeVisible();
        await shot(page, 'banner-trial-ending', false);
      });

      test('read-only dashboard', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'trial_ended' }, dashboard: DASHBOARD });
        await page.goto('/');
        await expect(page.getByText('Your trial has ended. Subscribe to keep working.')).toBeVisible();
        await page.getByRole('main').getByRole('link', { name: 'New ticket' }).or(page.getByRole('main').getByRole('button', { name: 'New ticket' })).first().hover();
        await shot(page, 'read-only-dashboard', false);
      });

      test('banner payment failed', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'past_due' } });
        await page.goto('/');
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await shot(page, 'banner-payment-failed', false);
      });

      for (const state of ['trial', 'active', 'cancelling', 'past_due', 'trial_ended', 'canceled'] as const) {
        test(`billing ${state}`, async ({ page }) => {
          await mockSprint6(page, { billing: { state, extraSeats: state === 'active' ? 2 : 0 } });
          await page.goto('/settings/billing');
          await expect(page.getByRole('heading', { level: 2, name: 'Plan' })).toBeVisible();
          await shot(page, `billing-${state.replace('_', '-')}`);
        });
      }

      test('billing manager view', async ({ page }) => {
        await mockSprint6(page, { me: meAs('MANAGER') });
        await page.goto('/settings/billing');
        await expect(page.getByText('Only the shop owner can change billing.')).toBeVisible();
        await shot(page, 'billing-manager');
      });

      test('billing checkout return', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'trial' } });
        await page.goto('/settings/billing?checkout=success&session_id=cs_test_1');
        await expect(page.getByRole('heading', { name: "You're subscribed. Thank you!" })).toBeVisible();
        await shot(page, 'billing-checkout-subscribed', false);
      });

      test('switch to annual declined', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'active', declineChargeNow: true } });
        await page.goto('/settings/billing');
        await page.getByRole('button', { name: 'Switch to annual' }).click();
        const dialog = page.getByRole('dialog', { name: 'Switch to annual billing?' });
        await dialog.getByRole('button', { name: 'Switch to annual' }).click();
        await expect(dialog.getByText(/The payment didn't go through/)).toBeVisible();
        await shot(page, 'billing-annual-declined', false);
      });

      test('billing test controls', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'trial', provider: 'fake' } });
        await page.goto('/settings/billing');
        await expect(page.getByRole('heading', { level: 2, name: 'Test controls' })).toBeVisible();
        await shot(page, 'billing-test-controls');
      });

      test('fake checkout', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'trial', provider: 'fake' } });
        await page.goto('/settings/billing/test-checkout?session=fcs_sub_test_1');
        await expect(page.getByRole('heading', { level: 1, name: 'Test payment: no money moves' })).toBeVisible();
        await shot(page, 'fake-checkout', false);
      });

      test('fake portal', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'active', provider: 'fake' } });
        await page.goto('/settings/billing/test-portal');
        await expect(page.getByRole('heading', { level: 1, name: 'Test billing portal' })).toBeVisible();
        await shot(page, 'fake-portal');
      });

      test('extra shop blocked', async ({ page }) => {
        await mockSprint6(page, { me: meWith({ shopCreation: { allowed: false, reason: 'UNPAID_SHOP', blockingShop: { id: 'shp_1', name: 'Fix It Phones' } } }) });
        await page.goto('/');
        await page.getByRole('button', { name: /Alex Morgan|Account|User menu/ }).first().click();
        await page.getByRole('menuitem', { name: 'Create a new shop' }).click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await shot(page, 'extra-shop-blocked', false);
      });

      test('dashboard owner', async ({ page }) => {
        await mockSprint6(page, { billing: { state: 'trial' }, dashboard: DASHBOARD });
        await page.goto('/');
        await expect(page.getByRole('heading', { level: 2, name: 'Business' })).toBeVisible();
        await shot(page, 'dashboard-owner');
      });

      test('dashboard front desk', async ({ page }) => {
        await mockSprint6(page, { me: meAs('FRONT_DESK'), dashboard: { waitingForPickup: DASHBOARD!.waitingForPickup } });
        await page.goto('/');
        await expect(page.getByRole('heading', { level: 2, name: 'Waiting for pickup over 3 days' })).toBeVisible();
        await shot(page, 'dashboard-front-desk');
      });

      test('report load error with request id', async ({ page }) => {
        await mockSprint6(page, {
          handlers: {
            'GET /api/reports/:key': (r) =>
              r.fulfill({ status: 500, headers: { 'x-request-id': 'req_7f3a9c2e' }, json: { statusCode: 500, code: 'INTERNAL', message: 'Something went wrong', requestId: 'req_7f3a9c2e' } }),
          },
        });
        await page.goto('/reports/refunds');
        await expect(page.getByRole('heading', { name: "We couldn't load this page" })).toBeVisible();
        await shot(page, 'report-load-error', false);
      });

      test('offline', async ({ page, context }) => {
        await mockSprint6(page, { dashboard: DASHBOARD });
        await page.goto('/');
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await context.setOffline(true);
        await expect(page.getByText("You're offline. Changes won't be saved.")).toBeVisible();
        await shot(page, 'offline', false);
        await context.setOffline(false);
      });
    });
  }
}
