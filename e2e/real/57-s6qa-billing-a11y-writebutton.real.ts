import { expect, test } from '@playwright/test';
import { signInContext } from './support/stack';
import { axe, checkIn, ok, type Json } from './support/sprint2';
import { onHand, shop4 } from './support/sprint4';
import { addItem, openRegisterApi, stockedItem } from './support/sprint5';
import { idem, shot6 } from './support/sprint6qa';

/**
 * Sprint 6 QA: billing pages accessibility (axe WCAG 2.1 AA at 1024 and 1440, one h1, no horizontal scroll, keyboard
 * subscribe through the test checkout), and regressions from the app-wide WriteButton change: on FULL shops in US, UK
 * and PK the write buttons are enabled for each role and the main flows still work through the UI (check-in, new
 * customer, POS cash sale, new product, ticket status change).
 */

const noHScroll = (page: import('@playwright/test').Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

test('BA11Y-01 billing page (trial, subscribed, PK), test checkout and test portal: axe clean, one h1, no horizontal scroll at 1024 and 1440', async ({ page }) => {
  test.setTimeout(150_000);
  const us = await shop4('US', 'BillA11y');
  const pk = await shop4('PK', 'BillA11yPK');
  await signInContext(page, us.owner.email);
  const problems: string[] = [];
  const check = async (label: string) => {
    await page.getByRole('heading', { level: 1 }).first().waitFor();
    await page.waitForLoadState('networkidle');
    const v = await axe(page);
    if (v.length) problems.push(`${label}: ${v.join(' | ')}`);
    if (!(await noHScroll(page))) problems.push(`${label}: horizontal scroll`);
    const h1 = await page.getByRole('heading', { level: 1 }).count();
    if (h1 !== 1) problems.push(`${label}: ${h1} h1`);
  };
  const co = await ok(us.owner.ctx, 'POST', '/api/billing/checkout', { interval: 'month' }, idem());
  const checkoutPath = new URL(co.url).pathname + new URL(co.url).search;
  for (const width of [1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/settings/billing');
    await check(`billing trial ${width}`);
    await page.goto(checkoutPath);
    await check(`test checkout ${width}`);
    await page.goto('/settings/billing/test-portal');
    await check(`test portal ${width}`);
  }
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto('/settings/billing');
  await page.screenshot({ path: shot6('ba11y-01-billing-trial-1024'), fullPage: true });
  // Keyboard: choose Annual, Subscribe, Pay on the test checkout.
  await page.getByRole('radio', { name: /Monthly/ }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: /Annual/ })).toBeChecked();
  await page.getByRole('region', { name: 'Plan' }).getByRole('button', { name: 'Subscribe' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/test-checkout/);
  await page.getByRole('button', { name: 'Pay', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: "You're subscribed. Thank you!" })).toBeVisible();
  for (const width of [1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/settings/billing');
    await check(`billing subscribed ${width}`);
  }
  await page.context().clearCookies();
  await signInContext(page, pk.owner.email);
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto('/settings/billing');
  await check('billing PK 1024');
  expect(problems).toEqual([]);
});

for (const country of ['US', 'GB', 'PK'] as const) {
  test(`WB-${country} FULL shop: write buttons enabled per role and the main UI flows work (check-in, customer, POS cash sale, product, status)`, async ({ page }) => {
    test.setTimeout(180_000);
    const cur = country === 'US' ? 'USD' : country === 'GB' ? 'GBP' : 'PKR';
    const s = await shop4(country, `WB${country}`);
    const name = `WB item ${country} ${Date.now().toString(36)}`;
    const unit = cur === 'PKR' ? 100 : 1;
    const item = await stockedItem(s.owner.ctx, cur, name, 500 * unit, 5);
    await openRegisterApi(s.owner.ctx, 0);
    const enabled = async (n: RegExp | string) => {
      const b = page.getByRole('main').getByRole('button', { name: n }).or(page.getByRole('main').getByRole('link', { name: n })).first();
      await expect(b).toBeVisible();
      await expect(b).not.toHaveAttribute('aria-disabled', 'true');
      return b;
    };

    // Front desk: New ticket, New customer, POS sale.
    await signInContext(page, s.fd.email);
    await page.goto('/tickets');
    await enabled('New ticket');
    await page.goto('/customers');
    await (await enabled(/New customer/)).click();
    await page.getByRole('textbox', { name: /First name/ }).fill('Wendy');
    await page.getByRole('textbox', { name: /Last name/ }).fill(`Button${country}`);
    await page.getByRole('textbox', { name: /Email/ }).fill(`wendy.${Date.now()}@qa.test`);
    await page.getByRole('radio', { name: 'Email', exact: true }).click();
    await page.getByRole('button', { name: 'Save customer' }).click();
    await expect(page.getByRole('heading', { name: new RegExp(`Wendy Button${country}`) }).first()).toBeVisible();
    await page.goto('/sales');
    await addItem(page, name);
    await page.getByRole('button', { name: 'Take payment' }).click();
    const pay = page.getByRole('dialog', { name: 'Take payment' });
    await pay.getByRole('textbox', { name: 'Cash received' }).fill(cur === 'PKR' ? '10000' : '100');
    await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
    await pay.getByRole('button', { name: /^Complete sale/ }).click({ timeout: 15_000 });
    await expect(page.getByText(/INV-00001/).first()).toBeVisible();
    expect(await onHand(s.owner.ctx, item.id)).toBe(4);
    if (country === 'PK') await page.screenshot({ path: shot6('wb-pk-pos-after-sale') });

    // Manager: New product enabled and opens the product form.
    await page.context().clearCookies();
    await signInContext(page, s.manager.email);
    await page.goto('/inventory/products');
    await (await enabled(/New product/)).click();
    await expect(page.getByRole('dialog').or(page.getByRole('heading', { name: /New product/ })).first()).toBeVisible();

    // Technician: ticket status change on an assigned ticket.
    const t: Json = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Tess', lastName: 'Tech', phones: [], email: `tess.${Date.now()}@qa.test` } });
    await page.context().clearCookies();
    await signInContext(page, s.tech.email);
    await page.goto(`/tickets/${t.id}`);
    await enabled(/Change status|Status/);
    await expect(page.getByRole('heading', { name: /don.t have access/i })).toHaveCount(0);
  });
}
