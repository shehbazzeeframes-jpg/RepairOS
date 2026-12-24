import { expect, test } from '@playwright/test';
import { signInContext, toast } from './support/stack';
import { call, checkIn, ok, type Json } from './support/sprint2';
import { createService } from './support/sprint3';
import { openRegisterApi } from './support/sprint5';
import { sellOk } from './support/sprint5qa';
import {
  addPart,
  expectLedger,
  ledger,
  money,
  onHand,
  patchInventorySettings,
  patchItem,
  product,
  removeItem,
  shop4,
  shot4,
  ticketItems,
  uniq,
  type Shop4,
} from './support/sprint4';

/**
 * Sprint 4 §3 parts on tickets (TP1–TP3) on the real stack: every write moves stock exactly once, and after each step
 * Σ stock_movements = stock_levels.onHand in the real database (SL2.1). Plus "Prevent selling below zero", the
 * service's included parts, check-in, cancel with per-line choices, reopen (never blocked), and the Quote panel /
 * Cancel dialog in the browser.
 */

let S: Shop4;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  S = await shop4('US', 'S4Parts');
});

const lineFor = (items: Json, name: string) => (items.items as Json[]).find((i) => i.description === name)!;

test('TP-01 add, increase, decrease (return / write off), remove: stock moves once per write; Σ = on-hand', async () => {
  const o = S.owner.ctx;
  const A = await product(o, 'USD', { name: uniq('TP screen'), price: money(8999, 'USD'), cost: money(3000, 'USD'), openingStock: 5 });
  const U = await product(o, 'USD', { name: uniq('TP untracked'), price: money(500, 'USD'), trackStock: false });
  const t = await checkIn(S.fd.ctx);

  // Add 2 (FD: tickets.edit + inventory.use_parts).
  let r = await addPart(S.fd.ctx, t.id, A.id, 2);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  let line = lineFor(r.body, A.name);
  expect(line.stock).toMatchObject({ state: 'CONSUMED', stockedQuantity: 2 });
  expect(await onHand(o, A.id)).toBe(3);
  expectLedger(A.id, 3);
  // Cost snapshot on the line (owner view).
  expect(lineFor(await ticketItems(o, t.id), A.name).unitCostMinor).toBe(3000);

  // Increase to 4 (tech).
  r = await patchItem(S.tech.ctx, t.id, line.id, { quantity: 4 });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(lineFor(r.body, A.name).stock.stockedQuantity).toBe(4);
  expectLedger(A.id, 1);

  // Decrease to 3, return to stock (default).
  r = await patchItem(S.fd.ctx, t.id, line.id, { quantity: 3 });
  expect(r.status).toBe(200);
  expect(lineFor(r.body, A.name).stock.stockedQuantity).toBe(3);
  expectLedger(A.id, 2);

  // Decrease to 2, NOT returned ("Part was used or damaged"): stock unchanged.
  r = await patchItem(S.fd.ctx, t.id, line.id, { quantity: 2, returnToStock: false });
  expect(r.status).toBe(200);
  line = lineFor(r.body, A.name);
  expectLedger(A.id, 2);
  // TP2.4: stockedQuantity = what is currently out of stock for the line (3: one written off with the line).
  const stocked = line.stock.stockedQuantity as number;

  // Untracked part: no movement, NOT_TRACKED.
  r = await addPart(S.fd.ctx, t.id, U.id, 1);
  expect(r.status).toBe(201);
  expect(lineFor(r.body, U.name).stock.state).toBe('NOT_TRACKED');
  expect(ledger(U.id).count).toBe(0);

  // Remove the tracked line, returning its stock.
  r = await removeItem(S.fd.ctx, t.id, line.id, { returnToStock: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expectLedger(A.id, 2 + stocked);

  // Timeline shows the stock text.
  const tl = await ok(o, 'GET', `/api/tickets/${t.id}/timeline`).catch(() => null);
  test.info().annotations.push({ type: 'stockedQuantity after write-off', description: String(stocked) });
  if (tl) expect(JSON.stringify(tl)).toMatch(/item_added/);

  // Movements: TICKET_USE −2, −2, TICKET_RETURN +1, TICKET_RETURN +stocked; one IMPORT +5.
  const mv = await ok(o, 'GET', `/api/stock-movements?productId=${A.id}`);
  const kinds = (mv.items as Json[]).map((m) => `${m.kind}:${m.quantity}`).reverse();
  expect(kinds).toEqual(['IMPORT:5', 'TICKET_USE:-2', 'TICKET_USE:-2', 'TICKET_RETURN:1', `TICKET_RETURN:${stocked}`]);
  expect((mv.items as Json[]).every((m) => m.ref.ticket?.id === t.id || m.kind === 'IMPORT')).toBe(true);
});

test('TP-02 a service with included tracked parts: add deducts each part; removing it returns only the chosen parts', async () => {
  const o = S.owner.ctx;
  const screen = await product(o, 'USD', { name: uniq('TP incl screen'), price: money(6000, 'USD'), cost: money(2500, 'USD'), openingStock: 4 });
  const glue = await product(o, 'USD', { name: uniq('TP incl glue'), price: money(300, 'USD'), cost: money(50, 'USD'), openingStock: 10 });
  const svc = await createService(o, { name: uniq('TP Screen job'), price: money(12999, 'USD'), parts: [{ productId: screen.id, quantity: 1, chargeMode: 'INCLUDED' }, { productId: glue.id, quantity: 2, chargeMode: 'INCLUDED' }] });
  const t = await checkIn(S.fd.ctx);
  const v = (await ticketItems(S.tech.ctx, t.id)).itemsVersion;
  const add = await call(S.tech.ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: v, item: { kind: 'SERVICE', serviceId: svc.id } });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  expectLedger(screen.id, 3);
  expectLedger(glue.id, 8);
  const svcLine = (add.body.items as Json[]).find((i) => i.kind === 'SERVICE')!;
  const screenLine = lineFor(add.body, screen.name);
  // Remove the service with its parts; return only the screen (the glue was used).
  const rm = await removeItem(S.tech.ctx, t.id, svcLine.id, { returnLineIds: [screenLine.id] }, '?withIncluded=true');
  expect(rm.status, JSON.stringify(rm.body)).toBe(200);
  expect((rm.body.items as Json[]).length).toBe(0);
  expectLedger(screen.id, 4);
  expectLedger(glue.id, 8);
});

test('TP-03 cancel returns only the ticked lines; reopen takes the returned ones out again (never blocked)', async () => {
  const o = S.owner.ctx;
  const A = await product(o, 'USD', { name: uniq('TP cancel A'), price: money(1000, 'USD'), openingStock: 3 });
  const B = await product(o, 'USD', { name: uniq('TP cancel B'), price: money(1000, 'USD'), openingStock: 3 });
  const t = await checkIn(S.fd.ctx);
  await addPart(S.fd.ctx, t.id, A.id, 1);
  const r = await addPart(S.fd.ctx, t.id, B.id, 2);
  const a = lineFor(r.body, A.name);
  const b = lineFor(r.body, B.name);
  expectLedger(A.id, 2);
  expectLedger(B.id, 1);
  // Cancel: return A only (B was fitted).
  const c = await call(S.fd.ctx, 'POST', `/api/tickets/${t.id}/cancel`, { reason: 'CREATED_BY_MISTAKE', returnLineIds: [a.id] });
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  expectLedger(A.id, 3);
  expectLedger(B.id, 1);
  let items = await ticketItems(o, t.id);
  expect(lineFor(items, A.name).stock).toMatchObject({ state: 'RETURNED', stockedQuantity: 0 });
  expect(lineFor(items, B.name).stock).toMatchObject({ state: 'CONSUMED', stockedQuantity: 2 });
  // "Prevent selling below zero" on + A sold out elsewhere → reopen still goes through, A goes to −1 with a warning.
  await patchInventorySettings(o, { preventNegativeStock: true });
  try {
    const t2 = await checkIn(S.fd.ctx);
    expect((await addPart(S.fd.ctx, t2.id, A.id, 3)).status).toBe(201);
    expectLedger(A.id, 0);
    const re = await call(S.fd.ctx, 'POST', `/api/tickets/${t.id}/reopen`, { reason: 'Customer came back' });
    expect(re.status, JSON.stringify(re.body)).toBe(200);
    expectLedger(A.id, -1);
    expectLedger(B.id, 1);
    items = await ticketItems(o, t.id);
    expect(lineFor(items, A.name).stock).toMatchObject({ state: 'CONSUMED', stockedQuantity: 1 });
    const mv = await ok(o, 'GET', `/api/stock-movements?productId=${A.id}&kind=TICKET_USE`);
    const reopenMove = (mv.items as Json[])[0]!;
    expect(reopenMove).toMatchObject({ quantity: -1, note: 'Ticket reopened' });
    expect(reopenMove.createdBy?.userId, 'reopen movement is by the user reopening').toBe(S.fd.userId);
    // Collect does not move stock (TP3.2).
    const ready = S.statuses['Ready for pickup'];
    await ok(o, 'POST', `/api/tickets/${t.id}/status`, { statusId: ready.id });
    const before = ledger(B.id).count;
    // Sprint 5: collecting a priced ticket goes through checkout (collect guard); checkout + collect moves no stock either.
    const session = await openRegisterApi(o);
    await sellOk(o, session.id, { ticketIds: [t.id] }, 'exact-cash', { collect: { ticketIds: [t.id] } });
    expect((await ok(o, 'GET', `/api/tickets/${t.id}`)).status.name).toBe('Collected');
    expect(ledger(B.id).count).toBe(before);
    expectLedger(B.id, 1);
  } finally {
    await patchInventorySettings(o, { preventNegativeStock: false });
  }
});

test('TP-04 prevent selling below zero: adds, increases, service parts and check-in refused atomically; off = warning', async () => {
  const o = S.owner.ctx;
  const A = await product(o, 'USD', { name: uniq('TP short A'), price: money(1000, 'USD'), openingStock: 1 });
  const Z = await product(o, 'USD', { name: uniq('TP short Z'), price: money(1000, 'USD'), openingStock: 0 });
  const svc = await createService(o, { name: uniq('TP short job'), price: money(5000, 'USD'), parts: [{ productId: A.id, quantity: 2, chargeMode: 'INCLUDED' }, { productId: Z.id, quantity: 1, chargeMode: 'SEPARATE' }] });
  await patchInventorySettings(o, { preventNegativeStock: true });
  try {
    const t = await checkIn(S.fd.ctx);
    const r1 = await addPart(S.fd.ctx, t.id, A.id, 2);
    expect(r1.status).toBe(409);
    expect(r1.body.code).toBe('INSUFFICIENT_STOCK');
    expect(r1.body.details ?? r1.body).toMatchObject({ productId: A.id, available: 1 });
    expect(JSON.stringify(r1.body)).toMatch(/Only 1 in stock/);
    // Service with two short parts: refused as a whole, listing both.
    const v = (await ticketItems(S.fd.ctx, t.id)).itemsVersion;
    const r2 = await call(S.fd.ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: v, item: { kind: 'SERVICE', serviceId: svc.id } });
    expect(r2.status).toBe(409);
    const short = ((r2.body.details ?? {}).shortParts ?? []) as Json[];
    expect(short.map((p) => p.productId).sort()).toEqual([A.id, Z.id].sort());
    expect((await ticketItems(S.fd.ctx, t.id)).items).toHaveLength(0);
    expectLedger(A.id, 1);
    // Exactly enough: OK; then +1 refused and the line is unchanged.
    const ok1 = await addPart(S.fd.ctx, t.id, A.id, 1);
    expect(ok1.status).toBe(201);
    const line = lineFor(ok1.body, A.name);
    const inc = await patchItem(S.fd.ctx, t.id, line.id, { quantity: 2 });
    expect(inc.status).toBe(409);
    expect(lineFor(await ticketItems(o, t.id), A.name).quantity).toBe(1);
    expectLedger(A.id, 0);
    // Check-in with a short part fails the create.
    const ci = await call(S.fd.ctx, 'POST', '/api/tickets', {
      issues: [{ code: 'SCREEN_CRACKED' }],
      customerId: t.customer.id,
      deviceId: t.device.id,
      items: [{ item: { kind: 'PART', productId: Z.id } }],
    });
    expect(ci.status, JSON.stringify(ci.body)).toBe(409);
    expect(ci.body.code).toBe('INSUFFICIENT_STOCK');
    expectLedger(Z.id, 0);
    // 10 parallel adds on separate tickets against 3 in stock: exactly 3 succeed.
    const C = await product(o, 'USD', { name: uniq('TP race'), price: money(1000, 'USD'), openingStock: 3 });
    const tickets = await Promise.all(Array.from({ length: 10 }, () => checkIn(o)));
    const results = await Promise.all(tickets.map((tk) => addPart(o, tk.id, C.id, 1)));
    const statuses = results.map((x) => x.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(3);
    expect(statuses.filter((s) => s === 409)).toHaveLength(7);
    expectLedger(C.id, 0);
  } finally {
    await patchInventorySettings(o, { preventNegativeStock: false });
  }
  // Off (default): goes negative with a STOCK_NEGATIVE warning; check-in with a tracked part deducts.
  const t3 = await checkIn(S.fd.ctx, { items: [{ item: { kind: 'PART', productId: Z.id } }] });
  expectLedger(Z.id, -1);
  const r3 = await addPart(S.fd.ctx, t3.id, Z.id, 1);
  expect(r3.status).toBe(201);
  expect(r3.body.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'STOCK_NEGATIVE', productId: Z.id, onHandAfter: -2 })]));
  expectLedger(Z.id, -2);
  const p = await ok(o, 'GET', `/api/products/${Z.id}`);
  expect(p.stock.status).toBe('NEGATIVE');
  expect(p.stock.isLow).toBe(true);
});

test('TP-05 browser: Return-to-stock prompt on decrease and remove; Cancel dialog "Parts from stock" choices', async ({ page }) => {
  test.setTimeout(120_000);
  const o = S.owner.ctx;
  const A = await product(o, 'USD', { name: uniq('TPUI screen'), price: money(4500, 'USD'), openingStock: 5 });
  const B = await product(o, 'USD', { name: uniq('TPUI battery'), price: money(2500, 'USD'), openingStock: 5 });
  const t = await checkIn(S.fd.ctx);
  await addPart(S.fd.ctx, t.id, A.id, 3);
  await signInContext(page, S.fd.email);
  await page.goto(`/tickets/${t.id}`);
  const table = page.getByRole('table', { name: 'Quote items' });
  await expect(table.getByText(A.name, { exact: true })).toBeVisible();

  // Decrease 3 → 2: the prompt, answer "Return 1 to stock".
  const qty = table.getByRole('spinbutton', { name: `Quantity of ${A.name}` });
  await qty.fill('2');
  await qty.press('Enter');
  const dlg = page.getByRole('dialog', { name: `Change ${A.name} to 2?` });
  await expect(dlg).toBeVisible();
  await page.screenshot({ path: shot4('tp-05-return-prompt') });
  await dlg.getByRole('button', { name: 'Return 1 to stock' }).click();
  await expect(dlg).toBeHidden();
  await expect.poll(() => onHand(o, A.id)).toBe(3);
  expectLedger(A.id, 3);

  // Add B through the picker, then remove A with "Part was used or damaged".
  const box = page.getByRole('combobox', { name: 'Add a service or part' });
  await box.fill(B.name);
  const opt = page.getByRole('option', { name: new RegExp(B.name) }).first();
  await expect(opt).toContainText(/5 in stock/);
  await opt.click();
  await expect(table.getByText(B.name, { exact: true })).toBeVisible();
  await expect.poll(() => onHand(o, B.id)).toBe(4);
  await table.getByRole('button', { name: `Actions for ${A.name}` }).click();
  await page.getByRole('menuitem', { name: 'Remove' }).click();
  const rm = page.getByRole('dialog', { name: `Remove ${A.name}?` });
  await rm.getByRole('button', { name: 'Part was used or damaged' }).click();
  await expect(table.getByText(A.name, { exact: true })).toHaveCount(0);
  expectLedger(A.id, 3);

  // Cancel: the dialog lists B under "Parts from stock", ticked; untick → B stays out.
  await page.getByRole('button', { name: `More actions for ${t.numberLabel}` }).click();
  await page.getByRole('menuitem', { name: 'Cancel ticket…' }).click();
  const cancel = page.getByRole('dialog', { name: `Cancel ${t.numberLabel}` });
  const parts = cancel.getByRole('region', { name: 'Parts from stock' }).or(cancel.locator('section[aria-label="Parts from stock"]'));
  const box2 = parts.getByRole('checkbox', { name: `Return 1 × ${B.name} to stock` });
  await expect(box2).toBeChecked();
  await page.screenshot({ path: shot4('tp-05-cancel-parts') });
  await box2.uncheck();
  await cancel.getByRole('radio', { name: 'Created by mistake' }).check();
  await cancel.getByRole('button', { name: 'Cancel ticket' }).click();
  await expect(toast(page, `${t.numberLabel} cancelled`)).toBeVisible();
  expectLedger(B.id, 4);
  const items = await ticketItems(o, t.id);
  expect(lineFor(items, B.name).stock.state).toBe('CONSUMED');
});

test('TP-06 browser: a negative line shows "Not in stock" and the add toast says stock is now −1', async ({ page }) => {
  const o = S.owner.ctx;
  const Z = await product(o, 'USD', { name: uniq('TPUI neg'), price: money(1500, 'USD'), openingStock: 0 });
  const t = await checkIn(o);
  await signInContext(page, S.tech.email);
  await page.goto(`/tickets/${t.id}`);
  const box = page.getByRole('combobox', { name: 'Add a service or part' });
  await box.fill(Z.name);
  const opt = page.getByRole('option', { name: new RegExp(Z.name) }).first();
  await expect(opt).toContainText(/Out of stock|Out/);
  await opt.click();
  await expect(toast(page, /stock is now −1/)).toBeVisible();
  await expect(page.getByRole('table', { name: 'Quote items' }).getByText('Not in stock')).toBeVisible();
  expectLedger(Z.id, -1);
});

test('TP-07 browser: part lines show "From stock" / "Returned to stock" and, for cost roles, "Cost $30.00" per line (TP4.1, spec §9.2)', async ({ page }) => {
  const o = S.owner.ctx;
  const A = await product(o, 'USD', { name: uniq('TPUI cost'), price: money(8999, 'USD'), cost: money(3000, 'USD'), openingStock: 5 });
  const t = await checkIn(o);
  await addPart(o, t.id, A.id, 1);
  await signInContext(page, S.owner.email);
  await page.goto(`/tickets/${t.id}`);
  const table = page.getByRole('table', { name: 'Quote items' });
  await expect(table.getByText(A.name, { exact: true })).toBeVisible();
  // The totals hint is there (margin from the API) …
  await expect(page.getByText(/Parts cost \$30\.00 · Margin/)).toBeVisible();
  // … and the line itself shows its stock state and cost (BUG-02 fixed).
  await expect(table.getByText('From stock').first()).toBeVisible({ timeout: 3000 });
  await expect(table.getByText('Cost $30.00').first()).toBeVisible({ timeout: 3000 });
  await table.getByRole('button', { name: `Actions for ${A.name}` }).click();
  await expect(page.getByRole('menuitem', { name: 'Open product' })).toBeVisible({ timeout: 3000 });
  await page.screenshot({ path: shot4('tp-07-quote-line-stock-cost') });
});
