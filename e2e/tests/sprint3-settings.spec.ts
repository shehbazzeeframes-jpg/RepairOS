import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { TAX_RATES, meAs } from './support/fixtures';
import { ME_WITH_SHOP, toast } from './support/mock-api';
import { mockSprint2, type FakeApi } from './support/sprint2';

/** Settings → Price list, Receipts & printing, Notifications; customer erase (spec sprint3 §2, §7.3, §10, §11). */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

async function open(page: Page, path: string, me = ME_WITH_SHOP): Promise<FakeApi> {
  const api = await mockSprint2(page, {
    me,
    handlers: { 'GET /api/shop/tax-rates': (route) => route.fulfill({ status: 200, json: TAX_RATES }) },
  });
  await page.goto(path);
  return api;
}

test('price list: services table, search, new service, import wizard with error CSV, export', async ({ page }) => {
  const api = await open(page, '/settings/price-list');
  await expect(page.getByRole('heading', { level: 1, name: 'Price list' })).toBeVisible();
  await expect(page.getByText('Prices are incl. VAT.', { exact: false }).first()).toBeVisible();
  const table = page.getByRole('table', { name: 'Services' });
  await expect(table.getByRole('button', { name: 'Screen replacement', exact: true })).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search services' }).fill('battery');
  await expect(table.getByRole('button', { name: 'Battery replacement', exact: true })).toBeVisible();
  await expect(table.getByRole('button', { name: 'Screen replacement', exact: true })).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search services' }).fill('zzz');
  await expect(page.getByText('No services match “zzz”').first()).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();

  await page.getByRole('button', { name: 'New service' }).click();
  const editor = page.getByRole('dialog', { name: 'New service' });
  await editor.getByRole('button', { name: 'Save service' }).click();
  await expect(editor.getByText('Enter a name').first()).toBeVisible();
  await editor.getByRole('textbox', { name: 'Name' }).fill('Charging port');
  await editor.getByRole('textbox', { name: 'Price' }).fill('49');
  await editor.getByRole('button', { name: 'Save service' }).click();
  await expect(toast(page, 'Service added')).toBeVisible();
  await expect(table.getByRole('button', { name: 'Charging port', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Import' }).click();
  const wizard = page.getByRole('dialog', { name: 'Import services' });
  await wizard.locator('input[type=file]').setInputFiles({ name: 'prices.csv', mimeType: 'text/csv', buffer: Buffer.from('name,price\nBack glass,89\n') });
  await expect(wizard.getByText('Create 2').first()).toBeVisible();
  await expect(wizard.getByText('Errors 1').first()).toBeVisible();
  await expect(wizard.getByText('Unknown columns ignored: colour').first()).toBeVisible();
  await expect(wizard.getByText("Row 5: price 'abc' is not a number").first()).toBeVisible();
  await wizard.getByRole('button', { name: 'Import 3 valid rows' }).click();
  await expect(wizard.getByText('2 created · 1 updated · 1 skipped').first()).toBeVisible();
  const errs = page.waitForEvent('download');
  await wizard.getByRole('button', { name: 'Download 1 rows with errors' }).click();
  expect((await errs).suggestedFilename()).toBe('price-list-errors.csv');
  await wizard.getByRole('button', { name: 'Close', exact: true }).last().click();

  const dl = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  expect((await dl).suggestedFilename()).toBe('price-list-2026-12-09.csv');
  await expect(toast(page, 'Price list exported')).toBeVisible();
  expect(api.state.calls.some((c) => c.path === '/api/services/import/imp_1/commit')).toBe(true);
  await axe(page);
});

test('price list is not offered to front desk', async ({ page }) => {
  await open(page, '/settings/price-list', meAs('FRONT_DESK'));
  await expect(page.getByRole('heading', { name: "You don't have access to this page" })).toBeVisible();
});

test('receipts & printing: saves the settings, validates the VAT number, publishes terms', async ({ page }) => {
  const api = await open(page, '/settings/printing');
  await expect(page.getByRole('heading', { level: 1, name: 'Receipts & printing' })).toBeVisible();
  await page.getByRole('textbox', { name: 'VAT number' }).fill('123');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Enter a VAT number like GB123456789').first()).toBeVisible();
  await page.getByRole('textbox', { name: 'VAT number' }).fill('GB 987654321');
  await page.getByRole('radio', { name: 'Letter' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(toast(page, 'Printing settings saved')).toBeVisible();
  expect(api.s3.printSettings).toMatchObject({ vatNumber: 'GB987654321', paperSize: 'LETTER' });

  await page.getByRole('textbox', { name: 'Repair terms & conditions' }).fill('1. New terms.');
  await page.getByRole('button', { name: 'Publish new version' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Publish' }).click();
  await expect(toast(page, 'Terms version 4 published')).toBeVisible();
  await axe(page);
});

test('notifications: channels not connected yet; templates preview with SMS parts and plain characters', async ({ page }) => {
  await open(page, '/settings/notifications');
  await expect(page.getByText("SMS and WhatsApp aren't connected yet").first()).toBeVisible();
  await expect(page.getByText('Not connected yet').first()).toBeVisible();
  await axe(page);

  await page.getByRole('button', { name: 'Templates', exact: true }).click();
  await expect(page).toHaveURL(/tab=templates/);
  await page.getByRole('listitem').filter({ hasText: 'Quote ready' }).first().click();
  const body = page.getByRole('textbox', { name: 'Message' });
  await body.fill('Hi {{customer.firstName}}, it’s ready');
  await expect(page.getByText('Hi Ali, it’s ready').first()).toBeVisible();
  await expect(page.getByText(/Unicode/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Replace with plain characters' }).click();
  await expect(body).toHaveValue("Hi {{customer.firstName}}, it's ready");
  await page.getByRole('button', { name: 'Save template' }).click();
  await expect(toast(page, 'Template saved')).toBeVisible();

  await page.getByRole('button', { name: 'SMS usage', exact: true }).click();
  await expect(page.getByText('212 of 300').first()).toBeVisible();
  await axe(page);
});

test('SMS usage at 100% shows the used-up banner on the dashboard for owners', async ({ page }) => {
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  api.s3.usage = { ...api.s3.usage, used: 300, percentUsed: 100, level: 'ALLOWANCE_USED_UP' };
  await page.goto('/');
  await expect(page.getByText(/SMS allowance used up/).first()).toBeVisible();
});

test('erase shows what is removed and kept, with "Also delete all other photos"', async ({ page }) => {
  const api = await open(page, '/customers/cus_4');
  await page.getByRole('button', { name: /More actions/ }).click();
  await page.getByRole('menuitem', { name: 'Erase…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Erase Khalid Mahmood?' });
  await expect(dialog.getByText('3 signatures').first()).toBeVisible();
  await expect(dialog.getByText('2 photos marked as showing a person').first()).toBeVisible();
  await expect(dialog.getByText('Text and addresses of 14 messages').first()).toBeVisible();
  await expect(dialog.getByText('Device photos not marked as showing a person').first()).toBeVisible();
  await dialog.getByRole('checkbox', { name: 'Also delete all 6 other photos' }).check();
  await dialog.getByRole('textbox', { name: 'Type ERASE to confirm' }).fill('ERASE');
  await dialog.getByRole('button', { name: 'Erase customer' }).click();
  await expect(toast(page, 'Customer erased')).toBeVisible();
  expect(api.state.calls.find((c) => c.path === '/api/customers/cus_4/erase')?.body).toEqual({ confirm: 'ERASE', deleteAllPhotos: true });
});
