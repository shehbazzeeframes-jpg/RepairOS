import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { StockMovement, type WarrantyLine } from '@repairos/contracts';
import { ME_WITH_SHOP, toast } from './support/mock-api';
import { mockSprint5 } from './support/sprint5';

/** Sprint 5 web-only touchpoints: warranty (§15), ready-row checkout (§8.7), movement links, timeline, print log. */

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(r.violations).toEqual([]);
}

const line = (over: Partial<WarrantyLine>): WarrantyLine => ({
  invoiceLineId: 'inl_1',
  ticketItemId: null,
  invoiceNumberDisplay: 'INV-00031',
  ticketNumberLabel: 'T-1030',
  description: 'Screen replacement',
  priceMinor: 12900,
  status: 'ACTIVE',
  endsOn: '2027-03-12',
  daysLeft: 78,
  basedOnCollection: false,
  ...over,
});

test('ready-for-pickup rows offer Check out on the POS', async ({ page }) => {
  await mockSprint5(page, { me: ME_WITH_SHOP });
  await page.goto('/tickets?view=ready');
  await page.getByRole('button', { name: 'Actions for T-1041' }).click();
  const item = page.getByRole('menuitem', { name: /Check out/ });
  await expect(item).toBeVisible();
  await item.click();
  await expect(page).toHaveURL(/\/sales\?ticket=tkt_1041/);
});

test('warranty check-in shows "Covered by" with the original lines', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const i = api.tickets.findIndex((t) => t.id === 'tkt_1030');
  api.tickets[i] = { ...api.tickets[i]!, warranty: [line({}), line({ invoiceLineId: 'inl_2', description: 'Battery', status: 'EXPIRED', endsOn: '2026-01-03', daysLeft: null })] };
  await page.goto('/tickets/new?warrantyOf=tkt_1030');
  const card = page.getByRole('region', { name: 'Covered by T-1030' });
  await expect(card).toBeVisible();
  await expect(card.getByText('Screen replacement · INV-00031')).toBeVisible();
  await expect(card.getByText('Battery · INV-00031')).toBeVisible();
  await axe(page);
});

test('warranty check-in: all expired warns but never blocks', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const i = api.tickets.findIndex((t) => t.id === 'tkt_1030');
  api.tickets[i] = { ...api.tickets[i]!, warranty: [line({ status: 'EXPIRED', endsOn: '2026-01-03', daysLeft: null })] };
  await page.goto('/tickets/new?warrantyOf=tkt_1030');
  await expect(page.getByText(/Warranty ended .*You can still create it\./)).toBeVisible();
});

test('a warranty ticket adds a free repair from the quote panel', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const i = api.tickets.findIndex((t) => t.id === 'tkt_1042');
  api.tickets[i] = {
    ...api.tickets[i]!,
    warrantyOf: { id: 'tkt_1030', number: 1030, numberLabel: 'T-1030', coveredLines: [line({}), line({ invoiceLineId: 'inl_2', description: 'Battery', status: 'EXPIRED', endsOn: '2026-01-03', daysLeft: null })] },
  };
  await page.goto('/tickets/tkt_1042');
  await page.getByRole('button', { name: 'Add warranty repair' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add warranty repair' });
  await expect(dialog.getByRole('radio', { name: /Screen replacement · £129\.00/ })).toBeChecked();
  await expect(dialog.getByText(/Not covered: adding it free is your choice/)).toBeVisible();
  await axe(page);
  await dialog.getByRole('button', { name: 'Add free repair' }).click();
  await expect(toast(page, 'Screen replacement added at no charge')).toBeVisible();
  expect(api.s3.itemWrites.at(-1)?.body).toMatchObject({ fromInvoiceLineId: 'inl_1' });
  await expect(page.getByRole('table', { name: 'Quote items' }).getByText('Screen replacement', { exact: true })).toBeVisible();
});

test('customer devices list their covered work; expired repairs fold away', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const ali = api.customers[0]!;
  const dev = api.devices.find((d) => d.customerId === ali.id)!;
  api.s5.deviceWarranty[dev.id] = [line({}), line({ invoiceLineId: 'inl_2', description: 'Battery', status: 'EXPIRED', endsOn: '2026-01-03', daysLeft: null })];
  await page.goto(`/customers/${ali.id}?tab=devices`);
  await expect(page.getByText('Screen replacement · INV-00031')).toBeVisible();
  await page.getByRole('button', { name: '1 earlier repair out of warranty' }).click();
  await expect(page.getByText('Battery · INV-00031')).toBeVisible();
});

test('stock movements from a sale and a refund link to the invoice and credit note', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const p = api.s4.products[0]!;
  const base = {
    product: { id: p.id, name: p.name, sku: p.sku },
    onHandAfter: 3,
    unitCostMinor: null,
    valueMinor: null,
    avgCostAfterMinor: null,
    reason: null,
    note: null,
    createdBy: { userId: 'usr_1', name: 'Sara', active: true },
    createdAt: new Date().toISOString(),
  };
  const ref = { ticket: null, ticketItemId: null, purchaseOrder: null, receiptNumber: null, stockCount: null, importBatchId: null };
  api.s4.movements.unshift(
    StockMovement.parse({ ...base, id: 'mv_sale', kind: 'SALE', quantity: -1, ref: { ...ref, type: 'invoice', label: 'INV-00042', invoice: { id: 'inv_42', numberDisplay: 'INV-00042' } } }),
    StockMovement.parse({ ...base, id: 'mv_ret', kind: 'SALE_RETURN', quantity: 1, ref: { ...ref, type: 'credit_note', label: 'CN-00007', creditNote: { id: 'ref_7', numberDisplay: 'CN-00007' } } }),
  );
  await page.goto('/inventory/movements');
  await expect(page.getByRole('link', { name: 'INV-00042' })).toHaveAttribute('href', '/sales/invoices/inv_42');
  await expect(page.getByRole('link', { name: 'CN-00007' })).toHaveAttribute('href', '/sales/credit-notes/ref_7');
});

test('opening a print view records a print, so the next open says COPY', async ({ page }) => {
  const api = await mockSprint5(page, { me: ME_WITH_SHOP });
  const inv = api.seedSale({ lines: [{ kind: 'PRODUCT', productId: 'prd_usbc', quantity: 1 }], tenders: [{ method: 'CASH', amountMinor: 999, tenderedMinor: 999 }] });
  await page.goto(`/print/invoices/${inv.id}?format=THERMAL_80`);
  await expect(page.frameLocator('iframe').getByText(inv.numberDisplay).first()).toBeVisible();
  await expect(page.getByText('Reprint: prints COPY')).toHaveCount(0);
  await expect.poll(() => api.s5.writes.filter((w) => w.path === `/api/invoices/${inv.id}/print-log`).length).toBe(1);
  expect(api.s5.writes.find((w) => w.path === `/api/invoices/${inv.id}/print-log`)!.body).toEqual({ format: 'THERMAL_80', copies: 1 });
  await page.reload();
  await expect(page.getByText('Reprint: prints COPY')).toBeVisible();
  await expect(page.frameLocator('iframe').getByText('COPY').first()).toBeVisible();
});
