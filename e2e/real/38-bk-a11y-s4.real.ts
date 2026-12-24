import { expect, test, type Page } from '@playwright/test';
import { BASE, auditEvents, signInContext } from './support/stack';
import { axe, call, checkIn, ok, setStatus, type Json } from './support/sprint2';
import { addPart, createPo, money, orderPo, product, shop4, shot4, supplier, uniq, type Shop4 } from './support/sprint4';

/**
 * Sprint 4 backlog items on the real stack (BK5 pickup signature mode for front desk, BK6 shop-wide tax-mode notice)
 * plus axe (WCAG 2.1 AA) and 1024 / 1440 layout checks on the main Sprint 4 pages.
 */

let S: Shop4;
const ids: Record<string, string> = {};
test.beforeAll(async () => {
  test.setTimeout(180_000);
  S = await shop4('US', 'S4A11y');
  const o = S.owner.ctx;
  const sup = await supplier(o, `A11y supplier ${uniq('')}`);
  const p = await product(o, 'USD', { name: uniq('A11y screen'), price: money(12999, 'USD'), cost: money(4000, 'USD'), openingStock: 3, reorderPoint: 5, preferredSupplierId: sup.id, barcode: '0194252707234' });
  const po = await createPo(o, sup.id, [{ productId: p.id, qtyOrdered: 4 }]);
  await orderPo(o, po.id);
  const count = await ok(o, 'POST', '/api/stock-counts', { name: uniq('A11y count'), scope: 'SELECTED', productIds: [p.id] });
  const t = await checkIn(o);
  await addPart(o, t.id, p.id, 1);
  Object.assign(ids, { product: p.id, supplier: sup.id, po: po.id, count: count.id, ticket: t.id });
});

test('BK5 front desk sees pickup REQUIRED before submitting: banner, Collect disabled until signed; API still enforces', async ({ page }) => {
  const o = S.owner.ctx;
  await ok(o, 'PATCH', '/api/shop/quote-settings', { pickupSignature: 'REQUIRED' });
  const t = await checkIn(S.fd.ctx);
  expect((await setStatus(o, t.id, S.statuses['Ready for pickup'].id)).status).toBe(200);
  // FD has no settings.view but reads the mode on the ticket.
  expect((await call(S.fd.ctx, 'GET', '/api/shop/quote-settings')).status).toBe(403);
  const detail = await ok(S.fd.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(detail.signatureModes).toEqual({ intake: expect.any(String), pickup: 'REQUIRED' });
  expect((await ok(S.tech.ctx, 'GET', `/api/tickets/${t.id}`)).signatureModes.pickup).toBe('REQUIRED');
  const bare = await setStatus(S.fd.ctx, t.id, S.statuses['Collected'].id);
  expect(bare.status).toBe(400);
  expect(bare.body.code).toBe('SIGNATURE_REQUIRED');

  await signInContext(page, S.fd.email);
  await page.goto(`/tickets/${t.id}`);
  await page.getByRole('button', { name: 'Change status' }).click();
  await page.getByRole('menuitem', { name: /Collected/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Hand the device back' });
  await expect(dialog.getByText('Customer signature required')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Mark collected' })).toBeDisabled();
  await page.screenshot({ path: shot4('bk5-fd-collect-required') });
  await ok(o, 'PATCH', '/api/shop/quote-settings', { pickupSignature: 'OFF' });
});

test('BK6 tax-mode notice: two users in two browsers see the same banner; "Prices are fine" clears it for both, audited', async ({ browser }) => {
  const s = await shop4('GB', 'S4BK6');
  const o = s.owner.ctx;
  await product(o, 'GBP', { name: uniq('BK6 part'), price: money(1999, 'GBP') });
  await product(o, 'GBP', { name: uniq('BK6 case'), kind: 'ACCESSORY', price: money(999, 'GBP') });
  await ok(o, 'POST', '/api/services', { name: uniq('BK6 service'), price: money(4999, 'GBP') }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1100));
  // UK default is VAT-inclusive; flip to exclusive.
  await ok(o, 'PATCH', '/api/shop/tax-settings', { pricesIncludeTax: false });
  const notice = await ok(o, 'GET', '/api/shop/tax-mode-notice');
  expect(notice).toMatchObject({ enteredIncludingTax: true, products: 2 });
  expect((await call(s.tech.ctx, 'GET', '/api/shop/tax-mode-notice')).status).toBe(403);

  const a = await browser.newContext({ baseURL: BASE });
  const b = await browser.newContext({ baseURL: BASE });
  const pa = await a.newPage();
  const pb = await b.newPage();
  await signInContext(pa, s.owner.email);
  await signInContext(pb, s.manager.email);
  await pa.goto('/inventory/products');
  await pb.goto('/settings/price-list');
  const banner = (p: Page) => p.getByText('Prices are not recalculated');
  await expect(banner(pa)).toBeVisible();
  await expect(banner(pb)).toBeVisible();
  await expect(pa.getByText(/2 products were entered including tax/)).toBeVisible();
  await pa.screenshot({ path: shot4('bk6-banner-products') });
  await pb.goto('/inventory/products');
  await expect(banner(pb)).toBeVisible();
  // Front desk (no inventory.manage) never sees it.
  const c = await browser.newContext({ baseURL: BASE });
  const pc = await c.newPage();
  await signInContext(pc, s.fd.email);
  await pc.goto('/inventory/products');
  await expect(pc.getByRole('heading', { level: 1, name: 'Inventory' })).toBeVisible();
  await expect(banner(pc)).toHaveCount(0);

  await pa.getByRole('button', { name: 'Prices are fine' }).click();
  await pa.getByRole('alertdialog', { name: 'Hide this notice for everyone?' }).getByRole('button', { name: 'Hide notice' }).click();
  await expect(banner(pa)).toHaveCount(0);
  await pb.reload();
  await expect(pb.getByRole('heading', { level: 1, name: 'Inventory' })).toBeVisible();
  await pb.waitForTimeout(800);
  await expect(banner(pb)).toHaveCount(0);
  expect(await ok(o, 'GET', '/api/shop/tax-mode-notice')).toBeNull();
  expect((await auditEvents(o)).filter((e) => e.action === 'shop.tax_mode_notice_dismissed')).toHaveLength(1);
  // Flip and flip back clears without a dismiss.
  await ok(o, 'PATCH', '/api/shop/tax-settings', { pricesIncludeTax: true });
  expect(await ok(o, 'GET', '/api/shop/tax-mode-notice')).not.toBeNull();
  await ok(o, 'PATCH', '/api/shop/tax-settings', { pricesIncludeTax: false });
  expect(await ok(o, 'GET', '/api/shop/tax-mode-notice')).toBeNull();
  await Promise.all([a.close(), b.close(), c.close()]);
});

type Target = { name: string; url: () => string; ready: (p: Page) => Promise<void>; open?: (p: Page) => Promise<void> };
const h1 = (name: string | RegExp) => async (p: Page) => {
  await expect(p.getByRole('heading', { level: 1, name }).first()).toBeVisible();
  await p.waitForTimeout(400);
};
const targets: Target[] = [
  { name: 'products', url: () => '/inventory/products', ready: h1('Inventory') },
  { name: 'products-low', url: () => '/inventory/products?stock=low', ready: h1('Inventory') },
  { name: 'product', url: () => `/inventory/products/${ids.product}`, ready: h1(/A11y screen/) },
  { name: 'adjust-dialog', url: () => `/inventory/products/${ids.product}`, ready: h1(/A11y screen/), open: async (p) => { await p.getByRole('button', { name: 'Adjust stock' }).first().click(); await expect(p.getByRole('dialog')).toBeVisible(); } },
  { name: 'movements', url: () => '/inventory/movements', ready: h1('Inventory') },
  { name: 'purchase-orders', url: () => '/inventory/purchase-orders', ready: h1('Inventory') },
  { name: 'po', url: () => `/inventory/purchase-orders/${ids.po}`, ready: h1(/PO-\d{4}/) },
  { name: 'receive', url: () => `/inventory/purchase-orders/${ids.po}/receive`, ready: h1(/Receive PO-/) },
  { name: 'from-low-stock-dialog', url: () => '/inventory/products?stock=low', ready: h1('Inventory'), open: async (p) => { await p.getByRole('button', { name: 'Create purchase orders' }).first().click(); await expect(p.getByRole('dialog')).toBeVisible(); } },
  { name: 'suppliers', url: () => '/inventory/suppliers', ready: h1('Inventory') },
  { name: 'stock-take', url: () => '/inventory/stock-take', ready: h1('Inventory') },
  { name: 'count-sheet', url: () => `/inventory/stock-take/${ids.count}?step=count`, ready: h1(/A11y count/) },
  { name: 'count-review', url: () => `/inventory/stock-take/${ids.count}?step=review`, ready: h1(/A11y count/) },
  { name: 'import-dialog', url: () => '/inventory/products', ready: h1('Inventory'), open: async (p) => { await p.getByRole('button', { name: 'Import' }).first().click(); await expect(p.getByRole('dialog')).toBeVisible(); } },
  { name: 'settings-inventory', url: () => '/settings/inventory', ready: h1(/Inventory/) },
  { name: 'ticket-with-part', url: () => `/tickets/${ids.ticket}`, ready: async (p) => { await expect(p.getByRole('table', { name: 'Quote items' })).toBeVisible(); await p.waitForTimeout(400); } },
  { name: 'dashboard', url: () => '/', ready: async (p) => { await expect(p.getByText(/Low stock/).first()).toBeVisible(); } },
];

test('A11Y-S4 axe WCAG 2.1 AA on Sprint 4 pages and dialogs (manager)', async ({ page }) => {
  test.setTimeout(300_000);
  await page.addInitScript(() => {
    window.print = () => undefined;
  });
  await signInContext(page, S.manager.email);
  const failures: string[] = [];
  const bestPractice: string[] = [];
  for (const t of targets) {
    try {
      await page.goto(t.url());
      await t.ready(page);
      if (t.open) {
        await t.open(page);
        // Let the dialog's open animation finish: axe measures contrast on half-faded text otherwise (flaky).
        await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
      }
    } catch (e) {
      failures.push(`${t.name}: could not open (${(e as Error).message.split('\n')[0]})`);
      continue;
    }
    const all = await axe(page, [], { frames: false });
    // `empty-table-header` (axe best-practice, impact minor, not a WCAG A/AA rule) fires on the icon/menu columns of
    // Astryx tables; recorded as observation O-A11Y in docs/qa/sprint4.md rather than failed here.
    const v = all.filter((x) => !x.startsWith('empty-table-header:'));
    if (all.length !== v.length) bestPractice.push(t.name);
    if (v.length) failures.push(`${t.name}: ${v.join(' | ')}`);
  }
  test.info().annotations.push({ type: 'axe', description: failures.join('\n') || 'none' });
  test.info().annotations.push({ type: 'axe-best-practice empty-table-header', description: bestPractice.join(', ') || 'none' });
  expect(failures).toEqual([]);
});

for (const width of [1024, 1440]) {
  test(`LAYOUT-S4-${width} no horizontal scroll on Sprint 4 pages`, async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 900 });
    await signInContext(page, S.owner.email);
    const problems: string[] = [];
    for (const t of targets) {
      try {
        await page.goto(t.url());
        await t.ready(page);
        if (t.open) await t.open(page);
      } catch (e) {
        problems.push(`${t.name}: could not open (${(e as Error).message.split('\n')[0]})`);
        continue;
      }
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (over > 0) problems.push(`${t.name}: horizontal overflow ${over}px`);
      if (width === 1024 && ['products', 'receive', 'count-review', 'po'].includes(t.name)) await page.screenshot({ path: shot4(`layout-1024-${t.name}`), fullPage: true });
    }
    expect(problems).toEqual([]);
  });
}

void ({} as Json);
