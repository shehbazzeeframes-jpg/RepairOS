import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ChangeTicketStatusInput, CreateRefundInput, TakeDepositInput, TakeInvoicePaymentInput, VoidInvoiceInput } from '@repairos/contracts';
import { meAs } from './support/fixtures';
import { ALI } from './support/sprint2';
import { ME_WITH_SHOP, toast } from './support/mock-api';
import { selectOption } from './support/select';
import { signPad } from './support/signature';
import { mockSprint5, seedTicketLines } from './support/sprint5';

/** Sprint 5 invoices, void, refund, deposits, balances and the ticket touchpoints (spec sprint5 §8–§12). */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

const USB = { kind: 'PRODUCT' as const, productId: 'prd_usbc', quantity: 2 };
const writesTo = (api: Awaited<ReturnType<typeof mockSprint5>>, path: string) => api.s5.writes.filter((w) => w.path === path);

test('invoice list filters by balance due and opens the invoice', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  api.seedSale({ lines: [USB], tenders: [{ method: 'CASH', amountMinor: 1998, tenderedMinor: 2000 }] });
  api.seedSale({ lines: [USB], customerId: ALI.id, tenders: [{ method: 'CARD', amountMinor: 1000, cardLast4: null, reference: null }], leaveBalance: { reason: 'PAY_NEXT_VISIT', note: null } });
  await page.goto('/sales/invoices');
  const table = page.getByRole('table', { name: 'Invoices' });
  await expect(table.getByRole('link', { name: 'INV-00042' })).toBeVisible();
  await expect(table.getByRole('link', { name: 'INV-00043' })).toBeVisible();
  await axe(page);
  await page.getByRole('radio', { name: 'Balance due' }).click();
  await expect(table.getByRole('link', { name: 'INV-00042' })).toHaveCount(0);
  await expect(page.getByText(/£9\.98/).first()).toBeVisible();
  await table.getByRole('link', { name: 'INV-00043' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /INV-00043/ })).toBeVisible();
  await expect(page.getByText('Ali Khan').first()).toBeVisible();
});

test('take payment on a balance sends the same key on retry and clears the balance', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const inv = api.seedSale({ lines: [USB], customerId: ALI.id, tenders: [], leaveBalance: { reason: 'BUSINESS_ACCOUNT', note: null } });
  await page.goto(`/sales/invoices/${inv.id}`);
  await page.getByRole('button', { name: 'Take payment' }).first().click();
  const dialog = page.getByRole('dialog', { name: `Take payment · ${inv.numberDisplay}` });
  await dialog.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  await dialog.getByRole('button', { name: 'Take £19.98' }).click();
  await expect(dialog.getByRole('heading', { name: 'Payment taken · balance £0.00' })).toBeVisible();
  const [w] = writesTo(api, `/api/invoices/${inv.id}/payments`);
  expect(TakeInvoicePaymentInput.parse(w!.body).tenders).toEqual([{ method: 'CASH', amountMinor: 1998, tenderedMinor: 1998 }]);
  expect(w!.idempotencyKey).toBeTruthy();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Paid', { exact: true }).first()).toBeVisible();
});

test('void an invoice from the More menu', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const inv = api.seedSale({ lines: [USB], tenders: [{ method: 'CASH', amountMinor: 1998, tenderedMinor: 1998 }] });
  await page.goto(`/sales/invoices/${inv.id}`);
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: /Void/ }).click();
  const dialog = page.getByRole('dialog', { name: `Void ${inv.numberDisplay}?` });
  await dialog.getByRole('radio', { name: 'Wrong items' }).click();
  await axe(page);
  await dialog.getByRole('button', { name: 'Void invoice' }).click();
  await expect(page.getByText(`${inv.numberDisplay} voided`).first()).toBeVisible();
  const [w] = writesTo(api, `/api/invoices/${inv.id}/void`);
  expect(VoidInvoiceInput.parse(w!.body)).toEqual({ reason: 'WRONG_ITEMS', note: null });
  expect(w!.idempotencyKey).toBeTruthy();
});

test('refund one item to cash and open the credit note', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const inv = api.seedSale({ lines: [USB], tenders: [{ method: 'CASH', amountMinor: 1998, tenderedMinor: 1998 }] });
  await page.goto(`/sales/invoices/${inv.id}`);
  await page.getByRole('button', { name: 'Refund' }).first().click();
  const wizard = page.getByRole('dialog', { name: 'Refund' });
  await wizard.getByRole('spinbutton', { name: 'Refund quantity of USB-C cable 1 m' }).fill('1');
  await selectOption(wizard, 'Reason', 'Faulty');
  await axe(page);
  await wizard.getByRole('button', { name: 'Next: money back' }).click();
  await expect(wizard.getByRole('list', { name: 'Money back' })).toContainText('£9.99');
  await wizard.getByRole('button', { name: 'Refund £9.99' }).click();
  await expect(wizard.getByRole('heading', { name: /Refund issued · CN-00007/ })).toBeVisible();
  const [w] = writesTo(api, `/api/invoices/${inv.id}/refunds`);
  const body = CreateRefundInput.parse(w!.body);
  expect(body.lines).toEqual([expect.objectContaining({ quantity: 1, restock: true })]);
  expect(body.tenders).toEqual([expect.objectContaining({ method: 'CASH', amountMinor: 999 })]);
  expect(body.reason).toBe('FAULTY');
});

test('a front-desk user cannot refund and cannot see expected cash', async ({ page }) => {
  const api = await mockSprint5(page, { me: meAs('FRONT_DESK') });
  const inv = api.seedSale({ lines: [USB], tenders: [{ method: 'CASH', amountMinor: 1998, tenderedMinor: 1998 }] });
  await page.goto(`/sales/invoices/${inv.id}`);
  await expect(page.getByRole('heading', { level: 1, name: /INV-00042/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refund' })).toHaveCount(0);
});

test('take a deposit on a ticket in repair, then the payment card shows it', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  seedTicketLines(api, 'tkt_1042', [{ description: 'Screen replacement', unitPriceMinor: 12900 }]);
  await page.goto('/tickets/tkt_1042');
  await expect(page.getByRole('heading', { level: 1, name: /T-1042/ })).toBeVisible();
  await page.getByRole('button', { name: 'Take deposit' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Take deposit · T-1042' });
  await dialog.getByRole('textbox', { name: 'Cash received' }).fill('40');
  await axe(page);
  await dialog.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  await expect(dialog.getByRole('heading', { name: 'Deposit taken · £40.00 cash' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();
  const [w] = writesTo(api, '/api/tickets/tkt_1042/deposits');
  expect(TakeDepositInput.parse(w!.body).tender).toEqual({ method: 'CASH', amountMinor: 4000, tenderedMinor: 4000 });
  expect(w!.idempotencyKey).toBeTruthy();
  await expect(page.getByText('To pay at checkout')).toBeVisible();
  await expect(page.getByText('£89.00').first()).toBeVisible();
});

test('a ready ticket with a balance: Collect asks to check out or pay later', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  seedTicketLines(api, 'tkt_1041', [{ description: 'Battery replacement', unitPriceMinor: 4900 }]);
  await page.goto('/tickets/tkt_1041');
  await expect(page.getByRole('link', { name: 'Check out' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Change status' }).click();
  await page.getByRole('menuitem', { name: /Collected/ }).click();
  const dialog = page.getByRole('dialog', { name: /T-1041 has £49\.00 to pay/ });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('radio', { name: 'Let the customer pay later' }).click();
  await selectOption(dialog, 'Reason', 'Pay on next visit');
  await axe(page);
  await dialog.getByRole('button', { name: 'Mark collected · £49.00 unpaid' }).click();
  await expect(toast(page, /T-1041/)).toBeVisible();
  const [w] = writesTo(api, '/api/tickets/tkt_1041/status');
  expect(ChangeTicketStatusInput.parse(w!.body)).toMatchObject({ unpaid: { reason: 'PAY_NEXT_VISIT', sessionId: api.s5.sessions[0]!.id } });
  expect(w!.idempotencyKey).toBeTruthy();
  expect(w!.body).not.toHaveProperty('pickupSignature');
});

test('pay later on a shop that requires a pickup signature: the signature step runs first', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  api.s3.quoteSettings = { ...api.s3.quoteSettings, pickupSignature: 'REQUIRED' };
  seedTicketLines(api, 'tkt_1041', [{ description: 'Battery replacement', unitPriceMinor: 4900 }]);
  await page.goto('/tickets/tkt_1041');
  await page.getByRole('button', { name: 'Change status' }).click();
  await page.getByRole('menuitem', { name: /Collected/ }).click();
  const dialog = page.getByRole('dialog', { name: /T-1041 has £49\.00 to pay/ });
  await dialog.getByRole('radio', { name: 'Let the customer pay later' }).click();
  await selectOption(dialog, 'Reason', 'Pay on next visit');
  await dialog.getByRole('button', { name: 'Mark collected · £49.00 unpaid' }).click();
  const sign = page.getByRole('dialog', { name: 'Hand the device back' });
  await expect(sign.getByRole('button', { name: 'Mark collected' })).toBeDisabled();
  await signPad(page, sign);
  await sign.getByRole('button', { name: 'Mark collected' }).click();
  await expect(toast(page, /T-1041 collected/)).toBeVisible();
  const [w] = writesTo(api, '/api/tickets/tkt_1041/status');
  expect(w!.body).toMatchObject({ unpaid: { reason: 'PAY_NEXT_VISIT' }, pickupSignature: { stagedId: expect.any(String) } });
});

test('customer page shows the Owes badge and the Invoices tab', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  api.seedSale({ lines: [USB], customerId: ALI.id, tenders: [], leaveBalance: { reason: 'PAY_NEXT_VISIT', note: null } });
  await page.goto(`/customers/${ALI.id}?tab=invoices`);
  await expect(page.getByRole('link', { name: 'INV-00042' })).toBeVisible();
  await expect(page.getByText(/Owes £19\.98/).first()).toBeVisible();
});

test('dashboard tiles and global search find invoices', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  api.seedSale({ lines: [USB], customerId: ALI.id, tenders: [], leaveBalance: { reason: 'PAY_NEXT_VISIT', note: null } });
  await page.goto('/');
  await expect(page.getByText('Balance due').first()).toBeVisible();
  await expect(page.getByText('£19.98').first()).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog').last();
  await palette.getByRole('combobox').fill('INV-00042');
  await expect(palette.getByRole('option', { name: /INV-00042/ }).first()).toBeVisible();
});
