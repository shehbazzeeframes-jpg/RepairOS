import { expect, test } from '@playwright/test';
import { apiAs, auditEvents, signInContext } from './support/stack';
import { call, checkIn, freshShop, member, ok, setStatus, statusesByName, type Json } from './support/sprint2';
import { addCustom, addLine, createProduct, createService, items, patchLine, price, setOnlyRate, shot3 } from './support/sprint3';

/**
 * Sprint 3 §2 ticket lines and totals (LI1–LI5), on the real stack. Expected amounts are hand-calculated from the
 * story's formulas (LI3.3/LI3.4, per-line half-up, PKR whole rupees), not from the contracts module.
 */

const reason = { code: 'PRICE_MATCH' };

test('QL-01 picker in the Quote panel adds a service with its included part; quantity; remove service asks about included parts', async ({ page }) => {
  const s = await freshShop('US', 'QL1');
  await setOnlyRate(s.owner.ctx, 8875);
  const screw = await createProduct(s.owner.ctx, { name: 'Screw kit', sku: 'SCREW-1', price: price(300, 'USD') });
  const glue = await createProduct(s.owner.ctx, { name: 'Adhesive strip', sku: 'GLUE-1', price: price(450, 'USD') });
  await createService(s.owner.ctx, {
    name: 'Screen replacement',
    deviceType: 'PHONE',
    brand: 'Apple',
    model: 'iPhone 13',
    price: price(12999, 'USD'),
    parts: [
      { productId: screw.id, quantity: 2, chargeMode: 'INCLUDED' },
      { productId: glue.id, quantity: 1, chargeMode: 'SEPARATE' },
    ],
  });
  const fd = await member(s, 'FRONT_DESK');
  const t = await checkIn(fd.ctx);
  await signInContext(page, fd.email);
  await page.goto(`/tickets/${t.id}`);
  const quote = page.getByRole('region', { name: 'Quote' });
  await expect(quote).toBeVisible();
  const picker = quote.getByRole('combobox', { name: 'Add a service or part' });
  await picker.click();
  await picker.fill('13 screen');
  await page.getByRole('option', { name: /Screen replacement/ }).first().click();
  await expect(quote.getByText('↳ Screw kit')).toBeVisible();
  await expect(quote.getByText('↳ Adhesive strip')).toBeVisible();
  const api = await items(fd.ctx, t.id);
  expect(api.items.map((i: Json) => [i.kind, i.description, i.quantity, i.unitPriceMinor, i.chargeMode])).toEqual([
    ['SERVICE', 'Screen replacement', 1, 12999, null],
    ['PART', 'Screw kit', 2, 0, 'INCLUDED'],
    ['PART', 'Adhesive strip', 1, 450, 'SEPARATE'],
  ]);
  const svcLine = api.items[0] as Json;
  expect(api.items[1].parentItemId).toBe(svcLine.id);
  // 12999 × 8.875% = 1153.66 → 1154; 450 × 8.875% = 39.94 → 40
  expect(api.totals).toMatchObject({ subtotalMinor: 13449, taxTotalMinor: 1194, totalMinor: 14643 });
  await expect(quote.getByText('$146.43').first()).toBeVisible();
  await page.screenshot({ path: shot3('ql-01-quote-panel'), fullPage: true });

  // Quantity 3 on the separate part → 1350 + tax 119.81 → 120.
  const q = await patchLine(fd.ctx, t.id, api.items[2].id, { quantity: 3 });
  expect(q.status).toBe(200);
  expect(q.body.items[2]).toMatchObject({ grossMinor: 1350, taxMinor: 120, totalMinor: 1470 });
  // Remove the service: default removes its included part, the separate part stays.
  const v = (await items(fd.ctx, t.id)).itemsVersion;
  const del = await call(fd.ctx, 'DELETE', `/api/tickets/${t.id}/items/${svcLine.id}`, { itemsVersion: v });
  expect(del.status).toBe(200);
  expect(del.body.items.map((i: Json) => i.description)).toEqual(['Adhesive strip']);
  // Timeline item events.
  const tl = await ok(fd.ctx, 'GET', `/api/tickets/${t.id}/timeline`);
  const types = (tl.items as Json[]).map((e) => e.type);
  expect(types).toContain('item_added');
  expect(types).toContain('item_changed');
  expect(types).toContain('item_removed');
});

test('QL-02 manager overrides a price / gives a discount with a reason (audited); front desk and technician get 403; custom line OK for FD', async ({ page }) => {
  const s = await freshShop('US', 'QL2');
  await setOnlyRate(s.owner.ctx, 8875);
  const svc = await createService(s.owner.ctx, { name: 'Battery', price: price(8999, 'USD') });
  const mgr = await member(s, 'MANAGER');
  const fd = await member(s, 'FRONT_DESK');
  const tech = await member(s, 'TECHNICIAN');
  const t = await checkIn(fd.ctx);
  const add = await addLine(fd.ctx, t.id, { item: { kind: 'SERVICE', serviceId: svc.id } });
  expect(add.status).toBe(201);
  const line = add.body.items[0] as Json;

  for (const u of [fd, tech]) {
    const o = await patchLine(u.ctx, t.id, line.id, { priceOverride: { unitPriceMinor: 5000, reason } });
    expect(o.status, 'override without pos.discount').toBe(403);
    const d = await patchLine(u.ctx, t.id, line.id, { discount: { percentBp: 1000, reason } });
    expect(d.status, 'discount without pos.discount').toBe(403);
    const withAdd = await addLine(u.ctx, t.id, { item: { kind: 'SERVICE', serviceId: svc.id }, discount: { amountMinor: 100, reason } });
    expect(withAdd.status).toBe(403);
    expect((await patchLine(u.ctx, t.id, line.id, { quantity: 2 })).status, 'quantity is fine').toBe(200);
  }
  const custom = await addCustom(fd.ctx, t.id, 'Data backup', 2500, 'USD');
  expect(custom.items.at(-1)).toMatchObject({ kind: 'CUSTOM', unitPriceMinor: 2500 });

  // Reason required.
  const noReason = await patchLine(mgr.ctx, t.id, line.id, { discount: { percentBp: 1000 } });
  expect(noReason.status).toBe(400);
  // Manager: override 8999 → 7999 (price match) then 10% discount (goodwill) at quantity 2.
  const o = await patchLine(mgr.ctx, t.id, line.id, { priceOverride: { unitPriceMinor: 7999, reason } });
  expect(o.status, JSON.stringify(o.body)).toBe(200);
  const d = await patchLine(mgr.ctx, t.id, line.id, { discount: { percentBp: 1000, reason: { code: 'GOODWILL' } } });
  expect(d.status, JSON.stringify(d.body)).toBe(200);
  const l = (d.body.items as Json[]).find((i) => i.id === line.id)!;
  // gross 15998; discount 10% = 1599.8 → 1600; net 14398; tax 1277.82 → 1278; total 15676
  expect(l).toMatchObject({ listUnitPriceMinor: 8999, unitPriceMinor: 7999, grossMinor: 15998, discountMinor: 1600, discountPercentBp: 1000, netMinor: 14398, taxMinor: 1278, totalMinor: 15676 });
  const over = await patchLine(mgr.ctx, t.id, line.id, { discount: { amountMinor: 20000, reason } });
  expect(over.status).toBe(400);
  expect(JSON.stringify(over.body)).toMatch(/Discount can.t be more than the line amount/);
  const actions = (await auditEvents(s.owner.ctx)).map((e) => e.action);
  expect(actions).toContain('ticket_item.price_overridden');
  expect(actions).toContain('ticket_item.discounted');

  // UI: front desk sees no price/discount controls (R6); the line shows "was $89.99" and "−10%".
  await signInContext(page, fd.email);
  await page.goto(`/tickets/${t.id}`);
  const quote = page.getByRole('region', { name: 'Quote' });
  await expect(quote.getByText(/was \$89\.99/)).toBeVisible();
  await expect(quote.getByText(/−10%|-10%/)).toBeVisible();
  await page.screenshot({ path: shot3('ql-02-override-discount'), fullPage: true });
});

test('QL-03 US 8.875% exclusive totals match hand calculation (odd cents, quantity 3, discount)', async () => {
  const s = await freshShop('US', 'QL3');
  await setOnlyRate(s.owner.ctx, 8875);
  const t = await checkIn(s.owner.ctx);
  await addCustom(s.owner.ctx, t.id, 'Screen', 12999, 'USD');
  await addCustom(s.owner.ctx, t.id, 'Cable', 1995, 'USD', { quantity: 3, taxClass: 'GOODS' });
  const r = await addCustom(s.owner.ctx, t.id, 'Labour', 1000, 'USD');
  const d = await patchLine(s.owner.ctx, t.id, r.items[2].id, { discount: { percentBp: 1000, reason } });
  expect(d.status).toBe(200);
  const it = await items(s.owner.ctx, t.id);
  // Screen 12999 → tax 1153.66 → 1154 → 14153; Cable 5985 → 531.17 → 531 → 6516; Labour 1000 − 100 = 900 → 79.88 → 80 → 980.
  expect(it.items.map((i: Json) => [i.netMinor, i.taxMinor, i.totalMinor])).toEqual([
    [12999, 1154, 14153],
    [5985, 531, 6516],
    [900, 80, 980],
  ]);
  expect(it.totals).toMatchObject({ currency: 'USD', pricesIncludeTax: false, subtotalMinor: 19884, discountTotalMinor: 100, taxTotalMinor: 1765, totalMinor: 21649 });
  // M1: the displayed Subtotal is the gross (19984); gross − discount + tax = total.
  expect(it.totals.grossSubtotalMinor).toBe(19984);
  expect(it.totals.grossSubtotalMinor - it.totals.discountTotalMinor + it.totals.taxTotalMinor).toBe(it.totals.totalMinor);
  expect(it.totals.taxLines).toEqual([expect.objectContaining({ rateMilliPct: 8875, taxMinor: 1765 })]);
  // Ticket list column (quoteTotal) shows the same total.
  const detail = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(detail.quote.total).toMatchObject({ amountMinor: 21649 });
});

test('QL-04 UK 20% VAT inclusive (seeded Camden shop) matches hand calculation', async ({ page }) => {
  const uk = await apiAs('owner.uk@demo.test');
  const t = await checkIn(uk);
  await addCustom(uk, t.id, 'Screen £129.99', 12999, 'GBP');
  await addCustom(uk, t.id, 'Case', 2400, 'GBP', { quantity: 2, taxClass: 'GOODS' });
  const it = await items(uk, t.id);
  // Inclusive: 12999 → net round(12999/1.2 = 10832.5) = 10833, VAT 2166; 4800 → net 4000, VAT 800.
  expect(it.items.map((i: Json) => [i.netMinor, i.taxMinor, i.totalMinor])).toEqual([
    [10833, 2166, 12999],
    [4000, 800, 4800],
  ]);
  expect(it.totals).toMatchObject({ currency: 'GBP', pricesIncludeTax: true, subtotalMinor: 14833, taxTotalMinor: 2966, totalMinor: 17799, grossSubtotalMinor: 17799 });
  await signInContext(page, 'owner.uk@demo.test');
  await page.goto(`/tickets/${t.id}`);
  const quote = page.getByRole('region', { name: 'Quote' });
  await expect(quote.getByText('£177.99').first()).toBeVisible();
  await expect(quote.getByText(/includes VAT/i).first()).toBeVisible();
  await expect(quote.getByText('£29.66').first()).toBeVisible();
  // M1: Subtotal / Total, then "Includes VAT 20%" (the old "Subtotal (excl. tax)" net row is gone).
  const totals = quote.getByRole('region', { name: 'Totals' });
  await expect(totals.getByText('Subtotal', { exact: true })).toBeVisible();
  await expect(totals.getByText('Subtotal (excl. tax)')).toHaveCount(0);
  await expect(totals.getByText('Includes VAT 20%')).toBeVisible();
  await page.screenshot({ path: shot3('ql-04-uk-inclusive'), fullPage: true });
});

test('QL-05 PK GST 18% + services 16% exclusive, whole rupees (incl. a 7% discount)', async () => {
  const pk = await apiAs('owner.pk@demo.test');
  const t = await checkIn(pk);
  const a = await addCustom(pk, t.id, 'Screen service', 499900, 'PKR', { taxClass: 'SERVICES' });
  expect(a.items[0]).toMatchObject({ rateMilliPct: 16000, taxMinor: 80000, totalMinor: 579900 }); // 799.84 → Rs 800
  await addCustom(pk, t.id, 'Battery part', 125000, 'PKR', { taxClass: 'GOODS' });
  const c = await addCustom(pk, t.id, 'Labour', 99900, 'PKR', { taxClass: 'SERVICES' });
  const d = await patchLine(pk, t.id, c.items[2].id, { discount: { percentBp: 700, reason } });
  expect(d.status, JSON.stringify(d.body)).toBe(200);
  const it = await items(pk, t.id);
  // Battery 1250 × 18% = 225; Labour 999 − 7% (69.93 → 70) = 929, × 16% = 148.64 → 149.
  expect(it.items.map((i: Json) => [i.discountMinor, i.netMinor, i.taxMinor, i.totalMinor])).toEqual([
    [0, 499900, 80000, 579900],
    [0, 125000, 22500, 147500],
    [7000, 92900, 14900, 107800],
  ]);
  for (const i of it.items as Json[]) for (const k of ['netMinor', 'taxMinor', 'totalMinor', 'discountMinor']) expect(i[k] % 100, `${k} whole rupees`).toBe(0);
  expect(it.totals).toMatchObject({ currency: 'PKR', subtotalMinor: 717800, discountTotalMinor: 7000, taxTotalMinor: 117400, totalMinor: 835200 });
  // M1: gross 724800 − discount 7000 + tax 117400 = 835200.
  expect(it.totals.grossSubtotalMinor - it.totals.discountTotalMinor + it.totals.taxTotalMinor).toBe(it.totals.totalMinor);
  // Tax rows grouped by rate, descending.
  expect(it.totals.taxLines.map((r: Json) => [r.rateMilliPct, r.taxMinor])).toEqual([
    [18000, 22500],
    [16000, 94900],
  ]);
});

test('QL-06 pricing locked after Collected (409 TICKET_CLOSED), unlocked on reopen', async ({ page }) => {
  const s = await freshShop('US', 'QL6');
  const t = await checkIn(s.owner.ctx);
  // Sprint 5: a priced ticket can't be collected before checkout (collect guard, BALANCE_DUE) and invoiced lines stay
  // locked after reopen (E27, covered by 42 LOCK-01). A no-charge line keeps this test about the CLOSED lock.
  const r = await addCustom(s.owner.ctx, t.id, 'Fix', 0, 'USD');
  expect((await setStatus(s.owner.ctx, t.id, s.statuses['Ready for pickup'].id)).status).toBe(200);
  // Ready still editable.
  expect((await patchLine(s.owner.ctx, t.id, r.items[0].id, { quantity: 2 })).status).toBe(200);
  expect((await setStatus(s.owner.ctx, t.id, s.statuses['Collected'].id)).status).toBe(200);
  const locked = await addLine(s.owner.ctx, t.id, { item: { kind: 'CUSTOM', description: 'x', unitPrice: price(100, 'USD') } });
  expect(locked.status).toBe(409);
  expect(locked.body.code).toBe('TICKET_CLOSED');
  expect((await patchLine(s.owner.ctx, t.id, r.items[0].id, { quantity: 3 })).body.code).toBe('TICKET_CLOSED');
  expect((await items(s.owner.ctx, t.id)).canEdit).toBe(false);
  await signInContext(page, s.owner.email);
  await page.goto(`/tickets/${t.id}`);
  await expect(page.getByRole('region', { name: 'Quote' }).getByRole('combobox', { name: 'Add a service or part' })).toHaveCount(0);
  const re = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/reopen`, { reason: 'Came back' });
  expect(re.status, JSON.stringify(re.body)).toBeLessThan(300);
  expect((await patchLine(s.owner.ctx, t.id, r.items[0].id, { quantity: 3 })).status).toBe(200);
});

test('QL-07 quote out of date after editing a sent quote; estimate → line; stale itemsVersion → 409', async ({ page }) => {
  const s = await freshShop('US', 'QL7');
  const t = await checkIn(s.owner.ctx, { estimate: { amountMinor: 12000, currency: 'USD' } });
  const before = await items(s.owner.ctx, t.id);
  expect(before.quote.source).toBe('estimate');
  expect(before.quote.total).toMatchObject({ amountMinor: 12000 });
  // Sending needs lines.
  const empty = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/quote/send`, { itemsVersion: before.itemsVersion, copyOnly: true });
  expect(empty.status).toBe(409);
  expect(empty.body.code).toBe('QUOTE_EMPTY');

  await signInContext(page, s.owner.email);
  await page.goto(`/tickets/${t.id}`);
  const quote = page.getByRole('region', { name: 'Quote' });
  await quote.getByRole('button', { name: 'Turn estimate into a line' }).click();
  await expect(quote.getByText('Repair estimate', { exact: true })).toBeVisible();
  await expect(quote.getByText(/Original estimate \$120/)).toBeVisible();
  const conv = await items(s.owner.ctx, t.id);
  expect(conv.items).toHaveLength(1);
  expect(conv.items[0]).toMatchObject({ kind: 'CUSTOM', description: 'Repair estimate', unitPriceMinor: 12000, taxClass: 'SERVICES' });
  expect(conv.quote.source).toBe('lines');
  const editEstimate = await call(s.owner.ctx, 'PATCH', `/api/tickets/${t.id}`, { version: (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`)).version, estimate: { amountMinor: 1, currency: 'USD' } });
  expect(editEstimate.status).toBe(409);

  const sent = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/quote/send`, { itemsVersion: conv.itemsVersion, copyOnly: true });
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  // Stale itemsVersion.
  const stale = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: conv.itemsVersion - 1, item: { kind: 'CUSTOM', description: 'x', unitPrice: price(100, 'USD') } });
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('STALE_RECORD');
  await addCustom(s.owner.ctx, t.id, 'Extra part found', 3000, 'USD');
  const ood = await items(s.owner.ctx, t.id);
  expect(ood.quote).toMatchObject({ isOutOfDate: true, outOfDateSince: 'sent', outOfDateFromTotalMinor: 12000 });
  await page.reload();
  await expect(quote.getByText(/Changed since Q1 was sent/)).toBeVisible();
  await expect(quote.getByRole('button', { name: /Send updated quote/ })).toBeVisible();
  await page.screenshot({ path: shot3('ql-07-out-of-date'), fullPage: true });
});

test('QL-08 check-in Quote section: a service added at check-in arrives as a line (and the estimate is refused alongside)', async () => {
  const s = await freshShop('US', 'QL8');
  const svc = await createService(s.owner.ctx, { name: 'Diagnostic', price: price(2500, 'USD') });
  const t = await checkIn(s.owner.ctx, { items: [{ item: { kind: 'SERVICE', serviceId: svc.id } }] });
  const it = await items(s.owner.ctx, t.id);
  expect(it.items[0]).toMatchObject({ kind: 'SERVICE', unitPriceMinor: 2500 });
  const both = await call(s.owner.ctx, 'POST', '/api/tickets', {
    issues: [{ code: 'SCREEN_CRACKED' }],
    customerId: t.customer.id,
    deviceId: t.device.id,
    items: [{ item: { kind: 'SERVICE', serviceId: svc.id } }],
    estimate: { amountMinor: 100, currency: 'USD' },
  });
  expect(both.status).toBe(400);
  // Ticket statuses unaffected helper (keeps statusesByName import used).
  expect(Object.keys(await statusesByName(s.owner.ctx))).toContain('Received');
});
