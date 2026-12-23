import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { signInContext } from './support/stack';
import { call, checkIn, ok, type Json } from './support/sprint2';
import {
  addPart,
  createPo,
  expectLedger,
  getPo,
  getProduct,
  money,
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
 * Sprint 4 §8–§9 purchasing on the real stack: PO state machine (partial, over-receive with confirmation, close short,
 * cancel, refused transitions), weighted average on receipt, idempotent receipts, on-order, gapless numbers,
 * "Create purchase orders from low stock" grouping/suggestions/add-to-draft, the receive page and PO print.
 */

let S: Shop4;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  S = await shop4('US', 'S4PO');
});

test('PO-01 partial → over-receive (confirm) → close short; average cost, on order, idempotent receipt, Σ = on-hand', async () => {
  const o = S.owner.ctx;
  const sup = await supplier(o);
  const A = await product(o, 'USD', { name: uniq('PO screen'), price: money(9999, 'USD'), cost: money(4000, 'USD'), openingStock: 2 });
  const B = await product(o, 'USD', { name: uniq('PO battery'), price: money(3999, 'USD'), trackStock: false });
  let po = await createPo(o, sup.id, [
    { productId: A.id, qtyOrdered: 10, unitCost: money(5000, 'USD') },
    { productId: B.id, qtyOrdered: 5, unitCost: money(2000, 'USD') },
  ]);
  expect(po).toMatchObject({ status: 'DRAFT', totalCostMinor: 60000, lineCount: 2 });
  expect(po.numberLabel).toMatch(/^PO-\d{4}$/);
  // On order counts DRAFT lines (§2.4).
  expect((await getProduct(o, A.id)).stock.onOrder).toBe(10);
  // Archive is blocked while an open PO has an unreceived line (PD2.5).
  const arch = await call(o, 'POST', `/api/products/${A.id}/archive`, { version: (await getProduct(o, A.id)).version });
  expect(arch.status).toBe(409);
  expect(arch.body.code).toBe('PRODUCT_ON_OPEN_PO');
  // Close on a DRAFT is refused.
  expect((await call(o, 'POST', `/api/purchase-orders/${po.id}/close`, { version: po.version })).body.code).toBe('PO_STATE_INVALID');

  po = await orderPo(o, po.id);
  expect(po.status).toBe('ORDERED');
  expect(po.orderedAt).toBeTruthy();
  // Supplier fixed once ordered.
  const sup2 = await supplier(o);
  const sw = await call(o, 'PATCH', `/api/purchase-orders/${po.id}`, { version: po.version, supplierId: sup2.id });
  expect(sw.status, JSON.stringify(sw.body)).toBeGreaterThanOrEqual(400);

  // Receive 4 of A (key K), then the same key again: one receipt, stock moves once.
  const key = randomUUID();
  const r1 = await receive(o, po.id, { [A.id]: 4 }, {}, key);
  expect(r1.status, JSON.stringify(r1.body)).toBe(201);
  expect(r1.body.purchaseOrder.status).toBe('PARTIALLY_RECEIVED');
  const again = await call(o, 'POST', `/api/purchase-orders/${po.id}/receipts`, { version: po.version, lines: [{ lineId: po.lines[0].id, quantity: 4 }] }, { 'Idempotency-Key': key });
  expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
  expect(again.body.receipt.id).toBe(r1.body.receipt.id);
  expectLedger(A.id, 6);
  let a = await getProduct(o, A.id);
  // (2 × 40.00 + 4 × 50.00) / 6 = 46.666… → 46.67 (round half up, minor units).
  expect(a.costMinor).toBe(4667);
  expect(a.stock.onOrder).toBe(6);

  // B: over-receive 7 of 5 → 409 without confirmation, then OK; tracking turns on.
  const over = await receive(o, po.id, { [B.id]: 7 });
  expect(over.status).toBe(409);
  expectLedger(B.id, 0);
  const over2 = await receive(o, po.id, { [B.id]: 7 }, { confirmOver: true });
  expect(over2.status, JSON.stringify(over2.body)).toBe(201);
  expect(over2.body.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'TRACKING_TURNED_ON', productId: B.id })]));
  expectLedger(B.id, 7);
  const b = await getProduct(o, B.id);
  expect(b.stock.trackStock).toBe(true);
  expect(b.costMinor).toBe(2000);

  // Partly received can't be cancelled; close without the rest.
  po = await getPo(o, po.id);
  expect(po.status).toBe('PARTIALLY_RECEIVED');
  expect((await call(o, 'POST', `/api/purchase-orders/${po.id}/cancel`, { version: po.version })).body.code).toBe('PO_STATE_INVALID');
  const closed = await ok(o, 'POST', `/api/purchase-orders/${po.id}/close`, { version: po.version });
  expect(closed).toMatchObject({ status: 'RECEIVED', closedShort: true });
  a = await getProduct(o, A.id);
  expect(a.stock.onOrder, 'closed-short quantities stop counting as on order').toBe(0);
  // Read-only after: receive, edit, order, cancel refused.
  const late = await receive(o, po.id, { [A.id]: 1 });
  expect(late.status).toBe(409);
  expect((await call(o, 'PATCH', `/api/purchase-orders/${po.id}`, { version: closed.version, supplierNote: 'x' })).body.code).toBe('PO_STATE_INVALID');
  expect((await call(o, 'POST', `/api/purchase-orders/${po.id}/order`, { version: closed.version })).body.code).toBe('PO_STATE_INVALID');
  // Movements: RECEIVE_PO at the receipt cost with the PO reference.
  const mv = await ok(o, 'GET', `/api/stock-movements?productId=${A.id}&kind=RECEIVE_PO`);
  expect(mv.items).toHaveLength(1);
  expect(mv.items[0]).toMatchObject({ quantity: 4, unitCostMinor: 5000, ref: { purchaseOrder: { id: po.id } } });
  // Archive now allowed (no open PO line).
  expect((await call(o, 'POST', `/api/products/${A.id}/archive`, { version: a.version })).status).toBe(200);
});

test('PO-02 cancel DRAFT / ORDERED with nothing received; numbers stay gapless; receiving a DRAFT orders it', async () => {
  const o = S.owner.ctx;
  const sup = await supplier(o);
  const P = await product(o, 'USD', { name: uniq('PO cancel'), price: money(1000, 'USD'), cost: money(300, 'USD'), openingStock: 0 });
  const p1 = await createPo(o, sup.id, [{ productId: P.id, qtyOrdered: 2 }]);
  // Unit cost defaulted from the average (PO1.2).
  expect(p1.lines[0].unitCostMinor).toBe(300);
  const c1 = await ok(o, 'POST', `/api/purchase-orders/${p1.id}/cancel`, { version: p1.version, reason: 'Ordered by phone instead' });
  expect(c1.status).toBe('CANCELLED');
  let p2 = await createPo(o, sup.id, [{ productId: P.id, qtyOrdered: 2 }]);
  p2 = await orderPo(o, p2.id);
  const c2 = await ok(o, 'POST', `/api/purchase-orders/${p2.id}/cancel`, { version: p2.version });
  expect(c2.status).toBe('CANCELLED');
  expect((await call(o, 'POST', `/api/purchase-orders/${p2.id}/order`, { version: c2.version })).body.code).toBe('PO_STATE_INVALID');
  // A failed create (archived supplier) does not burn a number.
  const dead = await supplier(o);
  await ok(o, 'POST', `/api/suppliers/${dead.id}/archive`, { version: dead.version });
  const bad = await call(o, 'POST', '/api/purchase-orders', { supplierId: dead.id, lines: [{ productId: P.id, qtyOrdered: 1 }] });
  expect(bad.body.code).toBe('SUPPLIER_ARCHIVED');
  const p3 = await createPo(o, sup.id, [{ productId: P.id, qtyOrdered: 3, unitCost: money(350, 'USD') }]);
  expect([p1.number + 1, p2.number + 1]).toEqual([p2.number, p3.number]);
  // A manager may receive a DRAFT directly: it is marked ordered first.
  const r = await receive(S.manager.ctx, p3.id, { [P.id]: 3 });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.purchaseOrder.status).toBe('RECEIVED');
  expect(r.body.purchaseOrder.orderedAt).toBeTruthy();
  expectLedger(P.id, 3);
  // Cancelled POs don't count as on order.
  expect((await getProduct(o, P.id)).stock.onOrder).toBe(0);
});

test('PO-03 low stock → create POs: grouped by preferred supplier, suggestion rule, covered rows, add to existing draft', async () => {
  const s = await shop4('US', 'S4Low');
  const o = s.owner.ctx;
  const zed = await supplier(o, `Zed Parts ${uniq('')}`);
  const acme = await supplier(o, `Acme Parts ${uniq('')}`);
  // needed = (rp − (onHand + onOrder) + 1) → max(reorderQty ?? 0, needed, 1)
  const a1 = await product(o, 'USD', { name: uniq('Low A1'), price: money(1000, 'USD'), cost: money(400, 'USD'), openingStock: 1, reorderPoint: 5, reorderQty: 3, preferredSupplierId: acme.id }); // 5
  const a2 = await product(o, 'USD', { name: uniq('Low A2'), price: money(1000, 'USD'), cost: money(400, 'USD'), openingStock: 2, reorderPoint: 2, reorderQty: 10, preferredSupplierId: acme.id }); // 10
  const z1 = await product(o, 'USD', { name: uniq('Low Z1'), price: money(1000, 'USD'), cost: money(400, 'USD'), openingStock: 0, reorderPoint: 1, preferredSupplierId: zed.id }); // 2
  const n1 = await product(o, 'USD', { name: uniq('Low N1'), price: money(1000, 'USD'), cost: money(400, 'USD'), openingStock: 0 }); // negative below
  const ok1 = await product(o, 'USD', { name: uniq('Not low'), price: money(1000, 'USD'), openingStock: 9, reorderPoint: 2, preferredSupplierId: acme.id });
  // n1 goes to −2 on a ticket → low without a reorder point (C22), "No supplier" group.
  const t = await checkIn(o);
  expect((await addPart(o, t.id, n1.id, 2)).status).toBe(201);
  // z1 is covered by an existing draft for Zed (on order 5 > reorder point 1).
  const zDraft = await createPo(o, zed.id, [{ productId: z1.id, qtyOrdered: 5 }]);

  const low = await ok(o, 'GET', '/api/inventory/low-stock');
  const groups = (low.groups as Json[]).map((g) => ({ supplier: g.supplier?.name ?? null, items: (g.items as Json[]).map((i) => i.name) }));
  expect(groups.map((g) => g.supplier)).toEqual([acme.name, zed.name, null]);
  expect(groups[0]!.items.sort()).toEqual([a1.name, a2.name].sort());
  expect(JSON.stringify(groups)).not.toContain(ok1.name);
  const item = (name: string) => (low.groups as Json[]).flatMap((g) => g.items as Json[]).find((i) => i.name === name)!;
  expect(item(a1.name)).toMatchObject({ suggestedQty: 5, covered: false, onHand: 1 });
  expect(item(a2.name)).toMatchObject({ suggestedQty: 10, covered: false });
  expect(item(z1.name)).toMatchObject({ covered: true, onOrder: 5, coveredByPoNumber: zDraft.numberLabel });
  // No reorder point: needed = −1 − (−2 + 0) + 1 = 2 (brings it back to 0).
  expect(item(n1.name)).toMatchObject({ onHand: -2, suggestedQty: 2 });
  expect((low.groups as Json[])[1]!.existingDraft).toMatchObject({ purchaseOrderId: zDraft.id });
  expect(low.negativeCount).toBe(1);

  // Create: Acme new draft, the No-supplier group into Zed's existing draft (and make Zed preferred).
  const before = await ok(o, 'GET', '/api/purchase-orders?status=all');
  const res = await ok(o, 'POST', '/api/purchase-orders/from-low-stock', {
    groups: [
      { supplierId: acme.id, lines: [{ productId: a1.id, quantity: 5 }, { productId: a2.id, quantity: 10 }] },
      { supplierId: zed.id, addToPoId: zDraft.id, makePreferred: true, lines: [{ productId: n1.id, quantity: 3 }, { productId: z1.id, quantity: 1 }] },
    ],
  });
  const created = (res.purchaseOrders as Json[]).filter((p) => p.created);
  expect(created).toHaveLength(1);
  const newPo = await getPo(o, created[0]!.id);
  expect(newPo).toMatchObject({ status: 'DRAFT', supplierName: acme.name, lineCount: 2, totalCostMinor: 15 * 400 });
  expect(newPo.number).toBe(Math.max(...(before.items as Json[]).map((p) => p.number)) + 1);
  const zAfter = await getPo(o, zDraft.id);
  const zLines = Object.fromEntries((zAfter.lines as Json[]).map((l) => [l.product.id, l.qtyOrdered]));
  expect(zLines).toEqual({ [z1.id]: 6, [n1.id]: 3 });
  expect((await getProduct(o, n1.id)).preferredSupplier?.id).toBe(zed.id);
});

test('PO-04 browser: low-stock dialog groups by supplier; receive page partial + over-receive confirm; close short', async ({ page }) => {
  test.setTimeout(120_000);
  const o = S.owner.ctx;
  const sup = await supplier(o, `Bravo ${uniq('')}`);
  const A = await product(o, 'USD', { name: uniq('POUI case'), kind: 'ACCESSORY', price: money(1999, 'USD'), cost: money(500, 'USD'), openingStock: 0, reorderPoint: 2, reorderQty: 4, preferredSupplierId: sup.id });
  const B = await product(o, 'USD', { name: uniq('POUI film'), kind: 'ACCESSORY', price: money(999, 'USD'), cost: money(200, 'USD'), openingStock: 1, reorderPoint: 3, preferredSupplierId: sup.id });
  await signInContext(page, S.manager.email);
  await page.goto('/inventory/products?stock=low');
  await page.getByRole('button', { name: 'Create purchase orders' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create purchase orders' });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByText(new RegExp(`${sup.name}`)).first()).toBeVisible();
  await expect(dlg.getByText(A.name, { exact: true })).toBeVisible();
  await expect(dlg.getByText(B.name, { exact: true })).toBeVisible();
  await page.screenshot({ path: shot4('po-04-from-low-stock') });
  const createBtn = dlg.getByRole('button', { name: /^Create \d+ orders?$/ });
  await createBtn.click();
  const link = dlg.getByRole('link', { name: /^PO-\d{4}$/ }).first();
  await expect(link).toBeVisible();
  const label = (await link.innerText()).trim();
  const list = await ok(o, 'GET', `/api/purchase-orders?q=${label}`);
  const po = (list.items as Json[]).find((p) => p.numberLabel === label)!;
  expect(po.supplierName).toBe(sup.name);
  const detail = await getPo(o, po.id);
  const qty = Object.fromEntries((detail.lines as Json[]).map((l) => [l.product.id, l.qtyOrdered]));
  // A: needed 2−0+1 = 3, reorderQty 4 → 4. B: 3−1+1 = 3.
  expect(qty[A.id]).toBe(4);
  expect(qty[B.id]).toBe(3);

  // Order it, then receive in the browser: A 2 of 4, B 5 of 3 (over by 2 → confirmation).
  await orderPo(o, po.id);
  await page.goto(`/inventory/purchase-orders/${po.id}/receive`);
  await expect(page.getByRole('heading', { level: 1, name: `Receive ${label}` })).toBeVisible();
  const qa = page.getByRole('spinbutton', { name: `Receive now for ${A.name}` });
  const qb = page.getByRole('spinbutton', { name: `Receive now for ${B.name}` });
  await qa.fill('2');
  await qa.press('Tab');
  await qb.fill('5');
  await qb.press('Tab');
  await page.getByRole('button', { name: 'Confirm receipt' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Receive more than ordered?' });
  await expect(confirm).toContainText(`${B.name}: 2 more than ordered`);
  await page.screenshot({ path: shot4('po-04-over-receive') });
  await confirm.getByRole('button', { name: 'Receive anyway' }).click();
  await expect(page.getByRole('button', { name: 'Print labels for 7 received items' })).toBeVisible();
  expectLedger(A.id, 2);
  expectLedger(B.id, 6);

  // PO page: partly received, "+2 over" on B; close without the rest.
  await page.goto(`/inventory/purchase-orders/${po.id}`);
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(label) })).toBeVisible();
  await expect(page.getByText('Partly received').first()).toBeVisible();
  await expect(page.getByText('+2 over').first()).toBeVisible();
  await page.getByRole('button', { name: `More actions for ${label}` }).click();
  await page.getByRole('menuitem', { name: 'Close without the rest…' }).click();
  const close = page.getByRole('alertdialog', { name: `Close ${label} without the rest?` });
  await expect(close).toContainText(`${A.name}: 2 not delivered`);
  await close.getByRole('button', { name: 'Close order' }).click();
  await expect(page.getByText('Closed short').first()).toBeVisible();
  expect((await getPo(o, po.id))).toMatchObject({ status: 'RECEIVED', closedShort: true });
});

test('PO-05 PO print: Letter for a US shop, A4 for a UK shop, DRAFT watermark, "Prices exclude tax"', async ({ browser }) => {
  const shots: string[] = [];
  for (const country of ['US', 'GB'] as const) {
    const s = country === 'US' ? S : await shop4('GB', 'S4POUK');
    const cur = country === 'US' ? 'USD' : 'GBP';
    const sup = await supplier(s.owner.ctx, `Print ${country} ${uniq('')}`, { accountNumber: 'ACC-778' });
    const P = await product(s.owner.ctx, cur, { name: uniq('Print part'), price: money(2000, cur), cost: money(750, cur), openingStock: 0, supplierSku: 'SUP-1' });
    const po = await createPo(s.owner.ctx, sup.id, [{ productId: P.id, qtyOrdered: 3 }], { supplierNote: 'Please include the invoice' });
    const data = await ok(s.owner.ctx, 'GET', `/api/purchase-orders/${po.id}/print-data`);
    expect(data.paperSize).toBe(country === 'US' ? 'LETTER' : 'A4');
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      window.print = () => undefined;
    });
    await signInContext(page, s.owner.email);
    await page.goto(`/print/purchase-orders/${po.id}`);
    await expect(page.getByRole('heading', { level: 1, name: new RegExp(`Purchase order ${po.numberLabel}`) })).toBeVisible();
    const frame = page.getByTestId('print-frame');
    const html = (await frame.getAttribute('srcdoc')) ?? '';
    expect(html).toMatch(country === 'US' ? /size:\s*letter/i : /size:\s*A4/i);
    expect(html).toMatch(/DRAFT/);
    expect(html).toMatch(/Prices exclude tax/i);
    expect(html).toContain('SUP-1');
    expect(html).toContain('ACC-778');
    expect(html).toContain('Please include the invoice');
    expect(html).toContain(country === 'US' ? '$22.50' : '£22.50');
    const path = shot4(`po-05-print-${country.toLowerCase()}`);
    await page.screenshot({ path, fullPage: true });
    shots.push(path);
    await ctx.close();
  }
  expect(shots).toHaveLength(2);
});

test('PO-04b the digest link ?stock=low&createPos=1 opens "Create purchase orders" (D14, LS4.1)', async ({ page }) => {
  await signInContext(page, S.manager.email);
  await page.goto('/inventory/products?stock=low&createPos=1');
  await expect(page.getByRole('heading', { level: 1, name: 'Inventory' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Create purchase orders' })).toBeVisible({ timeout: 5000 });
  // One-shot: the param is dropped so a reload doesn't reopen the dialog.
  await expect(page).toHaveURL(/\/inventory\/products\?stock=low$/);
});
