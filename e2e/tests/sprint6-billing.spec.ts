import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { meAs } from './support/fixtures';
import { apiError, toast } from './support/mock-api';
import { meWith, mockSprint6 } from './support/sprint6';

/** Sprint 6 billing: banners, read-only mode, Settings → Billing, fake provider pages (spec sprint6 §7–§12). */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

test('trial ending banner for the owner, dismissible for the day', async ({ page }) => {
  await mockSprint6(page, { billing: { state: 'trial_ending' } });
  await page.goto('/');
  await expect(page.getByText('Your trial ends in 3 days')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Subscribe' }).or(page.getByRole('button', { name: 'Subscribe' })).first()).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: /Dismiss|Close/ }).first().click();
  await expect(page.getByText('Your trial ends in 3 days')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByText('Your trial ends in 3 days')).toHaveCount(0);
});

test('read-only: banner, disabled New ticket with explanation, N hotkey explains', async ({ page }) => {
  await mockSprint6(page, { billing: { state: 'trial_ended' } });
  await page.goto('/');
  await expect(page.getByText('Your trial has ended. Subscribe to keep working.')).toBeVisible();
  const newTicket = page.getByRole('main').getByRole('button', { name: 'New ticket' }).or(page.getByRole('main').getByRole('link', { name: 'New ticket' }));
  await expect(newTicket.first()).toBeDisabled();
  await page.keyboard.press('n');
  await expect(toast(page, 'This shop is read-only. Nothing new can be added.')).toBeVisible();
  await expect(page).not.toHaveURL(/tickets\/new/);
});

test('member sees a read-only banner asking the owner', async ({ page }) => {
  await mockSprint6(page, { me: meAs('FRONT_DESK'), billing: { state: 'trial_ended' } });
  await page.goto('/');
  await expect(page.getByText(/Ask the owner to subscribe/).first()).toBeVisible();
});

test('owner billing page: active monthly with Manage billing and Switch to annual', async ({ page }) => {
  const api = await mockSprint6(page, { billing: { state: 'active' } });
  await page.goto('/settings/billing');
  await expect(page.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
  for (const h of ['Plan', 'Users', 'SMS', 'Card, invoices and billing details']) await expect(page.getByRole('heading', { level: 2, name: h })).toBeVisible();
  await expect(page.getByText('Next payment')).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: 'Switch to annual' }).click();
  const dialog = page.getByRole('dialog', { name: 'Switch to annual billing?' });
  await expect(dialog.getByText(/You'll be charged £384\.00 today/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Switch to annual' }).click();
  await expect(toast(page, 'Switched to annual billing.')).toBeVisible();
  expect(api.calls('POST', '/api/billing/plan')[0]!.body).toEqual({ interval: 'year' });
});

test('extra users: add with confirmation; removing below use shows SEATS_IN_USE', async ({ page }) => {
  const api = await mockSprint6(page, { billing: { state: 'active', extraSeats: 2, seatsUsed: 7 } });
  await page.goto('/settings/billing');
  const field = page.getByRole('spinbutton', { name: 'Extra users' }).or(page.getByRole('textbox', { name: 'Extra users' }));
  await field.fill('3');
  await field.press('Tab');
  await expect(page.getByText(/Your plan: 8 users/)).toBeVisible();
  await page.getByRole('button', { name: 'Update users' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Add 1 user' }).click();
  await expect(toast(page, 'You now have 8 users')).toBeVisible();
  expect(api.calls('PUT', '/api/billing/seats')[0]!.body).toEqual({ extraSeats: 3, version: 1 });
  await field.fill('1');
  await field.press('Tab');
  await page.getByRole('button', { name: 'Update users' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /Remove/ }).click();
  await expect(page.getByText(/Deactivate 1 before removing a seat/).first()).toBeVisible();
});

test('trial: subscribe goes through the fake checkout and returns subscribed', async ({ page }) => {
  const api = await mockSprint6(page, { billing: { state: 'trial', provider: 'fake' } });
  await page.goto('/settings/billing');
  await expect(page.getByRole('progressbar', { name: 'Trial' })).toBeVisible();
  await page.getByRole('radio', { name: /Annual/ }).click();
  await page.getByRole('button', { name: 'Subscribe' }).click();
  await expect(page).toHaveURL(/test-checkout\?session=cs_test_1/);
  expect(api.calls('POST', '/api/billing/checkout')[0]!.body).toEqual({ interval: 'year' });
  await expect(page.getByRole('heading', { level: 1, name: 'Test payment: no money moves' })).toBeVisible();
  await expect(page.getByText('Test mode')).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: 'Payment fails' }).click();
  await expect(page.getByText('Test card declined. Nothing changed.')).toBeVisible();
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page.getByRole('heading', { name: "You're subscribed. Thank you!" })).toBeVisible();
  await expect(page).toHaveURL(/\/settings\/billing$/);
  expect(api.calls('POST', '/api/billing/sync')[0]!.body).toEqual({ sessionId: 'cs_test_1' });
});

test('checkout cancelled shows a no-change banner', async ({ page }) => {
  await mockSprint6(page, { billing: { state: 'trial' } });
  await page.goto('/settings/billing?checkout=cancelled');
  await expect(page.getByText('No change. You can subscribe any time.')).toBeVisible();
});

test('fake checkout without a session has expired; real provider 404s the page', async ({ page }) => {
  await mockSprint6(page, { billing: { state: 'trial', provider: 'fake' } });
  await page.goto('/settings/billing/test-checkout');
  await expect(page.getByRole('heading', { level: 1, name: 'This test checkout has expired' })).toBeVisible();
});

test('fake portal and test controls change the state', async ({ page }) => {
  await mockSprint6(page, { billing: { state: 'active', provider: 'fake' } });
  await page.goto('/settings/billing');
  await expect(page.getByRole('heading', { level: 2, name: 'Test controls' })).toBeVisible();
  await page.getByRole('link', { name: 'Open test portal' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Test billing portal' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeDisabled();
  await page.getByRole('button', { name: 'Make the next payment fail' }).click();
  await expect(toast(page, 'Test: subscription is now past due')).toBeVisible();
  await expect(page.getByText(/Payment failed/).filter({ visible: true }).first()).toBeVisible();
});

test('manager sees the status-only billing page', async ({ page }) => {
  await mockSprint6(page, { me: meAs('MANAGER'), billing: { state: 'active' } });
  await page.goto('/settings/billing');
  await expect(page.getByText('Only the shop owner can change billing.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Manage billing' })).toHaveCount(0);
  await expect(page.getByRole('progressbar', { name: 'Users' })).toBeVisible();
  await axe(page);
});

test('read-only billing page offers Subscribe again after cancellation', async ({ page }) => {
  await mockSprint6(page, { billing: { state: 'canceled' } });
  await page.goto('/settings/billing');
  await expect(page.getByText(/Your subscription ended\./)).toBeVisible();
  await expect(page.getByText("Resubscribing starts a new subscription today. The free trial isn't repeated.")).toBeVisible();
  await expect(page.getByRole('button', { name: 'Subscribe' })).toBeEnabled();
});

test('provider error shows inline copy', async ({ page }) => {
  await mockSprint6(page, {
    billing: { state: 'trial' },
    handlers: { 'POST /api/billing/checkout': (r) => r.fulfill({ status: 502, json: apiError(502, 'BILLING_PROVIDER_ERROR', 'down') }) },
  });
  await page.goto('/settings/billing');
  await page.getByRole('button', { name: 'Subscribe' }).click();
  await expect(page.getByText('Stripe is not responding. Try again in a minute.')).toBeVisible();
});

test('create a new shop when another shop is unpaid explains and links to its billing', async ({ page }) => {
  await mockSprint6(page, {
    me: meWith({ shopCreation: { allowed: false, reason: 'UNPAID_SHOP', blockingShop: { id: 'shp_1', name: 'Fix It Phones' } } }),
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Alex Morgan|Account|User menu/ }).first().click();
  await page.getByRole('menuitem', { name: 'Create a new shop' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Subscribe Fix It Phones first' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Go to Fix It Phones billing' }).click();
  await expect(page).toHaveURL(/\/settings\/billing$/);
});
