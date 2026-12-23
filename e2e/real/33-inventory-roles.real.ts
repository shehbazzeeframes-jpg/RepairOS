import { expect, test, type Page } from '@playwright/test';
import { signInContext } from './support/stack';
import { call, checkIn, ok, type Json } from './support/sprint2';
import {
  addPart,
  costKeys,
  createPo,
  idem,
  mainText,
  money,
  moneyIn,
  orderPo,
  product,
  receive,
  shop4,
  shot4,
  supplier,
  uniq,
  type Shop4,
} from './support/sprint4';

/**
 * Sprint 4 §0 permissions on the real stack: the O/M/FD/T matrix for inventory and purchasing (API status per route),
 * FD receive-only (R1: no DRAFTs, no costs, no internal note, line cost used), cost stripping (C18) on every response
 * FD and T get, and the pages: tabs per role and no cost/amount text on FD/T screens (D8).
 */

test.describe.configure({ mode: 'serial' });

let S: Shop4;
let P: Json; // tracked part, opening stock 10 at cost 40.00
let SUP: Json;
let DRAFT: Json;
let ORDERED: Json;
let TICKET: Json;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  S = await shop4('US', 'S4Roles');
  const o = S.owner.ctx;
  SUP = await supplier(o, uniq('Roles supplier'), { email: 'orders@roles.test', phone: '(212) 555-0199' });
  P = await product(o, 'USD', { name: uniq('Role screen'), price: money(12900, 'USD'), cost: money(4000, 'USD'), openingStock: 10, reorderPoint: 2, reorderQty: 5, preferredSupplierId: SUP.id, barcode: `0${Date.now()}`.slice(0, 13) });
  DRAFT = await createPo(o, SUP.id, [{ productId: P.id, qtyOrdered: 3, unitCost: money(3900, 'USD') }], { internalNote: 'Ask about the 5% discount', supplierNote: 'Deliver to the back door' });
  const P2 = await product(o, 'USD', { name: uniq('Role battery'), price: money(4900, 'USD'), cost: money(1500, 'USD'), openingStock: 0 });
  ORDERED = await createPo(o, SUP.id, [{ productId: P2.id, qtyOrdered: 4, unitCost: money(1500, 'USD') }], { internalNote: 'Negotiated price' });
  ORDERED = await orderPo(o, ORDERED.id);
  TICKET = await checkIn(o);
  const add = await addPart(o, TICKET.id, P.id, 1);
  expect(add.status, JSON.stringify(add.body)).toBe(201);
});

type Role = 'O' | 'M' | 'FD' | 'T';
const ctxOf = (r: Role) => (r === 'O' ? S.owner.ctx : r === 'M' ? S.manager.ctx : r === 'FD' ? S.fd.ctx : S.tech.ctx);

test('ROLE4-01 route matrix: each role gets exactly the story §0 access (API status per route)', async () => {
  // Each probe is harmless when allowed (validation error 400 counts as "allowed past the permission guard").
  const probes: { name: string; allowed: Role[]; run: (r: Role) => Promise<number> }[] = [
    { name: 'GET products', allowed: ['O', 'M', 'FD', 'T'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/products')).status },
    { name: 'GET product', allowed: ['O', 'M', 'FD', 'T'], run: async (r) => (await call(ctxOf(r), 'GET', `/api/products/${P.id}`)).status },
    { name: 'GET lookup', allowed: ['O', 'M', 'FD', 'T'], run: async (r) => (await call(ctxOf(r), 'GET', `/api/products/lookup?code=${encodeURIComponent(P.sku)}`)).status },
    { name: 'GET summary', allowed: ['O', 'M', 'FD', 'T'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/inventory/summary')).status },
    { name: 'GET stock-movements', allowed: ['O', 'M', 'FD', 'T'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/stock-movements')).status },
    { name: 'POST labels print-data', allowed: ['O', 'M', 'FD', 'T'], run: async (r) => (await call(ctxOf(r), 'POST', '/api/products/labels/print-data', { items: [{ productId: P.id, quantity: 1 }] })).status },
    { name: 'GET suppliers?names=1', allowed: ['O', 'M', 'FD', 'T'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/suppliers?names=1')).status },
    { name: 'POST products', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', '/api/products', {})).status },
    { name: 'PATCH product', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'PATCH', `/api/products/${P.id}`, {})).status },
    { name: 'GET export.csv', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/products/export.csv')).status },
    { name: 'GET import-template.csv', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/products/import-template.csv')).status },
    { name: 'POST adjust', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', `/api/products/${P.id}/adjust`, {}, idem())).status },
    { name: 'POST manual receive', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', `/api/products/${P.id}/receive`, {}, idem())).status },
    { name: 'GET stock-counts', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/stock-counts')).status },
    { name: 'POST stock-counts', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', '/api/stock-counts', {})).status },
    { name: 'GET suppliers (full)', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/suppliers')).status },
    { name: 'GET supplier', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'GET', `/api/suppliers/${SUP.id}`)).status },
    { name: 'POST suppliers', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', '/api/suppliers', {})).status },
    { name: 'GET purchase-orders', allowed: ['O', 'M', 'FD'], run: async (r) => (await call(ctxOf(r), 'GET', '/api/purchase-orders')).status },
    { name: 'GET ordered PO', allowed: ['O', 'M', 'FD'], run: async (r) => (await call(ctxOf(r), 'GET', `/api/purchase-orders/${ORDERED.id}`)).status },
    { name: 'POST receipts (empty body)', allowed: ['O', 'M', 'FD'], run: async (r) => (await call(ctxOf(r), 'POST', `/api/purchase-orders/${ORDERED.id}/receipts`, {}, idem())).status },
    { name: 'POST purchase-orders', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', '/api/purchase-orders', {})).status },
    { name: 'PATCH PO', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'PATCH', `/api/purchase-orders/${ORDERED.id}`, {})).status },
    { name: 'POST PO order', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', `/api/purchase-orders/${DRAFT.id}/order`, {})).status },
    { name: 'POST PO cancel', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', `/api/purchase-orders/${DRAFT.id}/cancel`, {})).status },
    { name: 'POST PO close', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', `/api/purchase-orders/${ORDERED.id}/close`, {})).status },
    { name: 'GET PO print-data', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'GET', `/api/purchase-orders/${ORDERED.id}/print-data`)).status },
    { name: 'POST from-low-stock', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'POST', '/api/purchase-orders/from-low-stock', {})).status },
    { name: 'PATCH inventory-settings', allowed: ['O', 'M'], run: async (r) => (await call(ctxOf(r), 'PATCH', '/api/shop/inventory-settings', {})).status },
  ];
  const problems: string[] = [];
  for (const p of probes) {
    for (const r of ['O', 'M', 'FD', 'T'] as Role[]) {
      const status = await p.run(r);
      const allowed = p.allowed.includes(r);
      const okStatus = allowed ? status !== 403 && status !== 401 && status < 500 : status === 403;
      if (!okStatus) problems.push(`${p.name} as ${r}: ${status} (expected ${allowed ? 'allowed' : '403'})`);
    }
  }
  expect(problems).toEqual([]);
});

test('ROLE4-02 FD receives an ordered PO without costs; DRAFTs are invisible; the line cost is used (R1)', async () => {
  const fd = S.fd.ctx;
  // List never includes DRAFTs, whatever the filter; a DRAFT detail is 404.
  for (const status of ['open', 'all', 'DRAFT']) {
    const list = await ok(fd, 'GET', `/api/purchase-orders?status=${status}`);
    expect((list.items as Json[]).some((p) => p.status === 'DRAFT'), `status=${status}`).toBe(false);
    expect(costKeys(list), `list status=${status}`).toEqual([]);
  }
  expect((await call(fd, 'GET', `/api/purchase-orders/${DRAFT.id}`)).status).toBe(404);
  const draftReceipt = await call(fd, 'POST', `/api/purchase-orders/${DRAFT.id}/receipts`, { version: DRAFT.version, lines: [{ lineId: DRAFT.lines[0].id, quantity: 1 }] }, idem());
  expect([404, 409], JSON.stringify(draftReceipt.body)).toContain(draftReceipt.status);

  const po = await ok(fd, 'GET', `/api/purchase-orders/${ORDERED.id}`);
  expect(costKeys(po)).toEqual([]);
  expect('internalNote' in po, 'internal note hidden from receivers (G8)').toBe(false);
  expect(po.supplierName).toBe(SUP.name);
  expect(po.allowed).toMatchObject({ receive: true, edit: false, order: false, close: false, cancel: false, print: false });

  // FD tries to receive at a different unit cost: ignored, the line cost (15.00) sets the average.
  const pid = po.lines[0].product.id as string;
  const r = await receive(fd, ORDERED.id, { [pid]: 2 }, { unitCost: { [pid]: money(1, 'USD') } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(costKeys(r.body), 'receipt response for FD').toEqual([]);
  expect(r.body.purchaseOrder.status).toBe('PARTIALLY_RECEIVED');
  const asOwner = await ok(S.owner.ctx, 'GET', `/api/products/${pid}`);
  expect(asOwner.costMinor, 'FD cannot set the receipt cost').toBe(1500);
  expect(asOwner.stock.onHand).toBe(2);

  // Over-receive needs the same confirmation as for managers (G4), then works.
  const over = await receive(fd, ORDERED.id, { [pid]: 5 });
  expect(over.status, JSON.stringify(over.body)).toBe(409);
  const over2 = await receive(fd, ORDERED.id, { [pid]: 5 }, { confirmOver: true });
  expect(over2.status, JSON.stringify(over2.body)).toBe(201);
  expect(over2.body.purchaseOrder.status).toBe('RECEIVED');
  expect((await ok(S.owner.ctx, 'GET', `/api/products/${pid}`)).stock.onHand).toBe(7);
});

test('ROLE4-03 cost is absent (not null) from every response FD and T get; present for O/M', async () => {
  const productId = P.id as string;
  const tickets = TICKET.id as string;
  const reads = [
    '/api/products',
    `/api/products?stock=low`,
    `/api/products/${productId}`,
    `/api/products/lookup?code=${encodeURIComponent(P.sku)}`,
    `/api/products/${productId}/tickets`,
    '/api/inventory/summary',
    '/api/inventory/low-stock',
    '/api/stock-movements',
    `/api/stock-movements?productId=${productId}`,
    `/api/tickets/${tickets}`,
    `/api/tickets/${tickets}/items`,
    `/api/search?q=${encodeURIComponent(P.name)}`,
  ];
  const leaks: string[] = [];
  for (const r of ['FD', 'T'] as Role[]) {
    for (const path of reads) {
      const res = await call(ctxOf(r), 'GET', path);
      expect(res.status, `${r} ${path}: ${JSON.stringify(res.body).slice(0, 200)}`).toBe(200);
      for (const k of costKeys(res.body)) leaks.push(`${r} GET ${path}: ${k}`);
    }
    // Write responses too: a ticket part add and the label print data.
    const t = await checkIn(ctxOf(r === 'FD' ? 'FD' : 'O'));
    const add = await addPart(ctxOf(r), t.id, productId, 1);
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    for (const k of costKeys(add.body)) leaks.push(`${r} POST items: ${k}`);
    const labels = await call(ctxOf(r), 'POST', '/api/products/labels/print-data', { items: [{ productId, quantity: 1 }] });
    for (const k of costKeys(labels.body)) leaks.push(`${r} labels: ${k}`);
    // Movement CSV export: no cost columns.
    const csv = await ctxOf(r).get('/api/stock-movements/export.csv');
    expect(csv.status()).toBe(200);
    const header = (await csv.text()).replace(/^\uFEFF/, '').split(/\r?\n/)[0]!;
    if (/cost|value/i.test(header)) leaks.push(`${r} movements CSV header: ${header}`);
  }
  expect(leaks).toEqual([]);

  // Owner / manager do see cost.
  for (const r of ['O', 'M'] as Role[]) {
    const d = await ok(ctxOf(r), 'GET', `/api/products/${productId}`);
    expect(d.costMinor, `${r} average cost`).toBe(4000);
    const items = await ok(ctxOf(r), 'GET', `/api/tickets/${tickets}/items`);
    expect(costKeys(items).length, `${r} sees line cost / margin`).toBeGreaterThan(0);
    const csv = await (await ctxOf(r).get('/api/stock-movements/export.csv')).text();
    expect(csv.replace(/^\uFEFF/, '').split(/\r?\n/)[0]).toMatch(/unit_cost.*value/);
  }
});

async function tabsOf(page: Page): Promise<string[]> {
  const list = page.getByRole('navigation', { name: 'Inventory' });
  await expect(list).toBeVisible();
  return (await list.getByRole('link').allInnerTexts()).map((t) => t.replace(/\s+\d+$/, '').trim());
}

test('ROLE4-04 pages: tabs per role; FD/T see no cost on product, PO, receive and ticket pages (D8)', async ({ browser }) => {
  test.setTimeout(180_000);
  const expectTabs: Record<Role, string[]> = {
    O: ['Products', 'Purchase orders', 'Suppliers', 'Stock take', 'Movements'],
    M: ['Products', 'Purchase orders', 'Suppliers', 'Stock take', 'Movements'],
    FD: ['Products', 'Purchase orders', 'Movements'],
    T: ['Products', 'Movements'],
  };
  const emails: Record<Role, string> = { O: S.owner.email, M: S.manager.email, FD: S.fd.email, T: S.tech.email };
  // A fresh ordered PO for the receive page.
  const P3 = await product(S.owner.ctx, 'USD', { name: uniq('Role cable'), kind: 'ACCESSORY', price: money(999, 'USD'), cost: money(250, 'USD'), openingStock: 0 });
  let po = await createPo(S.owner.ctx, SUP.id, [{ productId: P3.id, qtyOrdered: 6, unitCost: money(250, 'USD') }]);
  po = await orderPo(S.owner.ctx, po.id);
  const problems: string[] = [];
  for (const r of ['O', 'M', 'FD', 'T'] as Role[]) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await signInContext(page, emails[r]);
    await page.goto('/inventory/products');
    await expect(page.getByRole('heading', { level: 1, name: 'Inventory' })).toBeVisible();
    const tabs = await tabsOf(page);
    if (JSON.stringify(tabs) !== JSON.stringify(expectTabs[r])) problems.push(`${r} tabs: ${tabs.join(', ')}`);
    await expect(page.getByRole('link', { name: P.name }).first()).toBeVisible();
    const listText = await mainText(page);
    if (r === 'FD' || r === 'T') {
      if (/Average cost|Stock value|Inventory value|Value/.test(listText)) problems.push(`${r} product list shows cost wording`);
    }
    // Product page.
    await page.goto(`/inventory/products/${P.id}`);
    await expect(page.getByRole('heading', { level: 1, name: P.name })).toBeVisible();
    await page.waitForTimeout(800);
    const pText = await mainText(page);
    if (r === 'FD' || r === 'T') {
      if (/Average cost|Stock value|\$40\.00|Unit cost/.test(pText)) problems.push(`${r} product page shows cost: ${pText.match(/Average cost|Stock value|\$40\.00|Unit cost/)}`);
      if (await page.getByRole('button', { name: 'Adjust stock' }).count()) problems.push(`${r} sees Adjust stock`);
    } else if (!/\$40\.00/.test(pText)) problems.push(`${r} product page lacks the average cost`);
    // Ticket page: no line cost / margin for FD/T.
    await page.goto(`/tickets/${TICKET.id}`);
    await expect(page.getByRole('heading', { level: 1, name: TICKET.numberLabel })).toBeVisible();
    await expect(page.getByText(P.name).first()).toBeVisible();
    await page.waitForTimeout(600);
    const tText = await mainText(page);
    if (r === 'FD' || r === 'T') {
      if (/Parts cost|Margin|Cost \$|Cost unknown/.test(tText)) problems.push(`${r} ticket page shows cost/margin`);
    } else if (!/Margin/.test(tText)) problems.push(`${r} ticket page lacks the margin hint`);
    if (r === 'T') {
      await page.goto('/inventory/purchase-orders');
      await expect(page.getByText(/don.t have access|No access|not allowed/i).first()).toBeVisible();
      await page.goto(`/inventory/purchase-orders/${po.id}/receive`);
      await expect(page.getByText(/don.t have access|No access|not allowed/i).first()).toBeVisible();
    }
    if (r === 'FD') {
      await page.goto('/inventory/purchase-orders');
      await expect(page.getByRole('link', { name: po.numberLabel })).toBeVisible();
      await expect(page.getByRole('link', { name: DRAFT.numberLabel })).toHaveCount(0);
      const listT = await mainText(page);
      if (moneyIn(listT).length) problems.push(`FD PO list amounts: ${moneyIn(listT).join(' ')}`);
      await page.goto(`/inventory/purchase-orders/${po.id}`);
      await expect(page.getByRole('heading', { level: 1, name: new RegExp(po.numberLabel) })).toBeVisible();
      await page.waitForTimeout(600);
      const poT = await mainText(page);
      if (moneyIn(poT).length) problems.push(`FD PO page amounts: ${moneyIn(poT).join(' ')}`);
      if (/Negotiated|Ask about/.test(poT)) problems.push('FD sees the internal note');
      await page.goto(`/inventory/purchase-orders/${po.id}/receive`);
      await expect(page.getByRole('heading', { level: 1, name: new RegExp(`Receive ${po.numberLabel}`) })).toBeVisible();
      await page.waitForTimeout(600);
      const rcT = await mainText(page);
      if (moneyIn(rcT).length || /Unit cost/.test(rcT)) problems.push(`FD receive page amounts: ${moneyIn(rcT).join(' ')}`);
      await page.screenshot({ path: shot4('role4-04-fd-receive'), fullPage: true });
      await page.goto(`/inventory/purchase-orders/${DRAFT.id}`);
      // BUG-04: the API answers 404 exactly as for an unknown id (R1); the receive-only copy follows screens §15.
      await expect(page.getByRole('heading', { level: 1, name: "This order hasn't been placed yet." })).toBeVisible();
    }
    await ctx.close();
  }
  expect(problems).toEqual([]);
});
