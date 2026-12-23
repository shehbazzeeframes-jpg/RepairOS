import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { meAs } from './support/fixtures';
import { ME_WITH_SHOP } from './support/mock-api';
import { MOBILE_PARTS, mockSprint4, newSprint4World, orderedPo, type Sprint4World } from './support/sprint4';

/** Sprint 4 inventory and purchasing screens → docs/screens/sprint4/*.png at 1440×900 and 1024×768 (mocked API). */
const OUT_DIR = fileURLToPath(new URL('../../docs/screens/sprint4/', import.meta.url));

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

export function sprint4Screenshots() {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
  ]) {
    test.describe(`sprint 4 ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const shot = (page: Page, name: string, fullPage = false) => page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png`, fullPage });
      const open = async (page: Page, path: string, world: Sprint4World = newSprint4World(), me = ME_WITH_SHOP) => {
        const api = await mockSprint4(page, { me, world });
        await page.goto(path);
        return api;
      };

      test('inventory products', async ({ page }) => {
        await open(page, '/inventory/products');
        await expect(page.getByRole('link', { name: 'USB-C cable 1 m' })).toBeVisible();
        await settle(page);
        await shot(page, 'inventory-products');
      });

      test('inventory low stock', async ({ page }) => {
        await open(page, '/inventory/products?stock=low');
        await expect(page.getByRole('link', { name: 'iPhone 12 battery' })).toBeVisible();
        await settle(page);
        await shot(page, 'inventory-low-stock');
      });

      test('product drawer', async ({ page }) => {
        await open(page, '/inventory/products');
        await page.getByRole('button', { name: 'New product' }).first().click();
        await expect(page.getByRole('dialog', { name: /New product/ })).toBeVisible();
        await settle(page);
        await shot(page, 'product-drawer');
      });

      test('product detail', async ({ page }) => {
        await open(page, '/inventory/products/prd_lcd13');
        await expect(page.getByRole('heading', { level: 1, name: 'iPhone 13 screen (OLED)' })).toBeVisible();
        await settle(page);
        await shot(page, 'product-detail');
      });

      test('adjust stock', async ({ page }) => {
        await open(page, '/inventory/products/prd_usbc');
        await page.getByRole('button', { name: 'Adjust stock' }).first().click();
        await expect(page.getByRole('dialog', { name: 'Adjust stock' })).toBeVisible();
        await settle(page);
        await shot(page, 'adjust-stock');
      });

      test('print labels dialog', async ({ page }) => {
        await open(page, '/inventory/products/prd_usbc');
        await page.getByRole('button', { name: 'Print labels' }).first().click();
        await expect(page.getByRole('dialog', { name: 'Print labels' })).toBeVisible();
        await settle(page);
        await shot(page, 'labels-dialog');
      });

      test('create POs from low stock', async ({ page }) => {
        await open(page, '/inventory/products?stock=low');
        await page.getByRole('button', { name: 'Create purchase orders' }).first().click();
        await expect(page.getByRole('dialog', { name: 'Create purchase orders' }).getByText('Mobile Parts Co')).toBeVisible();
        await settle(page);
        await shot(page, 'from-low-stock');
      });

      test('suppliers', async ({ page }) => {
        await open(page, '/inventory/suppliers');
        await expect(page.getByRole('link', { name: MOBILE_PARTS.name })).toBeVisible();
        await settle(page);
        await shot(page, 'suppliers');
      });

      test('purchase order edit', async ({ page }) => {
        await open(page, `/inventory/purchase-orders/new?supplier=${MOBILE_PARTS.id}&product=prd_bat12`);
        await expect(page.getByRole('table', { name: 'Order lines' }).getByText('iPhone 12 battery', { exact: true })).toBeVisible();
        await settle(page);
        await shot(page, 'po-edit');
      });

      test('purchase order detail and receive', async ({ page }) => {
        const world = newSprint4World();
        const po = orderedPo(world, [
          { productId: 'prd_bat12', qtyOrdered: 4 },
          { productId: 'prd_lcd13', qtyOrdered: 3 },
        ]);
        await open(page, `/inventory/purchase-orders/${po.id}`, world);
        await expect(page.getByRole('heading', { level: 1, name: new RegExp(po.numberLabel) })).toBeVisible();
        await settle(page);
        await shot(page, 'po-detail');
        await page.goto(`/inventory/purchase-orders/${po.id}/receive`);
        await expect(page.getByRole('heading', { level: 1, name: `Receive ${po.numberLabel}` })).toBeVisible();
        await settle(page);
        await shot(page, 'po-receive');
      });

      test('front desk receive view', async ({ page }) => {
        const world = newSprint4World();
        const po = orderedPo(world, [{ productId: 'prd_bat12', qtyOrdered: 4 }]);
        await open(page, `/inventory/purchase-orders/${po.id}/receive`, world, meAs('FRONT_DESK'));
        await expect(page.getByRole('heading', { level: 1, name: `Receive ${po.numberLabel}` })).toBeVisible();
        await settle(page);
        await shot(page, 'po-receive-front-desk');
      });

      test('settings inventory', async ({ page }) => {
        await open(page, '/settings/inventory');
        await expect(page.getByRole('heading', { level: 1, name: 'Inventory' })).toBeVisible();
        await settle(page);
        await shot(page, 'settings-inventory');
      });

      test('dashboard with low stock tile', async ({ page }) => {
        await open(page, '/');
        await expect(page.getByRole('link', { name: /Low stock: 2/ })).toBeVisible();
        await settle(page);
        await shot(page, 'dashboard-low-stock');
      });
    });
  }
}
