import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { AddTicketItemInput, CreatePurchaseOrderInput, FromLowStockInput, ReceivePurchaseOrderInput, TicketItemsResponse } from '@repairos/contracts';
import { meAs } from './support/fixtures';
import { ME_WITH_SHOP, apiError, toast } from './support/mock-api';
import { selectOption } from './support/select';
import { makeItem, quoteFor, quoteSummary, totalsOf } from './support/sprint3';
import { ST, ticket } from './support/sprint2';
import { MOBILE_PARTS, draftPo, mockSprint4, newSprint4World, orderedPo, setOnHand } from './support/sprint4';

/** Sprint 4 inventory and purchasing happy paths against the mocked API (spec sprint4). */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

/** D8: no cost or stock value text anywhere for front desk. */
async function expectNoCost(page: Page) {
  await expect(page.getByText(/Unit cost|Average cost|Stock value|Total cost/)).toHaveCount(0);
}

test('create a product from the product list', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/products');
  await expect(page.getByRole('heading', { level: 1, name: 'Inventory' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'iPhone 13 screen (OLED)' })).toBeVisible();
  await axe(page);

  await page.getByRole('button', { name: 'New product' }).first().click();
  const drawer = page.getByRole('dialog', { name: /New product/ });
  await drawer.getByRole('textbox', { name: 'Name' }).fill('Galaxy S22 battery');
  await expect(drawer.getByRole('textbox', { name: 'SKU', exact: true })).toHaveValue('P-00004');
  await drawer.getByRole('textbox', { name: 'Price' }).fill('39.00');
  await drawer.getByRole('button', { name: 'Save product' }).click();
  await expect(toast(page, 'Product added · P-00004')).toBeVisible();
  const created = api.s4.writes.find((w) => w.method === 'POST' && w.path === '/api/products');
  expect(created?.body).toMatchObject({ name: 'Galaxy S22 battery', price: { amountMinor: 3900, currency: 'GBP' } });
  expect(created?.idempotencyKey).toBeTruthy();
});

test('adjust stock on the product page (scan opens it), then the movement shows', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/products/prd_usbc');
  await expect(page.getByRole('heading', { level: 1, name: 'USB-C cable 1 m' })).toBeVisible();
  await page.getByRole('button', { name: 'Adjust stock' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Adjust stock' });
  await dialog.getByRole('radio', { name: 'Remove' }).click();
  await selectOption(dialog, 'Reason', 'Damaged');
  await dialog.getByRole('spinbutton', { name: 'Quantity to remove' }).fill('2');
  await dialog.getByRole('spinbutton', { name: 'Quantity to remove' }).press('Tab');
  await expect(dialog.getByText('On hand after: 23')).toBeVisible();
  await axe(page);
  await dialog.getByRole('button', { name: /Remove 2/ }).click();
  await expect(toast(page, /Stock adjusted: USB-C cable 1 m −2 \(Damaged\)\. On hand 23\./)).toBeVisible();
  expect(api.s4.writes.find((w) => w.path === '/api/products/prd_usbc/adjust')?.body).toEqual({ mode: 'REMOVE', quantity: 2, reason: 'DAMAGED', note: null });
});

test('a part added to a ticket below zero warns with a toast and a Not in stock badge', async ({ page }) => {
  const world = newSprint4World();
  setOnHand(world, 'prd_lcd13', 0);
  const api = await mockSprint4(page, {
    me: ME_WITH_SHOP,
    world,
    handlers: {
      'POST /api/tickets/:id/items': async (route, req) => {
        const t = api.tickets.find((x) => x.id === 'tkt_1042')!;
        const q = quoteFor(api.s3, t);
        const body = AddTicketItemInput.parse(req.postDataJSON());
        expect(body.item).toEqual({ kind: 'PART', productId: 'prd_lcd13' });
        q.items.push(
          makeItem({
            description: 'iPhone 13 screen (OLED)',
            unitPriceMinor: 12900,
            kind: 'PART',
            productId: 'prd_lcd13',
            taxClass: 'GOODS',
            warrantyDays: null,
            stockState: 'CONSUMED',
            stock: { state: 'CONSUMED', stockedQuantity: 1, productOnHand: -1 },
          }),
        );
        q.itemsVersion += 1;
        setOnHand(world, 'prd_lcd13', -1);
        await route.fulfill({
          status: 201,
          json: TicketItemsResponse.parse({
            ticketId: t.id,
            itemsVersion: q.itemsVersion,
            currency: 'GBP',
            pricesIncludeTax: true,
            items: q.items,
            totals: totalsOf(q.items),
            quote: quoteSummary(api.s3, t),
            canEdit: true,
            canDiscount: true,
            warnings: [{ code: 'STOCK_NEGATIVE', productId: 'prd_lcd13', name: 'iPhone 13 screen (OLED)', onHandAfter: -1 }],
          }),
        });
      },
    },
  });
  await page.goto('/tickets/tkt_1042');
  await expect(page.getByRole('heading', { level: 2, name: 'Quote' })).toBeVisible();
  const box = page.getByRole('combobox', { name: 'Add a service or part' });
  await box.fill('iPhone 13 screen');
  const option = page.getByRole('option', { name: /iPhone 13 screen \(OLED\)/ });
  await expect(option).toContainText('Out of stock');
  await option.click();
  await expect(toast(page, 'iPhone 13 screen (OLED): stock is now −1. Order more?')).toBeVisible();
  await expect(page.getByRole('table', { name: 'Quote items' }).getByText('Not in stock')).toBeVisible();
});

test('create a purchase order, mark it ordered and receive it', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto(`/inventory/purchase-orders/new?supplier=${MOBILE_PARTS.id}&product=prd_bat12`);
  await expect(page.getByRole('heading', { level: 1, name: 'New purchase order' })).toBeVisible();
  const lines = page.getByRole('table', { name: 'Order lines' });
  await expect(lines.getByText('iPhone 12 battery', { exact: true })).toBeVisible();
  await lines.getByRole('spinbutton', { name: 'Quantity of iPhone 12 battery' }).fill('4');
  await lines.getByRole('spinbutton', { name: 'Quantity of iPhone 12 battery' }).press('Tab');
  await axe(page);
  await page.getByRole('button', { name: 'Save and mark as ordered' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /PO-0007/ })).toBeVisible();
  const create = api.s4.writes.find((w) => w.method === 'POST' && w.path === '/api/purchase-orders');
  expect(CreatePurchaseOrderInput.safeParse(create?.body).success).toBe(true);
  expect(api.s4.writes.some((w) => w.path === '/api/purchase-orders/po_7/order')).toBe(true);

  await page.getByRole('link', { name: 'Receive delivery' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /Receive PO-0007/ })).toBeVisible();
  await page.getByRole('button', { name: 'Receive all' }).click();
  await axe(page);
  await page.getByRole('button', { name: 'Confirm receipt' }).click();
  await expect(page.getByRole('button', { name: 'Print labels for 4 received items' })).toBeVisible();
  const receipt = api.s4.writes.find((w) => w.path === '/api/purchase-orders/po_7/receipts');
  expect(ReceivePurchaseOrderInput.safeParse(receipt?.body).success).toBe(true);
  expect(receipt?.idempotencyKey).toBeTruthy();
  expect(api.s4.products.find((p) => p.id === 'prd_bat12')?.stock.onHand).toBe(4);
});

test('front desk receives a delivery without seeing costs (receive-only view)', async ({ page }) => {
  const world = newSprint4World();
  const po = orderedPo(world, [{ productId: 'prd_bat12', qtyOrdered: 3 }]);
  const api = await mockSprint4(page, { me: meAs('FRONT_DESK'), world });
  await page.goto('/inventory/purchase-orders');
  await expect(page.getByRole('link', { name: po.numberLabel })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New purchase order' })).toHaveCount(0);
  await expectNoCost(page);
  await page.goto(`/inventory/purchase-orders/${po.id}/receive`);
  await expect(page.getByRole('heading', { level: 1, name: `Receive ${po.numberLabel}` })).toBeVisible();
  await expectNoCost(page);
  await page.getByRole('spinbutton', { name: 'Receive now for iPhone 12 battery' }).fill('2');
  await axe(page);
  await page.getByRole('button', { name: 'Confirm receipt' }).click();
  await expect(page.getByRole('button', { name: 'Print labels for 2 received items' })).toBeVisible();
  const body = api.s4.writes.find((w) => w.path === `/api/purchase-orders/${po.id}/receipts`)?.body as { lines: object[] };
  expect(body.lines[0]).toEqual({ lineId: po.lines[0]!.id, quantity: 2 });
});

test('low stock → create purchase orders grouped by supplier', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/products?stock=low');
  await expect(page.getByRole('link', { name: 'iPhone 12 battery' })).toBeVisible();
  await page.getByRole('button', { name: 'Create purchase orders' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Create purchase orders' });
  await expect(dialog.getByText('Mobile Parts Co')).toBeVisible();
  await axe(page);
  await dialog.getByRole('button', { name: 'Create 1 order' }).click();
  await expect(dialog.getByRole('link', { name: 'PO-0007' })).toBeVisible();
  const body = FromLowStockInput.parse(api.s4.writes.find((w) => w.path === '/api/purchase-orders/from-low-stock')?.body);
  expect(body.groups[0]).toMatchObject({ supplierId: MOBILE_PARTS.id });
  expect(body.groups[0]!.lines.map((l) => l.productId).sort()).toEqual(['prd_bat12', 'prd_lcd13']);
});

test('import products from CSV with the Match columns step', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/products');
  await page.getByRole('button', { name: 'Import' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Import products' });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'repairdesk-export.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Item Name,Retail Price,Item code,Colour\niPhone 14 screen,149.00,P-00010,Black\nLightning cable,7.99,A-00010,White\n'),
  });
  await expect(dialog.getByText('We matched 3 of 4 columns. Check them, then continue.')).toBeVisible();
  await expect(dialog.getByRole('table', { name: 'Column matching' }).getByText('Auto-matched').first()).toBeVisible();
  await axe(page);
  await dialog.getByRole('button', { name: 'Check rows' }).click();
  await expect(dialog.getByText('Create 2')).toBeVisible();
  await dialog.getByRole('button', { name: 'Import 2 valid rows' }).click();
  await expect(dialog.getByText('Products imported')).toBeVisible();
  await expect(dialog.getByText('2 created · 0 updated · 1 skipped · 1 with errors')).toBeVisible();
  expect(api.s4.writes.filter((w) => w.path === '/api/products/import/preview')).toHaveLength(2);
});

test('print labels: the dialog saves a job and the print page renders barcodes', async ({ page, context }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/products/prd_usbc');
  await page.getByRole('button', { name: 'Print labels' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Print labels' });
  await dialog.getByRole('spinbutton', { name: 'Copies of USB-C cable 1 m' }).fill('3');
  await dialog.getByRole('spinbutton', { name: 'Copies of USB-C cable 1 m' }).press('Tab');
  await axe(page);
  const popup = context.waitForEvent('page');
  await dialog.getByRole('button', { name: 'Print 3 labels' }).click();
  const print = await popup;
  await mockSprint4(print, { me: ME_WITH_SHOP, world: api.s4 });
  await print.addInitScript(() => {
    window.print = () => undefined;
  });
  await print.reload();
  await expect(print.getByRole('heading', { level: 1, name: 'Labels · 3' })).toBeVisible();
  const frame = print.frameLocator('[data-testid="print-frame"]');
  await expect(frame.locator('.plabel[data-fits="yes"]')).toHaveCount(3);
  await expect(frame.locator('.psku').first()).toHaveText('A-00001');
  const req = api.s4.writes.find((w) => w.path === '/api/products/labels/print-data');
  expect(req?.body).toMatchObject({ items: [{ productId: 'prd_usbc', quantity: 3 }] });
});

test('inventory at 1024 px and the missing product state', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await mockSprint4(page, {
    me: ME_WITH_SHOP,
    handlers: { 'GET /api/products/prd_none': (route) => route.fulfill({ status: 404, json: apiError(404, 'PRODUCT_NOT_FOUND', 'Product not found') }) },
  });
  await page.goto('/inventory/products');
  await expect(page.getByRole('link', { name: 'USB-C cable 1 m' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.goto('/inventory/products/prd_none');
  await expect(page.getByRole('heading', { name: "This product doesn't exist" })).toBeVisible();
});

test('stock take: count a category, review the difference and post it', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/stock-take');
  await page.getByRole('button', { name: 'New count' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New stock take' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Screens shelf');
  await dialog.getByRole('radio', { name: 'One category' }).click();
  await selectOption(dialog, 'Category', 'Screens (1)');
  await axe(page);
  await dialog.getByRole('button', { name: 'Start counting' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Screens shelf' })).toBeVisible();
  expect(api.s4.writes.find((w) => w.method === 'POST' && w.path === '/api/stock-counts')?.body).toEqual({ name: 'Screens shelf', scope: 'CATEGORY', categoryId: 'cat_screens' });

  const counted = page.getByRole('spinbutton', { name: 'Counted for iPhone 13 screen (OLED)' });
  await counted.fill('3');
  await counted.press('Tab');
  await expect.poll(() => api.s4.writes.find((w) => w.method === 'PUT')?.body).toEqual({ countedQty: 3 });
  await expect(page.getByRole('img', { name: /^Saved .* by Alex$/ })).toBeVisible();

  await page.getByRole('button', { name: 'Review and post' }).click();
  const review = page.getByRole('table', { name: 'Count review' });
  await expect(review.getByText('iPhone 13 screen (OLED)')).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: 'Post count' }).click();
  await page.getByRole('alertdialog', { name: 'Post this count?' }).getByRole('button', { name: 'Post count' }).click();
  await expect.poll(() => api.s4.writes.find((w) => w.path.endsWith('/post'))?.body).toEqual({ version: 1, setUncountedToZero: false });
  expect(api.s4.products.find((p) => p.id === 'prd_lcd13')?.stock.onHand).toBe(3);
});

test('suppliers: add one, then edit its lead time', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/suppliers');
  await expect(page.getByRole('link', { name: 'Mobile Parts Co' })).toBeVisible();
  await page.getByRole('button', { name: 'New supplier' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New supplier' });
  await dialog.getByRole('textbox', { name: /^Name/ }).fill('Parts Hub');
  await dialog.getByRole('textbox', { name: /^Email/ }).fill('sales@partshub.test');
  await axe(page);
  await dialog.getByRole('button', { name: 'Save supplier' }).click();
  await expect(toast(page, 'Supplier added')).toBeVisible();
  expect(api.s4.writes.find((w) => w.method === 'POST' && w.path === '/api/suppliers')?.body).toMatchObject({ name: 'Parts Hub', email: 'sales@partshub.test' });

  await page.getByRole('link', { name: 'Parts Hub' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Parts Hub' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit Parts Hub' });
  await edit.getByRole('spinbutton', { name: /^Lead time \(days\)/ }).fill('3');
  await edit.getByRole('spinbutton', { name: /^Lead time \(days\)/ }).press('Tab');
  await edit.getByRole('button', { name: 'Save supplier' }).click();
  await expect(toast(page, 'Supplier saved')).toBeVisible();
  expect(api.s4.writes.find((w) => w.method === 'PATCH')?.body).toMatchObject({ version: 1, leadTimeDays: 3 });
});

test('dashboard Low stock tile: Create orders opens the grouped dialog', async ({ page }) => {
  await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/');
  await page.getByRole('button', { name: 'Create orders' }).click();
  await expect(page.getByRole('dialog', { name: 'Create purchase orders' }).getByText('Mobile Parts Co')).toBeVisible();
});

test('scan anywhere: an unknown code offers Create product with the code filled in', async ({ page }) => {
  await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/customers');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  // A scanner burst (keydowns well under the typing threshold), as sprint3-photos-print.spec.ts.
  await page.evaluate((value) => {
    (document.activeElement as HTMLElement | null)?.blur();
    for (const key of [...value, 'Enter']) document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }, '4006381333931');
  await expect(toast(page, 'Nothing found for 4006381333931')).toBeVisible();
  await page.getByRole('region', { name: 'Notifications' }).getByRole('button', { name: 'Create product' }).click();
  await expect(page.getByRole('dialog', { name: /New product/ }).getByRole('textbox', { name: 'Barcode' })).toHaveValue('4006381333931');
});

// ---------- Sprint 4 QA fixes (docs/qa/sprint4.md) ----------

test('BUG-03 the digest link ?stock=low&createPos=1 opens Create purchase orders once (D14)', async ({ page }) => {
  await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/products?stock=low&createPos=1');
  const dialog = page.getByRole('dialog', { name: 'Create purchase orders' });
  await expect(dialog.getByText('Mobile Parts Co')).toBeVisible();
  // The one-shot param is dropped; the Low filter stays.
  await expect(page).toHaveURL(/\/inventory\/products\?stock=low$/);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('link', { name: 'iPhone 12 battery' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Create purchase orders' })).toHaveCount(0);
});

test('BUG-03 without purchasing.manage the digest link just shows the Low list', async ({ page }) => {
  await mockSprint4(page, { me: meAs('TECHNICIAN') });
  await page.goto('/inventory/products?stock=low&createPos=1');
  await expect(page.getByRole('link', { name: 'iPhone 12 battery' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Create purchase orders' })).toHaveCount(0);
  await expect(page).toHaveURL(/\/inventory\/products\?stock=low$/);
});

test('BUG-05 Review refetches the count: "Stock changed by −1 since this was counted" without a reload (AD3.4)', async ({ page }) => {
  const world = newSprint4World();
  await mockSprint4(page, { me: ME_WITH_SHOP, world });
  await page.goto('/inventory/stock-take');
  await page.getByRole('button', { name: 'New count' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New stock take' });
  await dialog.getByRole('radio', { name: 'One category' }).click();
  await selectOption(dialog, 'Category', 'Screens (1)');
  await dialog.getByRole('button', { name: 'Start counting' }).click();
  const counted = page.getByRole('spinbutton', { name: 'Counted for iPhone 13 screen (OLED)' });
  await counted.fill('3');
  await counted.press('Tab');
  await expect(page.getByRole('img', { name: /^Saved / })).toBeVisible();
  // Someone sells one on a ticket while the count is open.
  setOnHand(world, 'prd_lcd13', 0);
  await page.getByRole('button', { name: 'Review and post' }).click();
  await expect(page.getByRole('table', { name: 'Count review' }).getByText('Stock changed by −1 since this was counted')).toBeVisible();
});

function partLine(over: Partial<Parameters<typeof makeItem>[0]> = {}) {
  return makeItem({
    description: 'iPhone 13 screen (OLED)',
    unitPriceMinor: 12900,
    kind: 'PART',
    productId: 'prd_lcd13',
    taxClass: 'GOODS',
    warrantyDays: null,
    stockState: 'CONSUMED',
    stock: { state: 'CONSUMED', stockedQuantity: 1, productOnHand: 0 },
    ...over,
  });
}

test('BUG-02 quote part lines show From stock, the line cost for cost roles and Open product (§9.2, TP4.1)', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  const q = quoteFor(api.s3, api.tickets.find((x) => x.id === 'tkt_1042')!);
  q.items.push(partLine({ unitCostMinor: 5800 }), partLine({ description: 'iPhone 12 battery', productId: 'prd_bat12', unitPriceMinor: 4900, unitCostMinor: null }));
  await page.goto('/tickets/tkt_1042');
  const table = page.getByRole('table', { name: 'Quote items' });
  await expect(table.getByText('From stock')).toHaveCount(2);
  await expect(table.getByText('Cost £58.00')).toBeVisible();
  await expect(table.getByText('Cost unknown')).toBeVisible();
  await axe(page);
  await table.getByRole('button', { name: 'Actions for iPhone 13 screen (OLED)' }).click();
  await page.getByRole('menuitem', { name: 'Open product' }).click();
  await expect(page).toHaveURL(/\/inventory\/products\/prd_lcd13$/);
  await expect(page.getByRole('heading', { level: 1, name: 'iPhone 13 screen (OLED)' })).toBeVisible();
});

test('BUG-02 front desk: Returned to stock shows, no cost (the API leaves unitCostMinor out)', async ({ page }) => {
  const api = await mockSprint4(page, { me: meAs('FRONT_DESK') });
  const q = quoteFor(api.s3, api.tickets.find((x) => x.id === 'tkt_1042')!);
  q.items.push(partLine({ stockState: 'RETURNED', stock: { state: 'RETURNED', stockedQuantity: 0, productOnHand: 1 } }));
  await page.goto('/tickets/tkt_1042');
  const table = page.getByRole('table', { name: 'Quote items' });
  await expect(table.getByText('Returned to stock')).toBeVisible();
  await expect(table.getByText(/^Cost /)).toHaveCount(0);
  await expectNoCost(page);
});

test('BUG-01 Reopen lists the parts that go back out of stock (TP3.3, §9.6)', async ({ page }) => {
  const api = await mockSprint4(page, { me: ME_WITH_SHOP });
  const t = ticket({ id: 'tkt_1050', number: 1050, statusId: ST.cancelled });
  api.tickets.push(t);
  const returned = { stockState: 'RETURNED' as const, stock: { state: 'RETURNED' as const, stockedQuantity: 0, productOnHand: 1 } };
  quoteFor(api.s3, t).items.push(
    partLine(returned),
    partLine({ ...returned, description: 'iPhone 12 battery', productId: 'prd_bat12', unitPriceMinor: 4900, quantity: 2 }),
    makeItem({ description: 'Screen replacement labour', unitPriceMinor: 3000 }),
  );
  await page.goto('/tickets/tkt_1050');
  await page.getByRole('button', { name: 'More actions for T-1050' }).click();
  await page.getByRole('menuitem', { name: 'Reopen…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reopen T-1050' });
  await expect(dialog.getByText('2 parts go back out of stock: iPhone 13 screen (OLED) × 1, iPhone 12 battery × 2.')).toBeVisible();
  await axe(page);
});

test('BUG-04 front desk opening a DRAFT purchase order: "This order hasn\'t been placed yet." (screens §15)', async ({ page }) => {
  const world = newSprint4World();
  const po = draftPo(world, [{ productId: 'prd_bat12', qtyOrdered: 2 }]);
  await mockSprint4(page, { me: meAs('FRONT_DESK'), world });
  await page.goto(`/inventory/purchase-orders/${po.id}`);
  await expect(page.getByRole('heading', { level: 1, name: "This order hasn't been placed yet." })).toBeVisible();
  await page.goto(`/inventory/purchase-orders/${po.id}/receive`);
  await expect(page.getByRole('heading', { level: 1, name: "This order hasn't been placed yet." })).toBeVisible();
});

test('BUG-04 a manager opening an unknown purchase order still sees "doesn\'t exist"', async ({ page }) => {
  await mockSprint4(page, { me: ME_WITH_SHOP });
  await page.goto('/inventory/purchase-orders/po_missing');
  await expect(page.getByRole('heading', { level: 1, name: "This purchase order doesn't exist" })).toBeVisible();
});
