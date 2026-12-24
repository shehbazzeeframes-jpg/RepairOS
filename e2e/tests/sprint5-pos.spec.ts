import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { CheckoutInput } from '@repairos/contracts';
import { meAs } from './support/fixtures';
import { ME_WITH_SHOP } from './support/mock-api';
import { signPad } from './support/signature';
import { mockSprint5, newSprint5World, seedTicketLines } from './support/sprint5';

/** Sprint 5 POS, payment and sale complete against the mocked API (spec sprint5 §5–§7). */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

async function addItem(page: Page, query: string, option: string | RegExp) {
  const search = page.getByRole('combobox', { name: 'Scan or search products and services' });
  await search.fill(query);
  await page.getByRole('option', { name: option }).first().click();
}

const checkouts = (api: Awaited<ReturnType<typeof mockSprint5>>) => api.s5.writes.filter((w) => w.path === '/api/sales/checkout');

test('keyboard-only cash sale: scan, mod+Enter, Enter, Enter, N', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  await page.goto('/sales');
  await expect(page.getByRole('heading', { level: 1, name: 'Sales' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Register' }).getByText('Front counter')).toBeVisible();
  await addItem(page, 'USB', /USB-C cable 1 m/);
  const cart = page.getByRole('table', { name: 'Items in this sale' });
  await expect(cart.getByText('USB-C cable 1 m', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Sale summary' }).getByText('£9.99').first()).toBeVisible();
  await axe(page);

  await page.keyboard.press('ControlOrMeta+Enter');
  const pay = page.getByRole('dialog', { name: 'Take payment' });
  await expect(pay.getByRole('textbox', { name: 'Cash received' })).toBeFocused();
  await axe(page);
  await page.keyboard.press('Enter');
  await expect(pay.getByRole('button', { name: 'Complete sale' })).toBeFocused();
  await page.keyboard.press('Enter');

  const done = page.getByRole('dialog').filter({ hasText: 'Sale complete' });
  await expect(done.getByText('INV-00042 · £9.99 · Cash', { exact: true })).toBeVisible();
  await expect(done.getByRole('button', { name: 'New sale' })).toBeFocused();
  const [w] = checkouts(api);
  expect(checkouts(api)).toHaveLength(1);
  expect(w!.idempotencyKey).toMatch(UUID_V4);
  const body = CheckoutInput.parse(w!.body);
  expect(body.tenders).toEqual([{ method: 'CASH', amountMinor: 999, tenderedMinor: 999 }]);
  expect(body.lines).toEqual([{ kind: 'PRODUCT', productId: 'prd_usbc', quantity: 1 }]);
  expect(body.expectedTotalMinor).toBe(999);

  await page.keyboard.press('n');
  await expect(done).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Scan an item or search to start a sale' })).toBeVisible();
});

test('cash change and a split cash + card payment', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  await page.goto('/sales');
  await addItem(page, 'iPhone 13', /iPhone 13 screen/);
  await page.getByRole('button', { name: 'Take payment' }).click();
  const pay = page.getByRole('dialog', { name: 'Take payment' });
  // Part in cash
  await pay.getByRole('textbox', { name: 'Cash received' }).fill('50');
  await expect(pay.getByText('Pays £50.00 of £129.00')).toBeVisible();
  await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  await expect(pay.getByRole('region', { name: 'Payment summary' }).getByText('£79.00')).toBeVisible();
  // The rest on card
  await pay.getByRole('radio', { name: 'Card' }).click();
  await expect(pay.getByRole('textbox', { name: 'Amount' })).toHaveValue('79.00');
  await pay.getByRole('textbox', { name: 'Last 4 digits' }).fill('4242');
  await pay.getByRole('button', { name: /Add card payment/ }).click();
  await expect(pay.getByRole('list', { name: 'Payments added' }).getByRole('listitem')).toHaveCount(2);
  await pay.getByRole('button', { name: 'Complete sale' }).click();
  await expect(page.getByText('INV-00042 · £129.00 · Cash + Card …4242', { exact: true })).toBeVisible();
  const body = CheckoutInput.parse(checkouts(api)[0]!.body);
  expect(body.tenders).toEqual([
    { method: 'CASH', amountMinor: 5000, tenderedMinor: 5000 },
    { method: 'CARD', amountMinor: 7900, cardLast4: '4242', reference: null },
  ]);
});

test('cash over the total shows the change to give', async ({ page }) => {
  await mockSprint5(page, { me: ME_WITH_SHOP });
  await page.goto('/sales');
  await addItem(page, 'USB', /USB-C cable 1 m/);
  await page.getByRole('button', { name: 'Take payment' }).click();
  const pay = page.getByRole('dialog', { name: 'Take payment' });
  await pay.getByRole('textbox', { name: 'Cash received' }).fill('20');
  await expect(pay.getByText('Change £10.01')).toBeVisible();
  await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  await expect(pay.getByRole('button', { name: 'Complete sale · change £10.01' })).toBeVisible();
  await pay.getByRole('button', { name: 'Complete sale · change £10.01' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Give change: £10.01' })).toBeVisible();
});

test('a lost response is retried with the same Idempotency-Key and makes one invoice', async ({ page }) => {
  const world = newSprint5World();
  world.dropCheckoutResponses = 1;
  const api = await mockSprint5(page, { me: ME_WITH_SHOP, world });
  await page.goto('/sales');
  await addItem(page, 'USB', /USB-C cable 1 m/);
  await page.getByRole('button', { name: 'Take payment' }).click();
  const pay = page.getByRole('dialog', { name: 'Take payment' });
  await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  // Double click on Complete: still one request in flight.
  await pay.getByRole('button', { name: 'Complete sale' }).dblclick();
  await expect(page.getByText('INV-00042 · £9.99 · Cash', { exact: true })).toBeVisible({ timeout: 15_000 });
  const sent = checkouts(api);
  expect(sent.length).toBeGreaterThanOrEqual(2);
  expect(new Set(sent.map((w) => w.idempotencyKey)).size).toBe(1);
  expect(api.s5.invoices).toHaveLength(1);
});

test('a ready ticket checks out with its deposit and is marked collected', async ({ page }) => {
  const world = newSprint5World();
  const api = await mockSprint5(page, { me: ME_WITH_SHOP, world });
  seedTicketLines(api, 'tkt_1041', [{ description: 'Screen replacement', unitPriceMinor: 8900 }]);
  await page.goto('/sales?ticket=tkt_1041');
  await expect(page.getByText(/T-1041/).first()).toBeVisible();
  await expect(page.getByText('Screen replacement')).toBeVisible();
  await page.getByRole('button', { name: 'Take payment' }).click();
  const pay = page.getByRole('dialog', { name: 'Take payment' });
  await expect(pay.getByRole('checkbox', { name: /T-1041 .* collected now/ })).toBeChecked();
  await pay.getByRole('radio', { name: 'Card' }).click();
  await pay.getByRole('button', { name: /Add card payment/ }).click();
  await pay.getByRole('button', { name: 'Complete sale' }).click();
  await expect(page.getByText('T-1041 marked as collected')).toBeVisible();
  const body = CheckoutInput.parse(checkouts(api)[0]!.body);
  expect(body.ticketIds).toEqual(['tkt_1041']);
  expect(body.collect?.ticketIds).toEqual(['tkt_1041']);
  expect(Object.keys(body.ticketItemsVersions)).toEqual(['tkt_1041']);
  expect(api.tickets.find((t) => t.id === 'tkt_1041')?.status.category).toBe('CLOSED');
});

test('checkout of a ticket that needs a pickup signature: the customer signs in the payment dialog, the sale collects it', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  api.s3.quoteSettings = { ...api.s3.quoteSettings, pickupSignature: 'REQUIRED' };
  seedTicketLines(api, 'tkt_1041', [{ description: 'Screen replacement', unitPriceMinor: 8900 }]);
  await page.goto('/sales?ticket=tkt_1041');
  await expect(page.getByText('Screen replacement')).toBeVisible();
  await page.getByRole('button', { name: 'Take payment' }).click();
  const pay = page.getByRole('dialog', { name: 'Take payment' });
  const box = pay.getByRole('checkbox', { name: /T-1041 .* collected now/ });
  await expect(box).toBeEnabled();
  await expect(box).toBeChecked();
  await expect(pay.getByText('The customer signs for it when you complete the sale.')).toBeVisible();
  await pay.getByRole('radio', { name: 'Card' }).click();
  await pay.getByRole('button', { name: /Add card payment/ }).click();
  await pay.getByRole('button', { name: 'Complete sale' }).click();
  // The collect step: Sprint 3's signature pad; nothing is sent before the customer signs.
  const sign = page.getByRole('dialog', { name: 'Hand the device back' });
  await expect(sign.getByText('Hand back T-1041')).toBeVisible();
  await expect(sign.getByRole('button', { name: 'Sign and complete' })).toBeDisabled();
  expect(checkouts(api)).toHaveLength(0);
  await signPad(page, sign);
  await sign.getByRole('button', { name: 'Sign and complete' }).click();
  await expect(page.getByRole('heading', { name: 'Sale complete' })).toBeVisible();
  await expect(page.getByText('T-1041 marked as collected', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Hand back/ })).toHaveCount(0);
  const body = CheckoutInput.parse(checkouts(api)[0]!.body);
  expect(body.collect).toMatchObject({ ticketIds: ['tkt_1041'], pickupSignature: { stagedId: expect.any(String), termsVersionId: expect.any(String), signerName: expect.any(String) } });
  expect(api.state.calls.some((c) => c.method === 'POST' && c.path === '/api/tickets/tkt_1041/status')).toBe(false);
  expect(api.tickets.find((t) => t.id === 'tkt_1041')?.status.category).toBe('CLOSED');
});

test('pickup signature REQUIRED, ticket unticked: no signature step, the ticket stays Ready (Paid)', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  api.s3.quoteSettings = { ...api.s3.quoteSettings, pickupSignature: 'REQUIRED' };
  seedTicketLines(api, 'tkt_1041', [{ description: 'Screen replacement', unitPriceMinor: 8900 }]);
  await page.goto('/sales?ticket=tkt_1041');
  await expect(page.getByText('Screen replacement')).toBeVisible();
  await page.getByRole('button', { name: 'Take payment' }).click();
  const pay = page.getByRole('dialog', { name: 'Take payment' });
  await pay.getByRole('checkbox', { name: /T-1041 .* collected now/ }).uncheck();
  await pay.getByRole('radio', { name: 'Card' }).click();
  await pay.getByRole('button', { name: /Add card payment/ }).click();
  await pay.getByRole('button', { name: 'Complete sale' }).click();
  await expect(page.getByRole('heading', { name: 'Sale complete' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Hand the device back' })).toHaveCount(0);
  const body = CheckoutInput.parse(checkouts(api)[0]!.body);
  expect(body.collect).toEqual({ ticketIds: [] });
  expect(api.tickets.find((t) => t.id === 'tkt_1041')?.status.category).not.toBe('CLOSED');
});

test('no open register: the payment dialog asks to open it first', async ({ page }) => {
  await mockSprint5(page, { me: ME_WITH_SHOP, world: newSprint5World({ open: false }) });
  await page.goto('/sales');
  await expect(page.getByRole('group', { name: 'Register' }).getByRole('button', { name: 'Open register' })).toBeVisible();
  await addItem(page, 'USB', /USB-C cable 1 m/);
  await page.getByRole('button', { name: 'Take payment' }).click();
  const pay = page.getByRole('dialog', { name: 'Take payment' });
  await expect(pay.getByText(/Open the register/).first()).toBeVisible();
  await expect(pay.getByRole('button', { name: /Complete/ })).toBeDisabled();
});

test('a technician has no Sales nav and no POS', async ({ page }) => {
  await mockSprint5(page, { me: meAs('TECHNICIAN') });
  await page.goto('/');
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Tickets' }).first()).toBeVisible();
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Sales' })).toHaveCount(0);
  await page.goto('/sales');
  await expect(page.getByRole('button', { name: 'Take payment' })).toHaveCount(0);
  await expect(page.getByText(/don.t have access|No access/i).first()).toBeVisible();
});
