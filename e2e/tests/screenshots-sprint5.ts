import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { meAs } from './support/fixtures';
import { ME_WITH_SHOP } from './support/mock-api';
import { ALI } from './support/sprint2';
import { SAMPLE_SALES_DOCUMENTS } from '../../packages/print/src/sales-samples';
import { mockSprint5, newSprint5World, seedTicketLines, type Sprint5Api, type Sprint5World } from './support/sprint5';

/** Sprint 5 POS, payments, invoices and register screens → docs/screens/sprint5/*.png at 1440×900 and 1024×768 (mocked API). */
const OUT_DIR = fileURLToPath(new URL('../../docs/screens/sprint5/', import.meta.url));

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

const USB = { kind: 'PRODUCT' as const, productId: 'prd_usbc', quantity: 2 };
const CASH = (amountMinor: number) => ({ method: 'CASH' as const, amountMinor, tenderedMinor: amountMinor });

async function addItem(page: Page, query: string, option: RegExp) {
  const search = page.getByRole('combobox', { name: 'Scan or search products and services' });
  await expect(search).toHaveValue('');
  await search.fill(query);
  await page.getByRole('option', { name: option }).first().click();
}

export function sprint5Screenshots() {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
  ]) {
    test.describe(`sprint 5 ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const shot = (page: Page, name: string, fullPage = false) => page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png`, fullPage });
      const open = async (page: Page, path: string, opts: { world?: Sprint5World; me?: typeof ME_WITH_SHOP; seed?: (api: Sprint5Api) => void } = {}) => {
        const api = await mockSprint5(page, { me: opts.me ?? ME_WITH_SHOP, world: opts.world });
        opts.seed?.(api);
        await page.goto(path);
        return api;
      };
      const bar = (page: Page) => page.getByRole('group', { name: 'Register' });
      const readyTicket = (api: Sprint5Api) => seedTicketLines(api, 'tkt_1041', [{ description: 'Charging port replacement', unitPriceMinor: 6900 }]);

      test('register picker', async ({ page }) => {
        await open(page, '/sales', { world: newSprint5World({ registers: 2 }) });
        await expect(page.getByRole('alertdialog', { name: 'Which register is this computer?' })).toBeVisible();
        await settle(page);
        await shot(page, 'register-picker');
      });

      test('open register', async ({ page }) => {
        await open(page, '/sales', { world: newSprint5World({ open: false }) });
        await bar(page).getByRole('button', { name: 'Open register' }).click();
        await page.getByRole('dialog', { name: 'Open Front counter' }).getByRole('textbox', { name: 'Opening float' }).fill('100.00');
        await settle(page);
        await shot(page, 'open-register');
      });

      test('close register blind count and result', async ({ page }) => {
        await open(page, '/sales', { me: meAs('FRONT_DESK'), seed: (api) => api.seedSale({ lines: [USB], tenders: [CASH(1998)] }) });
        await bar(page).getByRole('button', { name: 'Register actions' }).click();
        await page.getByRole('menuitem', { name: 'Close register…' }).click();
        const dialog = page.getByRole('dialog', { name: 'Close Front counter' });
        await dialog.getByRole('textbox', { name: 'Counted cash' }).fill('115.00');
        await settle(page);
        await shot(page, 'close-register-blind');
        await dialog.getByRole('button', { name: 'Check count' }).click();
        await expect(dialog.getByText('Over / short')).toBeVisible();
        await settle(page);
        await shot(page, 'close-register-result');
      });

      test('register page (owner and front desk)', async ({ page }) => {
        await open(page, '/sales/register', { seed: (api) => api.seedSale({ lines: [USB], tenders: [CASH(1998)] }) });
        await expect(page.getByText(/Expected cash/).first()).toBeVisible();
        await settle(page);
        await shot(page, 'register-owner', true);
      });

      test('register page front desk', async ({ page }) => {
        await open(page, '/sales/register', { me: meAs('FRONT_DESK') });
        await expect(page.getByRole('heading', { level: 2, name: 'Front counter' })).toBeVisible();
        await settle(page);
        await shot(page, 'register-front-desk');
      });

      test('session Z-report', async ({ page }) => {
        const api = await open(page, '/sales/register', { seed: (a) => a.seedSale({ lines: [USB], tenders: [CASH(1998)] }) });
        await page.goto(`/sales/register/sessions/${api.s5.sessions[0]!.id}`);
        await expect(page.getByText('Opening float').first()).toBeVisible();
        await settle(page);
        await shot(page, 'session-report', true);
      });

      test('POS retail sale', async ({ page }) => {
        await open(page, '/sales');
        await addItem(page, 'USB', /USB-C cable 1 m/);
        await expect(page.getByRole('table', { name: 'Items in this sale' }).getByText('USB-C cable 1 m', { exact: true })).toBeVisible();
        await addItem(page, 'iPhone 13', /iPhone 13 screen/);
        await expect(page.getByRole('button', { name: 'Take payment' })).toBeEnabled();
        await settle(page);
        await shot(page, 'pos-retail');
      });

      test('POS ticket and retail', async ({ page }) => {
        await open(page, '/sales?ticket=tkt_1041', { seed: (api) => (readyTicket(api), api.seedDeposit('tkt_1041', CASH(2000))) });
        await expect(page.getByText('Charging port replacement')).toBeVisible();
        await addItem(page, 'USB', /USB-C cable 1 m/);
        await settle(page);
        await shot(page, 'pos-ticket-retail');
      });

      test('payment split, cash change and sale complete', async ({ page }) => {
        await open(page, '/sales');
        await addItem(page, 'iPhone 13', /iPhone 13 screen/);
        await page.getByRole('button', { name: 'Take payment' }).click();
        const pay = page.getByRole('dialog', { name: 'Take payment' });
        await pay.getByRole('textbox', { name: 'Cash received' }).fill('50');
        await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
        await pay.getByRole('radio', { name: 'Card' }).click();
        await settle(page);
        await shot(page, 'payment-split');
        await pay.getByRole('button', { name: /Add card payment/ }).click();
        await pay.getByRole('button', { name: 'Complete sale' }).click();
        await expect(page.getByRole('heading', { name: 'Sale complete' })).toBeVisible();
        await settle(page);
        await shot(page, 'sale-complete');
      });

      test('payment cash change', async ({ page }) => {
        await open(page, '/sales');
        await addItem(page, 'USB', /USB-C cable 1 m/);
        await page.getByRole('button', { name: 'Take payment' }).click();
        const pay = page.getByRole('dialog', { name: 'Take payment' });
        await pay.getByRole('textbox', { name: 'Cash received' }).fill('20');
        await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
        await expect(pay.getByRole('button', { name: /change £10\.01/ })).toBeVisible();
        await settle(page);
        await shot(page, 'payment-cash-change');
      });

      test('payment balance due', async ({ page }) => {
        await open(page, '/sales');
        await addItem(page, 'iPhone 13', /iPhone 13 screen/);
        await page.getByRole('button', { name: 'Add customer' }).click();
        await page.getByRole('dialog').getByRole('combobox').first().fill('Ali');
        await page.getByRole('option', { name: /Ali Khan/ }).first().click();
        await page.getByRole('button', { name: 'Take payment' }).click();
        const pay = page.getByRole('dialog', { name: 'Take payment' });
        await pay.getByRole('textbox', { name: 'Cash received' }).fill('29');
        await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
        await pay.getByRole('checkbox', { name: /to pay later/ }).click();
        await settle(page);
        await shot(page, 'payment-balance-due');
      });

      test('ticket payment card with deposit', async ({ page }) => {
        await open(page, '/tickets/tkt_1042', {
          seed: (api) => {
            seedTicketLines(api, 'tkt_1042', [{ description: 'Screen replacement', unitPriceMinor: 12900 }]);
            api.seedDeposit('tkt_1042', CASH(4000));
          },
        });
        await expect(page.getByText('To pay at checkout')).toBeVisible();
        await page.getByRole('heading', { level: 2, name: 'Payment' }).scrollIntoViewIfNeeded();
        await settle(page);
        await shot(page, 'ticket-payment-deposit');
      });

      test('ticket ready and paid', async ({ page }) => {
        await open(page, '/tickets/tkt_1041', { seed: readyTicket });
        await expect(page.getByRole('link', { name: 'Check out' }).first()).toBeVisible();
        await settle(page);
        await shot(page, 'ticket-payment-ready');
      });

      test('take deposit', async ({ page }) => {
        await open(page, '/tickets/tkt_1042', { seed: (api) => seedTicketLines(api, 'tkt_1042', [{ description: 'Screen replacement', unitPriceMinor: 12900 }]) });
        await page.getByRole('button', { name: 'Take deposit' }).first().click();
        await page.getByRole('dialog', { name: 'Take deposit · T-1042' }).getByRole('textbox', { name: 'Cash received' }).fill('40');
        await settle(page);
        await shot(page, 'take-deposit');
      });

      test('collect with a balance', async ({ page }) => {
        await open(page, '/tickets/tkt_1041', { seed: readyTicket });
        await page.getByRole('button', { name: 'Change status' }).click();
        await page.getByRole('menuitem', { name: /Collected/ }).click();
        const dialog = page.getByRole('dialog', { name: /T-1041 has £69\.00 to pay/ });
        await dialog.getByRole('radio', { name: 'Let the customer pay later' }).click();
        await settle(page);
        await shot(page, 'collect-balance');
      });

      test('cancel with deposit', async ({ page }) => {
        await open(page, '/tickets/tkt_1042', {
          seed: (api) => {
            seedTicketLines(api, 'tkt_1042', [{ description: 'Screen replacement', unitPriceMinor: 12900 }]);
            api.seedDeposit('tkt_1042', CASH(4000));
          },
        });
        await page.getByRole('button', { name: 'More actions for T-1042' }).click();
        await page.getByRole('menuitem', { name: /Cancel ticket/ }).click();
        await expect(page.getByRole('dialog').getByText(/£40\.00/).first()).toBeVisible();
        await settle(page);
        await shot(page, 'cancel-with-deposit');
      });

      const seedInvoices = (api: Sprint5Api) => {
        api.seedSale({ lines: [USB], tenders: [CASH(1998)] });
        api.seedSale({ lines: [{ kind: 'PRODUCT', productId: 'prd_lcd13', quantity: 1 }], customerId: ALI.id, tenders: [{ method: 'CARD', amountMinor: 12900, cardLast4: '4242', reference: null }] });
        api.seedSale({ lines: [USB], customerId: ALI.id, tenders: [CASH(1000)], leaveBalance: { reason: 'PAY_NEXT_VISIT', note: null } });
      };

      test('invoices list and balance due', async ({ page }) => {
        await open(page, '/sales/invoices', { seed: seedInvoices });
        await expect(page.getByRole('link', { name: 'INV-00044' })).toBeVisible();
        await settle(page);
        await shot(page, 'invoices-list');
        await page.getByRole('radio', { name: 'Balance due' }).click();
        await expect(page.getByRole('link', { name: 'INV-00042' })).toHaveCount(0);
        await settle(page);
        await shot(page, 'invoices-balance-due');
      });

      test('invoice paid, void dialog and voided', async ({ page }) => {
        const api = await open(page, '/sales/invoices', { seed: seedInvoices });
        await page.goto(`/sales/invoices/${api.s5.invoices.find((i) => i.numberDisplay === 'INV-00043')!.id}`);
        await expect(page.getByRole('heading', { level: 1, name: /INV-00043/ })).toBeVisible();
        await settle(page);
        await shot(page, 'invoice-paid', true);
        await page.getByRole('button', { name: 'More actions' }).click();
        await page.getByRole('menuitem', { name: /Void/ }).click();
        const dialog = page.getByRole('dialog', { name: 'Void INV-00043?' });
        await dialog.getByRole('radio', { name: 'Wrong items' }).click();
        await settle(page);
        await shot(page, 'void-dialog');
        await dialog.getByRole('button', { name: 'Void invoice' }).click();
        await expect(page.getByText('INV-00043 voided').first()).toBeVisible();
        await settle(page);
        await shot(page, 'invoice-void', true);
      });

      test('refund wizard and refunded invoice', async ({ page }) => {
        const api = await open(page, '/sales/invoices', { seed: seedInvoices });
        const inv = api.s5.invoices.find((i) => i.numberDisplay === 'INV-00042')!;
        await page.goto(`/sales/invoices/${inv.id}`);
        await page.getByRole('button', { name: 'Refund' }).first().click();
        const wizard = page.getByRole('dialog', { name: 'Refund' });
        await wizard.getByRole('spinbutton', { name: 'Refund quantity of USB-C cable 1 m' }).fill('1');
        await wizard.getByRole('combobox', { name: 'Reason' }).click();
        await page.getByRole('option', { name: 'Faulty' }).click();
        await settle(page);
        await shot(page, 'refund-lines');
        await wizard.getByRole('button', { name: 'Next: money back' }).click();
        await settle(page);
        await shot(page, 'refund-money-back');
        await wizard.getByRole('button', { name: 'Refund £9.99' }).click();
        await wizard.getByRole('button', { name: 'Done' }).click();
        await expect(page.getByText(/Partly refunded/).first()).toBeVisible();
        await settle(page);
        await shot(page, 'invoice-refunded', true);
      });

      test('customer invoices tab', async ({ page }) => {
        await open(page, `/customers/${ALI.id}?tab=invoices`, { seed: seedInvoices });
        await expect(page.getByRole('link', { name: 'INV-00044' })).toBeVisible();
        await settle(page);
        await shot(page, 'customer-invoices');
      });

      test('sales settings', async ({ page }) => {
        await open(page, '/settings/sales');
        await expect(page.getByRole('textbox', { name: 'Invoice prefix' })).toBeVisible();
        await settle(page);
        await shot(page, 'settings-sales', true);
      });

      test('dashboard tiles', async ({ page }) => {
        await open(page, '/', { seed: seedInvoices });
        await expect(page.getByText('Balance due').first()).toBeVisible();
        await settle(page);
        await shot(page, 'dashboard');
      });

      test('print previews (GB)', async ({ page }) => {
        const api = await open(page, '/sales/invoices', { seed: seedInvoices });
        const id = api.s5.invoices.find((i) => i.numberDisplay === 'INV-00043')!.id;
        await page.goto(`/print/invoices/${id}?format=THERMAL_80`);
        await expect(page.frameLocator('iframe').getByText('INV-00043').first()).toBeVisible();
        await settle(page);
        await shot(page, 'print-receipt-gb');
        await page.goto(`/print/invoices/${id}?format=FULL_PAGE`);
        await expect(page.frameLocator('iframe').getByText('INV-00043').first()).toBeVisible();
        await settle(page);
        await shot(page, 'print-invoice-gb');
      });

      // US and PK: the print view renders the market's sample data (packages/print sales-samples) from print-data.
      for (const market of [
        { code: 'us', full: 'invoice-us-letter', roll: 'receipt-us-thermal' },
        { code: 'pk', full: 'invoice-pk-a4', roll: 'receipt-pk-thermal-void' },
      ]) {
        test(`print previews (${market.code.toUpperCase()})`, async ({ page }) => {
          const sample = (id: string) => SAMPLE_SALES_DOCUMENTS.find((d) => d.id === id)!.data;
          const full = sample(market.full);
          const roll = { ...sample(market.roll), copy: false, ...(market.code === 'pk' ? { void: null } : {}) };
          const number = ('numberDisplay' in full && full.numberDisplay) || full.title;
          await mockSprint5(page, {
            me: ME_WITH_SHOP,
            handlers: {
              'GET /api/invoices/:id/print-data': (route, req) =>
                route.fulfill({ status: 200, json: new URL(req.url()).searchParams.get('paper') === 'FULL_PAGE' ? full : roll }),
              'POST /api/invoices/:id/print-log': (route) => route.fulfill({ status: 201, json: { copy: 1 } }),
            },
          });
          await page.goto('/print/invoices/inv_sample?format=THERMAL_80');
          await expect(page.frameLocator('iframe').getByText(number).first()).toBeVisible();
          await settle(page);
          await shot(page, `print-receipt-${market.code}`);
          await page.goto('/print/invoices/inv_sample?format=FULL_PAGE');
          await expect(page.frameLocator('iframe').getByText(number).first()).toBeVisible();
          await settle(page);
          await shot(page, `print-invoice-${market.code}`);
        });
      }
    });
  }
}
