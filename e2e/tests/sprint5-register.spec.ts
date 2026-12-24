import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { CloseRegisterSessionInput, OpenRegisterSessionInput, UpdateSalesSettingsInput } from '@repairos/contracts';
import { meAs } from './support/fixtures';
import { ME_WITH_SHOP, toast } from './support/mock-api';
import { mockSprint5, newSprint5World } from './support/sprint5';

/** Sprint 5 registers: open, pay out, blind and owner close, register page, settings (spec sprint5 §2–§4). */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

const bar = (page: Page) => page.getByRole('group', { name: 'Register' });

test('open the register with the default float', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP, world: newSprint5World({ open: false }) });
  await page.goto('/sales');
  await bar(page).getByRole('button', { name: 'Open register' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open Front counter' });
  await expect(dialog.getByRole('textbox', { name: 'Opening float' })).toBeFocused();
  await dialog.getByRole('textbox', { name: 'Opening float' }).fill('100.00');
  await axe(page);
  await dialog.getByRole('button', { name: 'Open register' }).click();
  await expect(dialog).toBeHidden();
  await expect(bar(page).getByText(/Open/).first()).toBeVisible();
  const w = api.s5.writes.find((x) => x.path === '/api/registers/reg_1/sessions');
  expect(OpenRegisterSessionInput.parse(w!.body)).toMatchObject({ openingFloatMinor: 10000 });
  expect(w!.idempotencyKey).toBeTruthy();
});

test('two registers: the picker asks which register this computer is', async ({ page }) => {
  await mockSprint5(page, { me: ME_WITH_SHOP, world: newSprint5World({ registers: 2 }) });
  await page.goto('/sales');
  const dialog = page.getByRole('alertdialog', { name: 'Which register is this computer?' });
  await expect(dialog).toBeVisible();
  await axe(page);
  await dialog.getByRole('radio', { name: /Back desk/ }).click();
  await dialog.getByRole('button', { name: 'Use this register' }).click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => Object.entries(localStorage).find(([k]) => k.startsWith('repairos.register'))?.[1])).toBe('reg_2');
});

test('pay out from the register', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  await page.goto('/sales');
  await bar(page).getByRole('button', { name: 'Register actions' }).click();
  await page.getByRole('menuitem', { name: 'Pay out…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Pay out of Front counter' });
  await dialog.getByRole('textbox', { name: 'Amount' }).fill('12.50');
  await dialog.getByRole('radio', { name: 'Shop expense' }).click();
  await dialog.getByRole('button', { name: 'Pay out £12.50' }).click();
  await expect(dialog).toBeHidden();
  const w = api.s5.writes.find((x) => x.path.endsWith('/cash-movements'));
  expect(w!.body).toMatchObject({ kind: 'PAY_OUT', amountMinor: 1250, reason: 'SHOP_EXPENSE' });
  expect(w!.idempotencyKey).toBeTruthy();
});

test('front desk closes blind: expected cash only after the count; a big variance needs a note', async ({ page }) => {
  const api = await mockSprint5(page, { me: meAs('FRONT_DESK') });
  api.seedSale({ lines: [{ kind: 'PRODUCT', productId: 'prd_usbc', quantity: 1 }], tenders: [{ method: 'CASH', amountMinor: 999, tenderedMinor: 999 }] });
  await page.goto('/sales');
  await bar(page).getByRole('button', { name: 'Register actions' }).click();
  await page.getByRole('menuitem', { name: 'Close register…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Close Front counter' });
  await expect(dialog.getByText('Count the cash in the drawer, then check it.')).toBeVisible();
  await expect(dialog.getByText('£109.99')).toHaveCount(0);
  await axe(page);
  await dialog.getByRole('textbox', { name: 'Counted cash' }).fill('100.00');
  await dialog.getByRole('button', { name: 'Check count' }).click();
  await expect(dialog.getByText('£109.99')).toBeVisible();
  await expect(dialog.getByText(/£9\.99 short/)).toBeVisible();
  await expect(dialog.getByText("That's more than £5.00 out. Add a note to close.")).toBeVisible();
  await dialog.getByRole('button', { name: 'Close register' }).click();
  await expect(api.s5.writes.filter((x) => x.path.endsWith('/close'))).toHaveLength(0);
  await dialog.getByRole('textbox', { name: 'Note' }).fill('Paid the window cleaner, no receipt');
  await dialog.getByRole('button', { name: 'Close register' }).click();
  await expect(dialog.getByRole('heading', { name: 'Front counter closed' })).toBeVisible();
  const w = api.s5.writes.find((x) => x.path.endsWith('/close'));
  expect(CloseRegisterSessionInput.parse(w!.body)).toMatchObject({ countedCashMinor: 10000, note: 'Paid the window cleaner, no receipt' });
  expect(w!.idempotencyKey).toBeTruthy();
});

test('the owner sees expected cash before counting and the register page X-report', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  api.seedSale({ lines: [{ kind: 'PRODUCT', productId: 'prd_usbc', quantity: 1 }], tenders: [{ method: 'CASH', amountMinor: 999, tenderedMinor: 999 }] });
  await page.goto('/sales/register');
  await expect(page.getByRole('heading', { level: 2, name: 'Front counter' })).toBeVisible();
  await expect(page.getByText('Expected cash £109.99')).toBeVisible();
  await page.getByRole('button', { name: 'X-report' }).click();
  await expect(page.getByText('Opening float').first()).toBeVisible();
  await axe(page);
  await bar(page).getByRole('button', { name: 'Register actions' }).click();
  await page.getByRole('menuitem', { name: 'Close register…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Close Front counter' });
  await expect(dialog.getByText('£109.99')).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Counted cash' }).fill('109.99');
  await dialog.getByRole('button', { name: 'Check count' }).click();
  await dialog.getByRole('button', { name: 'Close register' }).click();
  await expect(dialog.getByRole('heading', { name: 'Front counter closed' })).toBeVisible();
});

test('sales settings: rename the invoice prefix and add a register', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  await page.goto('/settings/sales');
  await expect(page.getByRole('heading', { level: 1, name: 'Sales & registers' })).toBeVisible();
  await axe(page);
  await page.getByRole('textbox', { name: 'Invoice prefix' }).fill('FIP-');
  await page.getByRole('button', { name: 'Save' }).first().click();
  await expect(toast(page, 'Sales settings saved')).toBeVisible();
  const w = api.s5.writes.find((x) => x.method === 'PATCH' && x.path === '/api/shop/sales-settings');
  expect(UpdateSalesSettingsInput.parse(w!.body)).toMatchObject({ invoicePrefix: 'FIP-' });

  await page.getByRole('button', { name: 'Add register' }).click();
  await page.getByRole('textbox', { name: 'Register name' }).fill('Back desk');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(toast(page, 'Register added')).toBeVisible();
  expect(api.s5.registers.map((r) => r.name)).toEqual(['Front counter', 'Back desk']);
});
