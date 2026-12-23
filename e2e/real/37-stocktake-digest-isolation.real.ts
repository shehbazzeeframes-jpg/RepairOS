import { expect, test } from '@playwright/test';
import { SEED, apiAs, signInContext } from './support/stack';
import { call, checkIn, member, ok, type Json } from './support/sprint2';
import { outbox, waitOutbox } from './support/sprint3';
import {
  addPart,
  createPo,
  expectLedger,
  getProduct,
  idem,
  mainText,
  money,
  patchInventorySettings,
  product,
  shop4,
  shot4,
  supplier,
  runDailyCron,
  uniq,
  type Shop4,
} from './support/sprint4';

/**
 * Sprint 4 on the real stack: stock take with a concurrent ticket sale between count and post (C24), the low-stock
 * digest in /dev/outbox after the daily cron (LS3, C31–C33), tenant isolation between the seeded UK and PK shops, and
 * PKR whole-rupee rules.
 */

let S: Shop4;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  S = await shop4('US', 'S4Count');
});

test('ST-01 stock take: a sale between count and post is kept (delta from expected-at-count); uncounted skipped; one open count', async () => {
  const o = S.owner.ctx;
  const A = await product(o, 'USD', { name: uniq('Count A'), price: money(1000, 'USD'), cost: money(400, 'USD'), openingStock: 10 });
  const B = await product(o, 'USD', { name: uniq('Count B'), price: money(1000, 'USD'), openingStock: 4 });
  const M = await product(o, 'USD', { name: uniq('Count matched'), price: money(1000, 'USD'), openingStock: 3 });
  const U = await product(o, 'USD', { name: uniq('Count untracked'), price: money(1000, 'USD'), trackStock: false });
  const X = await product(o, 'USD', { name: uniq('Count scanned'), price: money(1000, 'USD'), openingStock: 1, barcode: `77${Date.now()}`.slice(0, 13) });
  const count = await ok(S.manager.ctx, 'POST', '/api/stock-counts', { name: uniq('Shelf'), scope: 'SELECTED', productIds: [A.id, B.id, M.id, U.id] });
  expect(count.status).toBe('OPEN');
  expect(count.lines).toHaveLength(4);
  // One open count per shop.
  const second = await call(o, 'POST', '/api/stock-counts', { scope: 'ALL' });
  expect(second.status).toBe(409);
  expect(second.body.code).toBe('STOCK_COUNT_OPEN');

  // Count A = 8 while on-hand is 10 (expected-at-count 10), M = 3 (matched), U = 2 (untracked → tracking on at post).
  const la = await ok(S.manager.ctx, 'PUT', `/api/stock-counts/${count.id}/lines/${A.id}`, { countedQty: 8 });
  expect(la).toMatchObject({ expectedAtCount: 10, countedQty: 8, variance: -2 });
  await ok(o, 'PUT', `/api/stock-counts/${count.id}/lines/${M.id}`, { countedQty: 3 });
  await ok(o, 'PUT', `/api/stock-counts/${count.id}/lines/${U.id}`, { countedQty: 2 });
  // Scan adds +1 and pulls an out-of-scope product into the count.
  await ok(o, 'PUT', `/api/stock-counts/${count.id}/lines/${X.id}`, { add: 1 });
  const lx = await ok(o, 'PUT', `/api/stock-counts/${count.id}/lines/${X.id}`, { add: 1 });
  expect(lx.countedQty).toBe(2);

  // Meanwhile a technician uses one A on a ticket.
  const t = await checkIn(S.fd.ctx);
  expect((await addPart(S.tech.ctx, t.id, A.id, 1)).status).toBe(201);
  expectLedger(A.id, 9);

  // Review shows the change since counting.
  const review = await ok(o, 'GET', `/api/stock-counts/${count.id}`);
  const rl = (review.lines as Json[]).find((l) => l.productId === A.id)!;
  expect(rl).toMatchObject({ expectedAtCount: 10, countedQty: 8, currentOnHand: 9, changedSinceCount: -1 });
  expect(review.totals).toMatchObject({ counted: 4, uncounted: 1 });
  // Cost roles see the variance value; FD has no access to stock takes at all.
  expect(rl.varianceValueMinor).toBe(-800);
  expect((await call(S.fd.ctx, 'GET', `/api/stock-counts/${count.id}`)).status).toBe(403);

  const posted = await ok(o, 'POST', `/api/stock-counts/${count.id}/post`, { version: review.version });
  expect(posted.status).toBe('POSTED');
  // A: 9 + (8 − 10) = 7 — the ticket use during the count is kept.
  expectLedger(A.id, 7);
  expectLedger(B.id, 4); // uncounted: skipped
  expectLedger(M.id, 3); // matched: no movement
  expectLedger(X.id, 1 + (2 - 1));
  expectLedger(U.id, 2);
  expect((await getProduct(o, U.id)).stock.trackStock).toBe(true);
  const mv = await ok(o, 'GET', `/api/stock-movements?productId=${A.id}&kind=COUNT`);
  expect(mv.items).toHaveLength(1);
  expect(mv.items[0]).toMatchObject({ quantity: -2, ref: { stockCount: { id: count.id } } });
  expect((await ok(o, 'GET', `/api/stock-movements?productId=${M.id}&kind=COUNT`)).items).toHaveLength(0);

  // A late save after posting: 409 STOCK_COUNT_NOT_OPEN naming the poster.
  const late = await call(S.manager.ctx, 'PUT', `/api/stock-counts/${count.id}/lines/${B.id}`, { countedQty: 1 });
  expect(late.status).toBe(409);
  expect(late.body.code).toBe('STOCK_COUNT_NOT_OPEN');
  expect(JSON.stringify(late.body)).toContain(S.owner.name);

  // Next count: "Set uncounted products to 0".
  const c2 = await ok(o, 'POST', '/api/stock-counts', { scope: 'SELECTED', productIds: [B.id, M.id] });
  await ok(o, 'PUT', `/api/stock-counts/${c2.id}/lines/${M.id}`, { countedQty: 5 });
  const d2 = await ok(o, 'GET', `/api/stock-counts/${c2.id}`);
  await ok(o, 'POST', `/api/stock-counts/${c2.id}/post`, { version: d2.version, setUncountedToZero: true });
  expectLedger(B.id, 0);
  expectLedger(M.id, 5);
  // Cancel writes nothing.
  const c3 = await ok(o, 'POST', '/api/stock-counts', { scope: 'ALL' });
  await ok(o, 'PUT', `/api/stock-counts/${c3.id}/lines/${A.id}`, { countedQty: 0 });
  await ok(o, 'POST', `/api/stock-counts/${c3.id}/cancel`, { version: (await ok(o, 'GET', `/api/stock-counts/${c3.id}`)).version });
  expectLedger(A.id, 7);
});

test('ST-02 browser: count sheet hides expected, review flags "Stock changed by −1 since this was counted"', async ({ page }) => {
  const o = S.owner.ctx;
  const A = await product(o, 'USD', { name: uniq('CountUI'), price: money(1000, 'USD'), openingStock: 6 });
  const count = await ok(o, 'POST', '/api/stock-counts', { name: uniq('UI count'), scope: 'SELECTED', productIds: [A.id] });
  await signInContext(page, S.manager.email);
  await page.goto(`/inventory/stock-take/${count.id}?step=count`);
  await expect(page.getByRole('heading', { level: 1, name: count.name })).toBeVisible();
  await expect(page.getByText('6', { exact: true })).toHaveCount(0);
  const counted = page.getByRole('spinbutton', { name: `Counted for ${A.name}` });
  await counted.fill('5');
  await counted.press('Tab');
  await expect(page.getByRole('img', { name: /^Saved / }).first()).toBeVisible();
  const t = await checkIn(S.fd.ctx);
  const add = await addPart(S.fd.ctx, t.id, A.id, 1);
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  const api = await ok(o, 'GET', `/api/stock-counts/${count.id}`);
  expect(api.lines[0]).toMatchObject({ expectedAtCount: 6, countedQty: 5, currentOnHand: 5, changedSinceCount: -1 });
  await page.getByRole('button', { name: 'Review and post' }).click();
  await expect(page).toHaveURL(/step=review/);
  await expect(page.getByRole('columnheader', { name: 'Expected' })).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(`${A.name} 6 5 −1`) })).toBeVisible();
  // BUG-05: Review renders the count cached on the count step, so the AD3.4 flag is missing until a fresh fetch
  // (ST-02b is the expected-fail check). A reload of the review URL fetches the count and shows it.
  await page.reload();
  await expect(page.getByText(/Stock changed by −1 since this was counted/)).toBeVisible();
  await page.screenshot({ path: shot4('st-02-review-changed') });
  await page.getByRole('button', { name: 'Post count' }).click();
  await page.getByRole('alertdialog', { name: 'Post this count?' }).getByRole('button', { name: 'Post count' }).click();
  await expect.poll(async () => (await getProduct(o, A.id)).stock.onHand).toBe(4);
  expectLedger(A.id, 4);
});

test('ST-02b browser: Review shows "Stock changed … since this was counted" straight after the count step (AD3.4)', async ({ page }) => {
  test.fail(true, 'BUG-05: Review reuses the cached count from the count step; changedSinceCount only appears after a reload');
  const o = S.owner.ctx;
  const A = await product(o, 'USD', { name: uniq('CountUI2'), price: money(1000, 'USD'), openingStock: 6 });
  const count = await ok(o, 'POST', '/api/stock-counts', { name: uniq('UI count b'), scope: 'SELECTED', productIds: [A.id] });
  try {
    await signInContext(page, S.manager.email);
    await page.goto(`/inventory/stock-take/${count.id}?step=count`);
    const counted = page.getByRole('spinbutton', { name: `Counted for ${A.name}` });
    await counted.fill('5');
    await counted.press('Tab');
    await expect(page.getByRole('img', { name: /^Saved / }).first()).toBeVisible();
    const t = await checkIn(S.fd.ctx);
    expect((await addPart(S.fd.ctx, t.id, A.id, 1)).status).toBe(201);
    await page.getByRole('button', { name: 'Review and post' }).click();
    await expect(page.getByRole('columnheader', { name: 'Expected' })).toBeVisible();
    await page.screenshot({ path: shot4('bug-05-review-stale') });
    await expect(page.getByText(/Stock changed by −1 since this was counted/)).toBeVisible({ timeout: 5000 });
  } finally {
    const c = await ok(o, 'GET', `/api/stock-counts/${count.id}`);
    if (c.status === 'OPEN') await ok(o, 'POST', `/api/stock-counts/${count.id}/cancel`, { version: c.version });
  }
});

test('DG-01 low-stock digest: daily cron → /dev/outbox to O/M (not FD/T, not switched off), no costs, once per day', async () => {
  test.setTimeout(120_000);
  const s = await shop4('US', 'S4Digest');
  const o = s.owner.ctx;
  const sup = await supplier(o, `Digest supplier ${uniq('')}`);
  const neg = await product(o, 'USD', { name: uniq('Digest negative'), price: money(1000, 'USD'), cost: money(777, 'USD'), openingStock: 0 });
  const low = await product(o, 'USD', { name: uniq('Digest low'), price: money(1000, 'USD'), cost: money(888, 'USD'), openingStock: 1, reorderPoint: 3, preferredSupplierId: sup.id });
  await product(o, 'USD', { name: uniq('Digest fine'), price: money(1000, 'USD'), openingStock: 9, reorderPoint: 3 });
  const t = await checkIn(o);
  await addPart(o, t.id, neg.id, 1);
  await createPo(o, sup.id, [{ productId: low.id, qtyOrdered: 2 }]);
  // A second manager switches the digest off in My profile.
  const off = await member(s, 'MANAGER', 'QA Quiet Manager');
  const me = await ok(off.ctx, 'GET', '/api/me');
  const membership = (me.memberships as Json[]).find((m) => m.shopId === s.shop.id || m.shop?.id === s.shop.id)!;
  await ok(off.ctx, 'PATCH', `/api/me/memberships/${membership.id ?? membership.membershipId}`, { lowStockDigest: false });

  const res = await runDailyCron();
  expect(res.results).toHaveProperty('lowStockDigest');
  expect(res.results).toHaveProperty('stockIntegrityCheck');
  const subject = new RegExp(`^${s.shop.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: 2 products low on stock$`);
  const toOwner = await waitOutbox((m) => m.to.toLowerCase() === s.owner.email && subject.test(m.subject), 30_000, 'digest to owner');
  await waitOutbox((m) => m.to.toLowerCase() === s.manager.email && subject.test(m.subject), 30_000, 'digest to manager');
  const all = (await outbox()).filter((m) => subject.test(m.subject));
  const to = all.map((m) => m.to.toLowerCase());
  expect(to).not.toContain(s.fd.email);
  expect(to).not.toContain(s.tech.email);
  expect(to).not.toContain(off.email);
  // Content: two sections, names, SKU, on hand, on order, supplier; no costs; links without tokens.
  const text = toOwner.text;
  expect(text).toMatch(/Used on tickets but not in stock/);
  expect(text).toMatch(/Low stock/);
  expect(text).toContain(neg.name);
  expect(text).toContain(low.name);
  expect(text).toContain(sup.name);
  expect(text).toMatch(/on order 2/i);
  expect(text + toOwner.html).not.toMatch(/7\.77|8\.88|cost/i);
  expect(text).toMatch(/\/inventory\/products\?stock=low(?!&createPos)/);
  expect(text).toMatch(/\/inventory\/products\?stock=low&createPos=1/);
  expect(text).toMatch(/\/profile/);
  // Once per shop-local date: a second cron run sends nothing new to this shop.
  const n = all.length;
  await runDailyCron();
  await new Promise((r) => setTimeout(r, 4000));
  expect((await outbox()).filter((m) => subject.test(m.subject))).toHaveLength(n);
  // Shop-wide off: a fresh shop with the setting off gets nothing.
  const s2 = await shop4('US', 'S4DigestOff');
  const p2 = await product(s2.owner.ctx, 'USD', { name: uniq('Off low'), price: money(1000, 'USD'), openingStock: 0, reorderPoint: 1 });
  expect(p2.stock.isLow).toBe(true);
  await patchInventorySettings(s2.owner.ctx, { lowStockDigestEnabled: false });
  await runDailyCron();
  await new Promise((r) => setTimeout(r, 4000));
  expect((await outbox()).some((m) => m.subject.startsWith(`${s2.shop.name}:`))).toBe(false);
});

test('ISO-04 tenant isolation: UK owner cannot read or change the PK shop’s products, suppliers, POs, counts, movements', async () => {
  const uk = await apiAs('owner.uk@demo.test');
  const pk = await apiAs(SEED.pkOwner);
  const pkProducts = (await ok(pk, 'GET', '/api/products?limit=5')).items as Json[];
  const pkProduct = pkProducts.find((p) => p.stock.trackStock) ?? pkProducts[0]!;
  const pkSup = ((await ok(pk, 'GET', '/api/suppliers')).items as Json[])[0]!;
  const pkPo = ((await ok(pk, 'GET', '/api/purchase-orders?status=all')).items as Json[]).find((p) => p.status === 'ORDERED' || p.status === 'PARTIALLY_RECEIVED')!;
  const pkPoDetail = await ok(pk, 'GET', `/api/purchase-orders/${pkPo.id}`);
  const pkCount = await ok(pk, 'POST', '/api/stock-counts', { scope: 'SELECTED', productIds: [pkProduct.id] });
  const before = await getProduct(pk, pkProduct.id);
  try {
    const probes: [string, Promise<{ status: number }>][] = [
      ['GET product', call(uk, 'GET', `/api/products/${pkProduct.id}`)],
      ['GET product tickets', call(uk, 'GET', `/api/products/${pkProduct.id}/tickets`)],
      ['PATCH product', call(uk, 'PATCH', `/api/products/${pkProduct.id}`, { version: before.version, name: 'hacked' })],
      ['archive product', call(uk, 'POST', `/api/products/${pkProduct.id}/archive`, { version: before.version })],
      ['cost', call(uk, 'POST', `/api/products/${pkProduct.id}/cost`, { version: before.version, cost: money(1, 'GBP'), note: 'hacked' })],
      ['adjust', call(uk, 'POST', `/api/products/${pkProduct.id}/adjust`, { mode: 'ADD', quantity: 5, reason: 'FOUND' }, idem())],
      ['receive', call(uk, 'POST', `/api/products/${pkProduct.id}/receive`, { quantity: 5 }, idem())],
      ['GET supplier', call(uk, 'GET', `/api/suppliers/${pkSup.id}`)],
      ['PATCH supplier', call(uk, 'PATCH', `/api/suppliers/${pkSup.id}`, { version: pkSup.version, name: 'hacked' })],
      ['GET PO', call(uk, 'GET', `/api/purchase-orders/${pkPo.id}`)],
      ['PO print', call(uk, 'GET', `/api/purchase-orders/${pkPo.id}/print-data`)],
      ['PO receipt', call(uk, 'POST', `/api/purchase-orders/${pkPo.id}/receipts`, { version: pkPoDetail.version, lines: [{ lineId: pkPoDetail.lines[0].id, quantity: 1 }] }, idem())],
      ['PO cancel', call(uk, 'POST', `/api/purchase-orders/${pkPo.id}/cancel`, { version: pkPoDetail.version })],
      ['GET count', call(uk, 'GET', `/api/stock-counts/${pkCount.id}`)],
      ['count line', call(uk, 'PUT', `/api/stock-counts/${pkCount.id}/lines/${pkProduct.id}`, { countedQty: 99 })],
      ['count post', call(uk, 'POST', `/api/stock-counts/${pkCount.id}/post`, { version: pkCount.version })],
      ['labels', call(uk, 'POST', '/api/products/labels/print-data', { items: [{ productId: pkProduct.id, quantity: 1 }] })],
      ['UK PO with PK product', call(uk, 'POST', '/api/purchase-orders', { supplierId: ((await ok(uk, 'GET', '/api/suppliers')).items as Json[])[0]!.id, lines: [{ productId: pkProduct.id, qtyOrdered: 1 }] })],
    ];
    const results = await Promise.all(probes.map(async ([n, p]) => [n, (await p).status] as const));
    // A foreign product id on a UK PO answers exactly like an unknown id (400 "Choose a product"), so nothing leaks.
    expect(results.filter(([n, st]) => st !== 404 && !(n === 'UK PO with PK product' && st === 400)), JSON.stringify(results)).toEqual([]);
    // Lists and lookups never show the other shop.
    const mv = await ok(uk, 'GET', `/api/stock-movements?productId=${pkProduct.id}`);
    expect(mv.items).toHaveLength(0);
    const look = await ok(uk, 'GET', `/api/products/lookup?code=${encodeURIComponent(pkProduct.sku)}`);
    expect(look.product?.id).not.toBe(pkProduct.id);
    const search = await ok(uk, 'GET', `/api/search?q=${encodeURIComponent(pkProduct.name)}`);
    expect(JSON.stringify(search)).not.toContain(pkProduct.id);
    const ukPos = await ok(uk, 'GET', '/api/purchase-orders?status=all&limit=100');
    expect((ukPos.items as Json[]).some((p) => p.id === pkPo.id)).toBe(false);
    // Nothing changed in PK.
    const after = await getProduct(pk, pkProduct.id);
    expect(after).toMatchObject({ name: before.name, version: before.version, costMinor: before.costMinor });
    expect(after.stock.onHand).toBe(before.stock.onHand);
    expect((await ok(pk, 'GET', `/api/stock-counts/${pkCount.id}`)).lines[0].countedQty).toBeNull();
  } finally {
    await ok(pk, 'POST', `/api/stock-counts/${pkCount.id}/cancel`, { version: pkCount.version });
  }
});

test('PKR-01 PK shop: whole rupees for prices and costs, paisa averages shown rounded, labels "Rs … + tax"', async ({ page }) => {
  const s = await shop4('PK', 'S4PKR');
  const o = s.owner.ctx;
  const paisaPrice = await call(o, 'POST', '/api/products', { name: uniq('PKR paisa'), price: money(250050, 'PKR') }, idem());
  expect(paisaPrice.status).toBe(400);
  const P = await product(o, 'PKR', { name: uniq('PKR screen'), price: money(450000, 'PKR'), cost: money(10000, 'PKR'), openingStock: 1 });
  const paisaCost = await call(o, 'POST', `/api/products/${P.id}/receive`, { quantity: 1, unitCost: money(10050, 'PKR') }, idem());
  expect(paisaCost.status).toBe(400);
  // Rs 100 × 1 + Rs 101 × 2 → average Rs 100.67 (paisa kept, C15).
  const r = await call(o, 'POST', `/api/products/${P.id}/receive`, { quantity: 2, unitCost: money(10100, 'PKR') }, idem());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect((await getProduct(o, P.id)).costMinor).toBe(10067);
  await signInContext(page, s.owner.email);
  await page.goto(`/inventory/products/${P.id}`);
  await expect(page.getByRole('heading', { level: 1, name: P.name })).toBeVisible();
  await page.waitForTimeout(800);
  const text = await mainText(page);
  expect(text).toMatch(/Rs\s?4,500/);
  expect(text).toMatch(/Rs\s?101\b/);
  expect(text).not.toMatch(/100\.67|4,500\.00|101\.00/);
  await page.screenshot({ path: shot4('pkr-01-product') });
  const labels = await ok(o, 'POST', '/api/products/labels/print-data', { items: [{ productId: P.id, quantity: 1 }], showPrice: true });
  expect(labels.labels[0].price).toMatchObject({ amountMinor: 450000, suffix: '+ tax' });
});
