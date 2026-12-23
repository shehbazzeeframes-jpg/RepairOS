import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TAX_RATES } from './support/fixtures';
import { ME_WITH_SHOP } from './support/mock-api';
import { ST, mockSprint2, ref, statusList, type FakeApi } from './support/sprint2';
import { makeItem, message, photo, publicPage, quoteFor } from './support/sprint3';

/**
 * Sprint 3 production screens → docs/screens/sprint3/*.png at 1440×900 and 1024×768; the public
 * status page at 390×844 (phone) and 1024×768. Mocked API (support/sprint3.ts).
 */
const OUT_DIR = fileURLToPath(new URL('../../docs/screens/sprint3/', import.meta.url));
const PHOTO = readFileSync(fileURLToPath(new URL('./support/media/front.jpg', import.meta.url)));
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

function seedTicket(api: FakeApi) {
  const t = api.tickets[0]!;
  const q = quoteFor(api.s3, t);
  const svc = makeItem({ id: 'itm_s', description: 'Screen replacement', unitPriceMinor: 12999, serviceId: 'svc_screen13' });
  q.items = [
    svc,
    makeItem({ id: 'itm_p', description: 'LCD iPhone 13', unitPriceMinor: 0, kind: 'PART', parentItemId: 'itm_s', chargeMode: 'INCLUDED', taxClass: 'GOODS', warrantyDays: null }),
    makeItem({ id: 'itm_c', description: 'Screen protector', unitPriceMinor: 1500, discountMinor: 300, taxClass: 'GOODS', warrantyDays: null, listUnitPriceMinor: 1500 }),
    makeItem({ id: 'itm_x', description: 'Data transfer', unitPriceMinor: 2000, kind: 'CUSTOM', listUnitPriceMinor: null, warrantyDays: null }),
  ];
  q.itemsVersion = 5;
  api.s3.attachments[t.id] = [
    photo('att_1', { caption: 'Crack, top left', visibility: 'CUSTOMER' }),
    photo('att_2', { thumb: { url: 'https://files.test/back-thumb.jpg', expiresAt: new Date(Date.now() + 3e5).toISOString() }, full: { url: 'https://files.test/back.jpg', expiresAt: new Date(Date.now() + 3e5).toISOString() } }),
    photo('att_3', { containsPersonalData: true, thumb: { url: 'https://files.test/port-thumb.jpg', expiresAt: new Date(Date.now() + 3e5).toISOString() }, full: { url: 'https://files.test/port.jpg', expiresAt: new Date(Date.now() + 3e5).toISOString() } }),
  ];
  api.s3.messages[t.id] = [message({ id: 'msg_1', status: 'DELIVERED', deliveredAt: new Date().toISOString() })];
}

export function sprint3Screenshots() {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
  ]) {
    test.describe(`sprint 3 ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const shot = (page: Page, name: string, fullPage = false) => page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png`, fullPage });
      const open = async (page: Page, path: string, setup?: (api: FakeApi) => void) => {
        const api = await mockSprint2(page, {
          me: ME_WITH_SHOP,
          handlers: { 'GET /api/shop/tax-rates': (route) => route.fulfill({ status: 200, json: TAX_RATES }) },
        });
        seedTicket(api);
        setup?.(api);
        await page.goto(path);
        return api;
      };
      const toQuote = (page: Page) => page.getByRole('heading', { level: 2, name: 'Quote' }).evaluate((el) => el.scrollIntoView({ block: 'start' }));

      test('ticket quote', async ({ page }) => {
        await open(page, '/tickets/tkt_1042');
        await expect(page.getByRole('table', { name: 'Quote items' })).toBeVisible();
        await toQuote(page);
        await settle(page);
        await shot(page, 'ticket-quote');
      });

      test('quote edit line (manager)', async ({ page }) => {
        await open(page, '/tickets/tkt_1042');
        await page.getByRole('button', { name: 'Actions for Screen replacement' }).click();
        await page.getByRole('menuitem', { name: /Edit…/ }).click();
        const d = page.getByRole('dialog', { name: 'Edit item' });
        await d.getByRole('radio', { name: '%' }).click();
        await d.getByRole('textbox', { name: 'Discount' }).fill('10');
        await expect(d.getByText('New line total £116.99')).toBeVisible();
        await settle(page);
        await shot(page, 'quote-edit-line-manager');
      });

      test('quote send dialog', async ({ page }) => {
        await open(page, '/tickets/tkt_1042');
        await page.getByRole('button', { name: 'Send quote' }).click();
        await expect(page.getByRole('dialog', { name: 'Send quote Q1' }).getByText('1 SMS')).toBeVisible();
        await settle(page);
        await shot(page, 'quote-send-dialog');
      });

      test('quote locked', async ({ page }) => {
        await open(page, '/tickets/tkt_1030', (api) => {
          quoteFor(api.s3, api.tickets.find((t) => t.id === 'tkt_1030')!).items = [makeItem({ description: 'Battery replacement', unitPriceMinor: 5900 })];
        });
        await expect(page.getByText('Pricing is locked')).toBeVisible();
        await toQuote(page);
        await settle(page);
        await shot(page, 'quote-locked');
      });

      test('photos with an upload to retry', async ({ page }) => {
        await open(page, '/tickets/tkt_1042', (api) => {
          api.s3.failFirstUploadOf = 'fail';
        });
        await page.locator('input[type=file][capture]').setInputFiles([{ name: 'fail-port.jpg', mimeType: 'image/jpeg', buffer: PHOTO }]);
        await expect(page.getByText('Upload interrupted. Check the Wi-Fi and try again.')).toBeVisible();
        await page.getByRole('heading', { name: /^Photos/ }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await settle(page);
        await shot(page, 'photos-upload-retry');
      });

      test('send update in quiet hours', async ({ page }) => {
        await open(page, '/tickets/tkt_1042', (api) => {
          api.s3.quietHoursActive = true;
        });
        await page.getByRole('button', { name: 'Send update' }).click();
        await expect(page.getByText(/quiet hours/).first()).toBeVisible();
        await settle(page);
        await shot(page, 'send-update-quiet-hours');
      });

      test('print preview', async ({ page }) => {
        await page.addInitScript(() => {
          window.print = () => undefined;
        });
        await open(page, '/print/tickets/tkt_1042/intake_receipt?format=A4');
        await expect(page.locator('iframe[title="Intake receipt preview"]')).toBeVisible();
        await settle(page);
        await shot(page, 'print-preview');
      });

      test('collect with pickup signature', async ({ page }) => {
        await open(page, '/tickets/tkt_1042', (api) => {
          const i = api.tickets.findIndex((t) => t.id === 'tkt_1042');
          api.tickets[i] = { ...api.tickets[i]!, status: ref(statusList().find((s) => s.id === ST.ready)!) };
          api.s3.quoteSettings = { ...api.s3.quoteSettings, pickupSignature: 'REQUIRED' };
        });
        await page.getByRole('button', { name: 'Change status' }).click();
        await page.getByRole('menuitem', { name: /Collected/ }).click();
        await expect(page.getByRole('dialog', { name: 'Hand the device back' })).toBeVisible();
        await settle(page);
        await shot(page, 'collect-pickup-signature');
      });

      test('device label (urgent)', async ({ page }) => {
        await page.addInitScript(() => {
          window.print = () => undefined;
        });
        await open(page, '/print/tickets/tkt_1042/device_label', (api) => {
          api.tickets[0] = { ...api.tickets[0]!, priority: 'URGENT' };
        });
        await expect(page.locator('iframe[title="Device label preview"]')).toBeVisible();
        await settle(page);
        await shot(page, 'print-label-urgent');
      });

      test('picker add to price list', async ({ page }) => {
        await open(page, '/tickets/tkt_1042');
        await toQuote(page);
        await page.getByRole('combobox', { name: 'Add a service or part' }).fill('Water damage clean');
        await expect(page.getByRole('option', { name: /to your price list/ })).toBeVisible();
        await settle(page);
        await shot(page, 'picker-add-to-price-list');
      });

      test('price list after the tax mode changed', async ({ page }) => {
        // BK6 (Sprint 4): the notice comes from the API (shop.taxModeChangedAt + GET /api/shop/tax-mode-notice).
        const api = await mockSprint2(page, {
          me: { ...ME_WITH_SHOP, activeShop: { ...ME_WITH_SHOP.activeShop!, taxModeChangedAt: '2026-12-01T10:00:00.000Z', pricesEnteredIncludingTax: false } },
          handlers: {
            'GET /api/shop/tax-rates': (route) => route.fulfill({ status: 200, json: TAX_RATES }),
            'GET /api/shop/tax-mode-notice': (route) =>
              route.fulfill({ status: 200, json: { changedAt: '2026-12-01T10:00:00.000Z', enteredIncludingTax: false, services: 12, products: 40 } }),
          },
        });
        seedTicket(api);
        await page.goto('/settings/price-list');
        await expect(page.getByText(/are not recalculated/)).toBeVisible();
        await settle(page);
        await shot(page, 'price-list-tax-mode-banner');
      });

      test('template preview with ticket', async ({ page }) => {
        await open(page, '/settings/notifications?tab=templates');
        await page.getByRole('listitem').filter({ hasText: 'Quote ready' }).first().click();
        await page.getByRole('combobox', { name: 'Preview with ticket' }).fill('1042');
        await page.getByRole('option', { name: /T-1042/ }).click();
        await settle(page);
        await shot(page, 'template-preview-with-ticket');
      });

      test('price list', async ({ page }) => {
        await open(page, '/settings/price-list');
        await expect(page.getByRole('table', { name: 'Services' })).toBeVisible();
        await settle(page);
        await shot(page, 'price-list');
        await page.getByRole('button', { name: 'Import' }).click();
        await page.getByRole('dialog', { name: 'Import services' }).locator('input[type=file]').setInputFiles({ name: 'prices.csv', mimeType: 'text/csv', buffer: Buffer.from('name,price\n') });
        await expect(page.getByText('Create 2')).toBeVisible();
        await settle(page);
        await shot(page, 'price-list-import-check');
      });

      test('receipts & printing', async ({ page }) => {
        await open(page, '/settings/printing');
        await expect(page.getByRole('heading', { level: 1, name: 'Receipts & printing' })).toBeVisible();
        await settle(page);
        await shot(page, 'settings-printing');
      });

      test('notifications', async ({ page }) => {
        await open(page, '/settings/notifications?tab=channels');
        await expect(page.getByText("SMS and WhatsApp aren't connected yet")).toBeVisible();
        await settle(page);
        await shot(page, 'notifications-channels');
        await page.goto('/settings/notifications?tab=templates');
        await page.getByRole('list', { name: 'Templates' }).waitFor();
        if (viewport.width <= 1024) await page.getByRole('list', { name: 'Templates' }).getByText('Quote ready').click();
        await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
        await settle(page);
        await shot(page, 'notifications-templates');
        await page.goto('/settings/notifications?tab=usage');
        await expect(page.getByText('212 of 300')).toBeVisible();
        await settle(page);
        await shot(page, 'notifications-usage');
      });

      test('check-in quote and photos', async ({ page }) => {
        await open(page, '/tickets/new');
        await page.getByRole('combobox', { name: 'Find customer' }).fill('ali k');
        await page.getByRole('option', { name: /Ali Khan/ }).click();
        await page.getByRole('radio', { name: /Apple iPhone 13/ }).press('Enter');
        await page.keyboard.type('scr');
        await page.keyboard.press('Enter');
        await expect(page.getByText('adds Screen replacement to the quote')).toBeVisible();
        await page.keyboard.press('Enter');
        await expect(page.getByRole('list', { name: 'Quote lines' })).toBeVisible();
        await page.locator('input[type=file][capture]').setInputFiles({ name: 'front.jpg', mimeType: 'image/jpeg', buffer: PHOTO });
        await expect(page.getByRole('list', { name: 'Photos ready to attach' })).toBeVisible();
        await page.getByRole('heading', { name: 'Quote, due date and technician' }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await settle(page);
        await shot(page, 'check-in-quote-photos');
      });
    });
  }

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1024, height: 768 },
  ]) {
    test.describe(`sprint 3 public ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const open = async (page: Page, path: string, setup?: (api: FakeApi) => void) => {
        const api = await mockSprint2(page, { me: ME_WITH_SHOP });
        api.s3.publicPages[TOKEN] = publicPage();
        setup?.(api);
        await page.goto(path);
        return api;
      };
      const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png`, fullPage: true });

      test('status pending', async ({ page }) => {
        await open(page, `/s/${TOKEN}`);
        await expect(page.getByRole('button', { name: 'Approve quote' })).toBeVisible();
        await settle(page);
        await shot(page, 'status-quote-pending');
        await page.getByRole('button', { name: 'Approve quote' }).click();
        await page.getByRole('checkbox', { name: /I approve/ }).check();
        await settle(page);
        await shot(page, 'status-approve-form');
        await page.getByRole('button', { name: 'Confirm approval' }).click();
        await expect(page.getByText('Thanks – Fix It Phones has been told.')).toBeVisible();
        await settle(page);
        await shot(page, 'status-approved-thanks');
      });

      test('status superseded', async ({ page }) => {
        await open(page, `/s/${TOKEN}?q=1`);
        await expect(page.getByText('Fix It Phones updated your quote')).toBeVisible();
        await settle(page);
        await shot(page, 'status-superseded');
      });

      test('status expired quote and invalid link', async ({ page }) => {
        await open(page, `/s/${TOKEN}`, (api) => {
          const p = api.s3.publicPages[TOKEN]!;
          api.s3.publicPages[TOKEN] = { ...p, quote: { ...p.quote!, state: 'EXPIRED' } };
        });
        await expect(page.getByText(/This quote expired/)).toBeVisible();
        await settle(page);
        await shot(page, 'status-expired');
        await page.goto('/s/ZZZZZZZZZZZZZZZZZZZZZZ');
        await expect(page.getByRole('heading', { name: 'This link is no longer valid' })).toBeVisible();
        await settle(page);
        await shot(page, 'status-invalid');
      });
    });
  }
}
