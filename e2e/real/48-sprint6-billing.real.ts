import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { newOwnerShop, shot, signInContext } from './support/stack';
import { csvEnds, setTrialDaysLeft, subscribeApi, testActionApi } from './support/sprint6';

/*
 * Sprint 6 billing on the real stack with BILLING_PROVIDER=fake (development default): trial banner → Subscribe →
 * the in-app test checkout → subscribed; a failed payment → the past-due banner; the trial ending → read-only with
 * writes disabled and exports still working; an SMS bundle through the test checkout.
 */

async function payOnTestCheckout(page: Page) {
  await expect(page).toHaveURL(/\/settings\/billing\/test-checkout\?session=/);
  await expect(page.getByRole('heading', { level: 1, name: 'Test payment: no money moves' })).toBeVisible();
  await page.getByRole('button', { name: 'Pay', exact: true }).click();
}

test('BIL-01 trial banner, subscribe through the test checkout, then subscribed', async ({ page }) => {
  const o = await newOwnerShop('US', 'Subscriber');
  setTrialDaysLeft(o.shop.id, 3);
  await signInContext(page, o.email);
  await page.goto('/');
  await expect(page.getByText(/Your trial ends in 3 days/)).toBeVisible();
  await page.goto('/settings/billing');
  await expect(page.getByRole('progressbar', { name: 'Trial' })).toBeVisible();
  await page.getByRole('region', { name: 'Plan' }).getByRole('button', { name: 'Subscribe' }).click();
  await expect(page.getByText('Standard · Monthly')).toBeVisible();
  // G8: Payment fails is an immediate decline and changes nothing.
  await page.getByRole('button', { name: 'Payment fails' }).click();
  await expect(page.getByText('Test card declined. Nothing changed.')).toBeVisible();
  await page.screenshot({ path: shot('bil-01-test-checkout') });
  await payOnTestCheckout(page);
  await expect(page.getByRole('heading', { name: "You're subscribed. Thank you!" })).toBeVisible();
  await expect(page).toHaveURL(/\/settings\/billing$/);
  const status = await (await o.ctx.get('/api/billing/status')).json();
  expect(status.mode).toBe('FULL');
  expect(['ACTIVE', 'TRIALING']).toContain(status.effectiveStatus);
  const details = await (await o.ctx.get('/api/billing')).json();
  expect(details.hasSubscription).toBe(true);
});

test('BIL-02 a failed renewal shows the past-due banner', async ({ page }) => {
  const o = await newOwnerShop('GB', 'PastDue');
  await subscribeApi(o.ctx);
  await signInContext(page, o.email);
  await page.goto('/settings/billing/test-portal');
  await expect(page.getByRole('heading', { level: 1, name: 'Test billing portal' })).toBeVisible();
  await page.getByRole('button', { name: 'Make the next payment fail' }).click();
  await expect(page.getByText('Test: subscription is now past due').first()).toBeVisible();
  await page.goto('/');
  await expect(page.getByText(/Payment failed\. Update your card by/)).toBeVisible();
  await page.screenshot({ path: shot('bil-02-past-due') });
  const status = await (await o.ctx.get('/api/billing/status')).json();
  expect(status.effectiveStatus).toBe('PAST_DUE');
  expect(status.mode).toBe('FULL');
});

test('BIL-03 the trial ends: read-only, writes disabled and refused, exports still work', async ({ page }) => {
  const o = await newOwnerShop('US', 'TrialEnd');
  await testActionApi(o.ctx, 'end_trial_now');
  await signInContext(page, o.email);
  await page.goto('/');
  await expect(page.getByText('Your trial has ended. Subscribe to keep working.')).toBeVisible();
  const newTicket = page.getByRole('main').getByRole('button', { name: 'New ticket' }).or(page.getByRole('main').getByRole('link', { name: 'New ticket' })).first();
  await expect(newTicket).toHaveAttribute('aria-disabled', 'true');
  await page.screenshot({ path: shot('bil-03-read-only') });

  // The API refuses writes with 402 SHOP_READ_ONLY …
  const write = await o.ctx.post('/api/customers', { headers: { 'content-type': 'application/json', origin: new URL(page.url()).origin }, data: { kind: 'PERSON', firstName: 'Ro', lastName: 'Test', phones: [] } });
  expect(write.status()).toBe(402);
  expect((await write.json()).code).toBe('SHOP_READ_ONLY');

  // … but reports and exports are reads.
  await page.goto('/reports/payments');
  await expect(page.getByRole('heading', { level: 1, name: 'Payments by method' })).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  const ends = csvEnds(readFileSync((await download.path())!));
  expect(ends.bom).toBe(true);
  expect(ends.last.split(',')[0]!.replace(/"/g, '')).toBe('Total');

  // Subscribing unlocks it.
  await page.goto('/settings/billing');
  await page.getByRole('region', { name: 'Plan' }).getByRole('button', { name: 'Subscribe' }).click();
  await payOnTestCheckout(page);
  await expect(page.getByRole('heading', { name: "You're subscribed. Thank you!" })).toBeVisible();
  await expect(page.getByText(/Everything is unlocked/).first()).toBeVisible();
});

test('BIL-04 buy an SMS bundle through the test checkout', async ({ page }) => {
  const o = await newOwnerShop('US', 'Bundle');
  await subscribeApi(o.ctx);
  const before = (await (await o.ctx.get('/api/billing/status')).json()).sms.credits as number;
  await signInContext(page, o.email);
  await page.goto('/settings/billing');
  await page.getByRole('button', { name: /^Buy 1,000 SMS/ }).click();
  await expect(page.getByText('1,000 SMS segments')).toBeVisible();
  await payOnTestCheckout(page);
  await expect(page.getByText('1,000 SMS credits added')).toBeVisible({ timeout: 15_000 });
  const after = (await (await o.ctx.get('/api/billing/status')).json()).sms.credits as number;
  expect(after).toBe(before + 1000);
});
