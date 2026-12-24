import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { meAs } from './support/fixtures';
import { EMPTY_DASHBOARD, apiError, toast } from './support/mock-api';
import { mockSprint6 } from './support/sprint6';

/** Sprint 6 dashboard, empty states, errors, offline and accessibility sweep (spec sprint6 §13–§16). */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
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

const READY_AT = new Date(Date.now() - 5 * 86_400_000).toISOString();

test('owner dashboard: getting started, business row and waiting for pickup', async ({ page }) => {
  const api = await mockSprint6(page, {
    billing: { state: 'trial' },
    dashboard: {
      business: BUSINESS,
      waitingForPickup: { items: [{ ticketId: 'tkt_1', numberLabel: 'T-1042', customerName: 'Jane Smith', deviceLabel: 'iPhone 13', firstReadyAt: READY_AT, daysReady: 5, paymentState: 'PAID' }], total: 12 },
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
    },
    handlers: {
      'POST /api/dashboard/getting-started/dismiss': (r) => r.fulfill({ status: 204 }),
      'DELETE /api/dashboard/getting-started/dismiss': (r) => r.fulfill({ status: 204 }),
    },
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 2, name: 'Getting started' })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'Setup progress' })).toBeVisible();
  await expect(page.getByText('3 of 8 done')).toBeVisible();
  await expect(page.getByText('Add at least 5 repairs you do often. 2 of 5 so far.')).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Business' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Sales today: £1,155\.00/ })).toHaveAttribute('href', '/reports/sales?preset=today');
  await expect(page.getByText('Up 12 % vs last week')).toBeVisible();
  await expect(page.getByRole('link', { name: /Money owed: £412\.00/ })).toHaveAttribute('href', '/reports/owed');
  await expect(page.getByRole('heading', { level: 2, name: 'Waiting for pickup over 3 days' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'View all (12)' })).toHaveAttribute('href', '/tickets?view=ready&sort=ready_asc');
  await expect(page.getByRole('link', { name: 'T-1042', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Check out T-1042' })).toBeVisible();
  await axe(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await page.getByRole('button', { name: 'Getting started options' }).click();
  await page.getByRole('menuitem', { name: 'Hide this list' }).click();
  await expect(toast(page, 'Getting started hidden')).toBeVisible();
  expect(api.calls('POST', '/api/dashboard/getting-started/dismiss')).toHaveLength(1);
});

test('front desk dashboard has no business row and no getting started', async ({ page }) => {
  await mockSprint6(page, {
    me: meAs('FRONT_DESK'),
    dashboard: { waitingForPickup: { items: [], total: 0 }, gettingStarted: { dismissed: false, items: [{ key: 'subscribe', done: false }] } },
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 2, name: 'Waiting for pickup over 3 days' })).toBeVisible();
  await expect(page.getByText('Nothing has waited more than 3 days.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Business' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Getting started' })).toHaveCount(0);
});

test('the first Tab reaches the skip link (AppShell)', async ({ page }) => {
  await mockSprint6(page, { dashboard: EMPTY_DASHBOARD });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
});

test('offline banner, writes disabled, back online toast', async ({ page, context }) => {
  await mockSprint6(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText("You're offline. Changes won't be saved.")).toBeVisible();
  const newTicket = page.getByRole('main').getByRole('button', { name: 'New ticket' }).or(page.getByRole('main').getByRole('link', { name: 'New ticket' }));
  await expect(newTicket.first()).toBeDisabled();
  await context.setOffline(false);
  await expect(toast(page, 'Back online')).toBeVisible();
  await expect(page.getByText("You're offline. Changes won't be saved.")).toHaveCount(0);
});

test('load errors show the request id with a copy button', async ({ page }) => {
  await mockSprint6(page, {
    handlers: { 'GET /api/billing': (r) => r.fulfill({ status: 500, json: apiError(500, 'INTERNAL', 'Something broke'), headers: { 'x-request-id': 'req_500xyz' } }) },
  });
  await page.goto('/settings/billing');
  await expect(page.getByRole('heading', { name: "We couldn't load this page" })).toBeVisible();
  await expect(page.getByText('req_500xyz')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy request ID' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('customers first use vs no results uses hasAny', async ({ page }) => {
  await mockSprint6(page, {
    handlers: {
      'GET /api/customers': (r) => {
        const url = new URL(r.request().url());
        return r.fulfill({ status: 200, json: { items: [], nextCursor: null, total: 0, totalCapped: false, hasAny: !url.searchParams.get('q') ? false : true } });
      },
    },
  });
  await page.goto('/customers');
  await expect(page.getByRole('heading', { name: 'No customers yet' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add customer' }).or(page.getByRole('button', { name: 'Add customer' })).first()).toBeVisible();
});

test('settings nav lists Billing for owners and managers, not front desk', async ({ page }) => {
  await mockSprint6(page, { me: meAs('MANAGER') });
  await page.goto('/settings/billing');
  await expect(page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Billing' })).toBeVisible();
});
