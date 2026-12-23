import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { SEED, apiAs, signInContext, toast } from './support/stack';
import { checkIn, ok, type Json } from './support/sprint2';
import { selectOption } from '../tests/support/select';

/**
 * Sprint 4 web smoke on the real stack (frontend reconciliation): the main inventory and purchasing flows clicked
 * through the built web app against the real API and seeded demo shop. No page.route mocks.
 */

const run = Date.now().toString(36).slice(-5);

async function product(ctx: Awaited<ReturnType<typeof apiAs>>, body: Json): Promise<Json> {
  return ok(ctx, 'POST', '/api/products', body, { 'Idempotency-Key': randomUUID() });
}

async function supplierId(ctx: Awaited<ReturnType<typeof apiAs>>): Promise<Json> {
  const list = await ok(ctx, 'GET', '/api/suppliers');
  return (list.items as Json[])[0]!;
}

async function openAs(page: Page, email: string, path: string) {
  await signInContext(page, email);
  await page.goto(path);
}

test('S4W-01 create a product, adjust its stock, then the movement shows', async ({ page }) => {
  await openAs(page, SEED.owner, '/inventory/products');
  await page.getByRole('button', { name: 'New product' }).first().click();
  const drawer = page.getByRole('dialog', { name: /New product/ });
  await drawer.getByRole('textbox', { name: 'Name' }).fill(`QA battery ${run}`);
  await expect(drawer.getByRole('textbox', { name: 'SKU', exact: true })).not.toHaveValue('');
  await drawer.getByRole('textbox', { name: 'Price' }).fill('39.00');
  await drawer.getByRole('button', { name: 'Save product' }).click();
  await expect(toast(page, new RegExp(`Product added`))).toBeVisible();

  await page.getByRole('link', { name: `QA battery ${run}` }).click();
  await expect(page.getByRole('heading', { level: 1, name: `QA battery ${run}` })).toBeVisible();
  await page.getByRole('button', { name: 'Adjust stock' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Adjust stock' });
  await dialog.getByRole('radio', { name: 'Add' }).click();
  await selectOption(dialog, 'Reason', 'Found');
  await dialog.getByRole('spinbutton', { name: 'Quantity to add' }).fill('5');
  await dialog.getByRole('spinbutton', { name: 'Quantity to add' }).press('Tab');
  await dialog.getByRole('button', { name: /Add 5/ }).click();
  await expect(toast(page, /Stock adjusted: .* \+5 \(Found\)\. On hand 5\./)).toBeVisible();
  await expect(page.getByRole('table', { name: 'Stock movements' }).getByText('Found').first()).toBeVisible();
});

test('S4W-02 a part on a ticket below zero warns and shows Not in stock', async ({ page }) => {
  const owner = await apiAs(SEED.owner);
  const p = await product(owner, { name: `QA screen ${run}`, kind: 'PART', price: { amountMinor: 12900, currency: 'USD' }, taxClass: 'GOODS', trackStock: true, openingStock: 0 });
  const t = await checkIn(owner);
  await openAs(page, SEED.owner, `/tickets/${t.id}`);
  const tab = page.getByRole('tab', { name: /Quote/ });
  if (await tab.count()) await tab.first().click();
  const box = page.getByRole('combobox', { name: 'Add a service or part' });
  await box.fill(`QA screen ${run}`);
  await page.getByRole('option', { name: new RegExp(`QA screen ${run}`) }).first().click();
  await expect(toast(page, /stock/i).first()).toBeVisible();
  await expect(page.getByRole('table', { name: 'Quote items' }).getByText('Not in stock')).toBeVisible();
  const after = await ok(owner, 'GET', `/api/products/${p.id}`);
  expect(after.stock.onHand).toBe(-1);
});

test('S4W-03 create a PO, mark it ordered and receive it; front desk receives without costs', async ({ page, browser }) => {
  const owner = await apiAs(SEED.owner);
  const sup = await supplierId(owner);
  const p = await product(owner, { name: `QA cable ${run}`, kind: 'ACCESSORY', price: { amountMinor: 999, currency: 'USD' }, taxClass: 'GOODS', trackStock: true, openingStock: 0 });
  await openAs(page, SEED.owner, `/inventory/purchase-orders/new?supplier=${sup.id}&product=${p.id}`);
  await expect(page.getByRole('heading', { level: 1, name: 'New purchase order' })).toBeVisible();
  const qty = page.getByRole('spinbutton', { name: `Quantity of QA cable ${run}` });
  await qty.fill('4');
  await qty.press('Tab');
  await page.getByRole('button', { name: 'Save and mark as ordered' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /PO-\d+/ })).toBeVisible();
  const poUrl = page.url();

  // Front desk: receive-only view (no costs), half the delivery.
  const fd = await browser.newPage();
  await openAs(fd, SEED.frontdesk, `${poUrl.replace(/\/$/, '')}/receive`);
  await expect(fd.getByRole('heading', { level: 1, name: /Receive PO-\d+/ })).toBeVisible();
  await expect(fd.getByText(/Unit cost|Total cost/)).toHaveCount(0);
  const fdQty = fd.getByRole('spinbutton', { name: `Receive now for QA cable ${run}` });
  await fdQty.fill('2');
  await fdQty.press('Tab');
  await fd.getByRole('button', { name: 'Confirm receipt' }).click();
  await expect(fd.getByRole('button', { name: 'Print labels for 2 received items' })).toBeVisible();
  await fd.close();

  await page.reload();
  await page.getByRole('link', { name: 'Receive delivery' }).click();
  await page.getByRole('button', { name: 'Receive all' }).click();
  await page.getByRole('button', { name: 'Confirm receipt' }).click();
  await expect(page.getByRole('button', { name: 'Print labels for 2 received items' })).toBeVisible();
  const after = await ok(owner, 'GET', `/api/products/${p.id}`);
  expect(after.stock.onHand).toBe(4);
});

test('S4W-04 low stock → create purchase orders', async ({ page }) => {
  const owner = await apiAs(SEED.owner);
  const sup = await supplierId(owner);
  await product(owner, { name: `QA low ${run}`, kind: 'PART', price: { amountMinor: 4900, currency: 'USD' }, taxClass: 'GOODS', trackStock: true, openingStock: 0, reorderPoint: 2, reorderQty: 5, preferredSupplierId: sup.id });
  await openAs(page, SEED.owner, '/inventory/products?stock=low');
  await page.getByRole('button', { name: 'Create purchase orders' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Create purchase orders' });
  await expect(dialog.getByText(`QA low ${run}`, { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: /^Create \d+ orders?$/ }).click();
  await expect(page.getByRole('link', { name: /^PO-\d+$/ }).first()).toBeVisible();
});

test('S4W-05 import products from CSV with Match columns', async ({ page }) => {
  await openAs(page, SEED.owner, '/inventory/products');
  await page.getByRole('button', { name: 'Import' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Import products' });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'products.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`Item Name,Retail Price,Item code,Colour\nQA import A ${run},12.50,QAA${run.toUpperCase()},Black\nQA import B ${run},7.99,QAB${run.toUpperCase()},White\n`),
  });
  await expect(dialog.getByRole('table', { name: 'Column matching' })).toBeVisible();
  await dialog.getByRole('button', { name: /^Check .*rows/ }).click();
  await dialog.getByRole('button', { name: /^Import 2/ }).click();
  await expect(dialog.getByText('Products imported')).toBeVisible();
});

test('S4W-06 print labels opens the print page with rendered labels', async ({ page, context }) => {
  const owner = await apiAs(SEED.owner);
  const p = await product(owner, { name: `QA label ${run}`, kind: 'ACCESSORY', price: { amountMinor: 999, currency: 'USD' }, taxClass: 'GOODS', trackStock: true, openingStock: 3, barcode: `4006381${String(Date.now()).slice(-6)}` });
  await openAs(page, SEED.owner, `/inventory/products/${p.id}`);
  await page.getByRole('button', { name: 'Print labels' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Print labels' });
  const popup = context.waitForEvent('page');
  await dialog.getByRole('button', { name: /^Print \d+ labels?/ }).click();
  const print = await popup;
  await print.addInitScript(() => {
    window.print = () => undefined;
  });
  await expect(print.getByRole('heading', { level: 1, name: /Labels · \d+/ })).toBeVisible();
  await expect(print.frameLocator('[data-testid="print-frame"]').locator('.plabel').first()).toBeAttached();
});

test('S4W-07 stock take: count, review and post', async ({ page }) => {
  const owner = await apiAs(SEED.owner);
  const open = await ok(owner, 'GET', '/api/stock-counts?status=OPEN');
  for (const c of open.items as Json[]) await ok(owner, 'POST', `/api/stock-counts/${c.id}/cancel`, { version: c.version });
  const p = await product(owner, { name: `QA count ${run}`, kind: 'PART', price: { amountMinor: 500, currency: 'USD' }, taxClass: 'GOODS', trackStock: true, openingStock: 1 });
  await openAs(page, SEED.owner, `/inventory/products?q=${encodeURIComponent(`QA count ${run}`)}`);
  await page.goto('/inventory/stock-take');
  await page.getByRole('button', { name: 'New count' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New stock take' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill(`QA count ${run}`);
  await dialog.getByRole('button', { name: 'Start counting' }).click();
  await expect(page.getByRole('heading', { level: 1, name: `QA count ${run}` })).toBeVisible();
  const counted = page.getByRole('spinbutton', { name: `Counted for QA count ${run}` });
  await counted.fill('3');
  await counted.press('Tab');
  await expect(page.getByRole('img', { name: /^Saved / }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Review and post' }).click();
  await page.getByRole('button', { name: 'Post count' }).click();
  await page.getByRole('alertdialog', { name: 'Post this count?' }).getByRole('button', { name: 'Post count' }).click();
  await expect.poll(async () => (await ok(owner, 'GET', `/api/products/${p.id}`)).stock.onHand).toBe(3);
});

test('S4W-08 settings inventory, profile switch and dashboard tile', async ({ page }) => {
  await openAs(page, SEED.owner, '/settings/inventory');
  await expect(page.getByRole('heading', { level: 1, name: 'Inventory' })).toBeVisible();
  await page.goto('/profile');
  await expect(page.getByRole('switch', { name: /Daily low-stock email · Demo Phone Repair/ })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('link', { name: /^Low stock: \d+/ })).toBeVisible();
});
