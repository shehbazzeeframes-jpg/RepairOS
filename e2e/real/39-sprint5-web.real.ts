import { expect, test, type Page } from '@playwright/test';
import { SEED, apiAs, signInContext, toast } from './support/stack';
import { call, ok, type Json } from './support/sprint2';
import { getProduct, onHand, shop4 } from './support/sprint4';
import { addItem, bar, key, mainRegister, openRegisterApi, readyTicket, stockedItem } from './support/sprint5';
import { selectOption } from '../tests/support/select';

/**
 * Sprint 5 web on the real stack (frontend reconciliation): open register → cash sale with change → split sale →
 * ticket checkout with a deposit → refund with restock → void → pay-later collect → close with a variance, for the
 * owner and the front desk, plus UK and PK print checks on the seeded shops. No page.route mocks.
 *
 * One fresh GB shop (owner, manager, front desk, technician) is shared by the serial flow; the print checks use the
 * seeded Camden (UK) and Lahore (PK) shops, which have an open session from the seed.
 *
 * How to run: as docs/qa/sprint3.md "How to run" with DBs `repairos_s5web` / `_test` / `_shadow`, API on 4981, web on
 * 3981 (`NEXT_DIST_DIR=.next-real`), Redis db 7: `REAL_BASE_URL=http://localhost:3981 pnpm --filter @repairos/e2e
 * test:real -- real/39`.
 */

test.describe.configure({ mode: 'serial' });

let s: Awaited<ReturnType<typeof shop4>>;
const run = Date.now().toString(36).slice(-5);
const CABLE = `QA cable ${run}`;
const CASE = `QA case ${run}`;
let cableId = '';
let cashInvoice: Json = {};

async function openAs(page: Page, email: string, path: string) {
  await signInContext(page, email);
  await page.goto(path);
}

async function takePayment(page: Page) {
  await page.getByRole('button', { name: 'Take payment' }).click();
  return page.getByRole('dialog', { name: 'Take payment' });
}

test.beforeAll(async () => {
  s = await shop4('GB', 'S5W');
  cableId = (await stockedItem(s.owner.ctx, 'GBP', CABLE, 999, 5)).id;
  await stockedItem(s.owner.ctx, 'GBP', CASE, 2500, 5);
});

test('S5W-01 owner opens the register from the POS with a counted float', async ({ page }) => {
  await openAs(page, s.owner.email, '/sales');
  await expect(page.getByRole('heading', { level: 1, name: 'Sales' })).toBeVisible();
  await bar(page).getByRole('button', { name: 'Open register' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open Main register' });
  await dialog.getByRole('textbox', { name: 'Opening float' }).fill('100.00');
  await dialog.getByRole('button', { name: 'Open register' }).click();
  await expect(dialog).toBeHidden();
  await expect(bar(page).getByText(/Open/).first()).toBeVisible();
  await expect.poll(async () => (await mainRegister(s.owner.ctx)).openSession?.id ?? null).not.toBeNull();
  const reg = await mainRegister(s.owner.ctx);
  const session = await ok(s.owner.ctx, 'GET', `/api/register-sessions/${reg.openSession.id}`);
  expect(session.openingFloatMinor).toBe(10000);
});

test('S5W-02 front desk: cash sale with change, stock goes down', async ({ page }) => {
  const before = await onHand(s.owner.ctx, cableId);
  await openAs(page, s.fd.email, '/sales');
  await addItem(page, CABLE);
  const pay = await takePayment(page);
  await pay.getByRole('textbox', { name: 'Cash received' }).fill('20');
  await expect(pay.getByText('Change £10.01')).toBeVisible();
  await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  await pay.getByRole('button', { name: 'Complete sale · change £10.01' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Give change: £10.01' })).toBeVisible();
  await expect(page.getByText('INV-00001 · £9.99 · Cash', { exact: true })).toBeVisible();
  const list = await ok(s.owner.ctx, 'GET', '/api/invoices?q=INV-00001');
  cashInvoice = (list.items as Json[])[0]!;
  expect(cashInvoice.totalMinor).toBe(999);
  expect(await onHand(s.owner.ctx, cableId)).toBe((before ?? 0) - 1);
});

test('S5W-03 owner: split cash + card sale', async ({ page }) => {
  await openAs(page, s.owner.email, '/sales');
  await addItem(page, CASE);
  const pay = await takePayment(page);
  await pay.getByRole('textbox', { name: 'Cash received' }).fill('10');
  await pay.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  await pay.getByRole('radio', { name: 'Card' }).click();
  await expect(pay.getByRole('textbox', { name: 'Amount' })).toHaveValue('15.00');
  await pay.getByRole('textbox', { name: 'Last 4 digits' }).fill('4242');
  await pay.getByRole('button', { name: /Add card payment/ }).click();
  await pay.getByRole('button', { name: 'Complete sale' }).click();
  // API gap: invoice detail payments have no ORDER BY, so the summary may say "Card …4242 + Cash".
  await expect(page.getByText(/^INV-00002 · £25\.00 · (Cash \+ Card …4242|Card …4242 \+ Cash)$/)).toBeVisible();
  const inv = ((await ok(s.owner.ctx, 'GET', '/api/invoices?q=INV-00002')).items as Json[])[0]!;
  const detail = await ok(s.owner.ctx, 'GET', `/api/invoices/${inv.id}`);
  expect((detail.payments as Json[]).map((p) => `${p.method}:${p.amountMinor}`).sort()).toEqual(['CARD:1500', 'CASH:1000']);
});

test('S5W-04 front desk: deposit on a ready ticket, then check out from the list and collect', async ({ page }) => {
  const t = await readyTicket(s, 'GBP', `Screen fit ${run}`, 8900);
  await openAs(page, s.fd.email, `/tickets/${t.id}`);
  await page.getByRole('button', { name: 'Take deposit' }).first().click();
  const dep = page.getByRole('dialog', { name: `Take deposit · ${t.numberLabel}` });
  await dep.getByRole('textbox', { name: 'Cash received' }).fill('40');
  await dep.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  await expect(dep.getByRole('heading', { name: 'Deposit taken · £40.00 cash' })).toBeVisible();
  await dep.getByRole('button', { name: 'Done' }).click();

  await page.goto('/tickets?view=ready');
  await page.getByRole('button', { name: `Actions for ${t.numberLabel}` }).click();
  await page.getByRole('menuitem', { name: /Check out/ }).click();
  await expect(page).toHaveURL(new RegExp(`/sales\\?ticket=${t.id}`));
  await expect(page.getByText(`Screen fit ${run}`)).toBeVisible();
  const pay = await takePayment(page);
  await expect(pay.getByRole('checkbox', { name: new RegExp(`${t.numberLabel} .* collected now`) })).toBeChecked();
  await pay.getByRole('radio', { name: 'Card' }).click();
  await expect(pay.getByRole('textbox', { name: 'Amount' })).toHaveValue('49.00');
  await pay.getByRole('button', { name: /Add card payment/ }).click();
  await pay.getByRole('button', { name: 'Complete sale' }).click();
  await expect(page.getByText(`${t.numberLabel} marked as collected`, { exact: true })).toBeVisible();
  const after = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(after.status.systemRole).toBe('COLLECTED');
  expect(after.payment.state).toBe('PAID');
});

test('S5W-05 owner: refund the cable to cash with restock, stock comes back', async ({ page }) => {
  const before = (await onHand(s.owner.ctx, cableId)) ?? 0;
  await openAs(page, s.owner.email, `/sales/invoices/${cashInvoice.id}`);
  await page.getByRole('button', { name: 'Refund' }).first().click();
  const wizard = page.getByRole('dialog', { name: 'Refund' });
  await wizard.getByRole('spinbutton', { name: `Refund quantity of ${CABLE}` }).fill('1');
  await expect(wizard.getByRole("checkbox", { name: `Return ${CABLE} to stock` })).toBeChecked();
  await selectOption(wizard, 'Reason', 'Faulty');
  await wizard.getByRole('button', { name: 'Next: money back' }).click();
  await wizard.getByRole('button', { name: 'Refund £9.99' }).click();
  await expect(wizard.getByRole('heading', { name: /Refund issued · CN-00001/ })).toBeVisible();
  expect(await onHand(s.owner.ctx, cableId)).toBe(before + 1);
  const p = await getProduct(s.owner.ctx, cableId);
  expect(p.id).toBe(cableId);
});

test('S5W-06 owner: void a fresh sale from the More menu', async ({ page }) => {
  const session = await openRegisterApi(s.owner.ctx);
  const preview = await ok(s.owner.ctx, 'POST', '/api/sales/preview', { ticketIds: [], lines: [{ kind: 'PRODUCT', productId: cableId, quantity: 1 }] });
  const sale = await ok(
    s.owner.ctx,
    'POST',
    '/api/sales/checkout',
    { sessionId: session.id, ticketIds: [], lines: [{ kind: 'PRODUCT', productId: cableId, quantity: 1 }], customerId: null, expectedTotalMinor: preview.expectedTotalMinor, ticketItemsVersions: {}, tenders: [{ method: 'CASH', amountMinor: 999, tenderedMinor: 999 }], email: { send: false, to: null } },
    key(),
  );
  const inv = sale.invoice as Json;
  await openAs(page, s.owner.email, `/sales/invoices/${inv.id}`);
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: /Void/ }).click();
  const dialog = page.getByRole('dialog', { name: `Void ${inv.numberDisplay}?` });
  await dialog.getByRole('radio', { name: 'Wrong items' }).click();
  await dialog.getByRole('button', { name: 'Void invoice' }).click();
  await expect(page.getByText(`${inv.numberDisplay} voided`).first()).toBeVisible();
  expect((await ok(s.owner.ctx, 'GET', `/api/invoices/${inv.id}`)).status).toBe('VOID');
});

test('S5W-07 manager: pay-later collect on a ready ticket with a balance', async ({ page }) => {
  const t = await readyTicket(s, 'GBP', `Battery fit ${run}`, 4900);
  await openAs(page, s.manager.email, `/tickets/${t.id}`);
  await page.getByRole('button', { name: 'Change status' }).click();
  await page.getByRole('menuitem', { name: /Collected/ }).click();
  const dialog = page.getByRole('dialog', { name: new RegExp(`${t.numberLabel} has £49\\.00 to pay`) });
  await dialog.getByRole('radio', { name: 'Let the customer pay later' }).click();
  await selectOption(dialog, 'Reason', 'Pay on next visit');
  await dialog.getByRole('button', { name: 'Mark collected · £49.00 unpaid' }).click();
  await expect(toast(page, new RegExp(`${t.numberLabel} collected`))).toBeVisible();
  const after = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(after.status.systemRole).toBe('COLLECTED');
  expect(after.payment.state).toBe('BALANCE_DUE');
  expect(after.payment.invoice.balanceDueMinor).toBe(4900);
});

test('S5W-08 front desk closes blind with a variance and a note', async ({ page }) => {
  const reg = await mainRegister(s.owner.ctx);
  const sid = reg.openSession.id as string;
  const check = await call(s.owner.ctx, 'GET', `/api/register-sessions/${sid}`);
  expect(check.status).toBe(200);
  await openAs(page, s.fd.email, '/sales');
  await bar(page).getByRole('button', { name: 'Register actions' }).click();
  await page.getByRole('menuitem', { name: 'Close register…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Close Main register' });
  await expect(dialog.getByText('Count the cash in the drawer, then check it.')).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Counted cash' }).fill('50.00');
  await dialog.getByRole('button', { name: 'Check count' }).click();
  await expect(dialog.getByText(/short/).first()).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Note' }).fill('Paid the window cleaner, no receipt');
  await dialog.getByRole('button', { name: 'Close register' }).click();
  await expect(dialog.getByRole('heading', { name: 'Main register closed' })).toBeVisible();
  const closed = await ok(s.owner.ctx, 'GET', `/api/register-sessions/${sid}`);
  expect(closed.status).toBe('CLOSED');
  expect(closed.countedCashMinor).toBe(5000);
  expect(closed.overShortMinor).toBeLessThan(0);
  expect(closed.closeNote).toBe('Paid the window cleaner, no receipt');
});

/** A seeded shop's open session, a one-line cash sale via the API, then the print view. */
async function printCheck(page: Page, email: string, cur: 'GBP' | 'PKR', taxIds: Json, expectTitle: string, expectTax: RegExp) {
  const ctx = await apiAs(email);
  // The market's tax registration decides the title (E14): VAT number (GB), STRN (PK).
  const ps = await ok(ctx, 'GET', '/api/shop/print-settings');
  await ok(ctx, 'PATCH', '/api/shop/print-settings', { version: ps.version, ...taxIds });
  const session = await openRegisterApi(ctx);
  const p = await stockedItem(ctx, cur, `QA print ${cur} ${run}`, cur === 'PKR' ? 250000 : 1999, 3);
  const lines = [{ kind: 'PRODUCT', productId: p.id, quantity: 1 }];
  const preview = await ok(ctx, 'POST', '/api/sales/preview', { ticketIds: [], lines });
  const amount = preview.totals.amountToPayMinor as number;
  const sale = await ok(
    ctx,
    'POST',
    '/api/sales/checkout',
    { sessionId: session.id, ticketIds: [], lines, customerId: null, expectedTotalMinor: preview.expectedTotalMinor, ticketItemsVersions: {}, tenders: [{ method: 'CASH', amountMinor: amount, tenderedMinor: amount }], email: { send: false, to: null } },
    key(),
  );
  const inv = sale.invoice as Json;
  await openAs(page, email, `/print/invoices/${inv.id}?format=FULL_PAGE`);
  const frame = page.frameLocator('iframe');
  await expect(frame.getByText(inv.numberDisplay).first()).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: expectTitle, exact: true })).toBeVisible();
  await expect(frame.getByText(expectTitle, { exact: false }).first()).toBeVisible();
  await expect(frame.getByText(expectTax).first()).toBeVisible();
  await expect(page.getByText('Reprint: prints COPY')).toHaveCount(0);
  // The first open recorded a print (E30): opening it again says COPY.
  await expect.poll(async () => (await call(ctx, 'GET', `/api/invoices/${inv.id}/print-data?paper=FULL_PAGE`)).body.copy).toBe(true);
  await page.reload();
  await expect(page.getByText('Reprint: prints COPY')).toBeVisible();
}

test('S5W-09 UK print: VAT invoice with the VAT breakdown; reprint says COPY', async ({ page }) => {
  await printCheck(page, 'owner.uk@demo.test', 'GBP', { vatNumber: 'GB123456789' }, 'VAT invoice', /VAT/);
});

test('S5W-10 PK print: sales tax invoice with GST; reprint says COPY', async ({ page }) => {
  await printCheck(page, SEED.pkOwner, 'PKR', { ntn: '1234567', strn: '1234567890123' }, 'Sales tax invoice', /GST|sales tax/i);
});
