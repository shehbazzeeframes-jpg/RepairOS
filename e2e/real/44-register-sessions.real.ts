import { expect, test } from '@playwright/test';
import { signInContext, sql } from './support/stack';
import { call, ok, type Json } from './support/sprint2';
import { uniq } from './support/sprint4';
import { bar, mainRegister } from './support/sprint5';
import { custom, item, k, keysMatching, pl, reopen, sell, sellOk, session, shop5, shot5, ticketWith } from './support/sprint5qa';

/**
 * Sprint 5 QA: registers and sessions on the real stack (story §1 ST2, §2 RG1–RG5, E8–E13, G5). The Z-report is
 * checked against plain SQL sums of the session's own rows; front desk responses are searched for any expected-cash
 * field before the blind count (E11).
 */

const EXPECTED = /expected|overShort|variance|report$|^report|zReport|openingFloat/i;

test('REG-01 open → pay in / pay out → close with a blind count, attempts stored, note beyond the threshold, Z-report = Σ rows', async () => {
  const s = await shop5('US', 'Reg', 10000);
  const sid = s.sessionId;
  // A second open on the same register → REGISTER_SESSION_OPEN with who/when.
  const twice = await call(s.fd.ctx, 'POST', `/api/registers/${s.registerId}/sessions`, { openingFloatMinor: 0 }, k());
  expect(twice.status).toBe(409);
  expect(twice.body.code).toBe('REGISTER_SESSION_OPEN');
  expect(JSON.stringify(twice.body)).toContain(sid);
  // Technicians can't operate the register at all.
  expect((await call(s.tech.ctx, 'GET', `/api/register-sessions/${sid}`)).status).toBe(403);
  expect((await call(s.tech.ctx, 'POST', `/api/register-sessions/${sid}/cash-movements`, { kind: 'PAY_IN', amountMinor: 100, reason: 'FLOAT_TOP_UP' }, k())).status).toBe(403);
  // Pay in / out: reason must fit the kind, OTHER needs a note.
  const mv = (ctx: Json['ctx'], body: Json) => call(ctx, 'POST', `/api/register-sessions/${sid}/cash-movements`, body, k());
  expect((await mv(s.fd.ctx, { kind: 'PAY_IN', amountMinor: 100, reason: 'BANK_DEPOSIT' })).status).toBe(400);
  expect((await mv(s.fd.ctx, { kind: 'PAY_OUT', amountMinor: 100, reason: 'OTHER' })).status).toBe(400);
  expect((await mv(s.fd.ctx, { kind: 'PAY_OUT', amountMinor: 0, reason: 'SHOP_EXPENSE' })).status).toBe(400);
  const payIn = await mv(s.fd.ctx, { kind: 'PAY_IN', amountMinor: 2000, reason: 'CHANGE_FROM_BANK' });
  expect(payIn.status).toBe(201);
  expect(keysMatching(payIn.body, /expectedCash/), 'FD pay-in response has no expected cash').toEqual([]);
  const payOut = await mv(s.fd.ctx, { kind: 'PAY_OUT', amountMinor: 1500, reason: 'SHOP_EXPENSE', note: 'Milk and tea' });
  expect(payOut.status).toBe(201);
  // Sales: cash with change, card, a cash refund.
  const p = await item(s.owner.ctx, 'USD', uniq('US clip'), 1000, 10);
  const a = await sellOk(s.fd.ctx, sid, { lines: [pl(p.id, 2)] }, [{ method: 'CASH', amountMinor: 2000, tenderedMinor: 5000 }]);
  await sellOk(s.fd.ctx, sid, { lines: [pl(p.id)] }, [{ method: 'CARD', amountMinor: 1000, cardLast4: '4242' }]);
  const rf = await ok(s.owner.ctx, 'GET', `/api/invoices/${a.invoice.id}/refundable`);
  await ok(s.owner.ctx, 'POST', `/api/invoices/${a.invoice.id}/refunds`, { sessionId: sid, version: rf.version, lines: [{ invoiceLineId: rf.lines[0].invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: 1000 }] }, k());
  // Expected = 100 float + 20 in − 15 out + 20 sale − 10 refund = 115.00.
  const full = await session(s.owner.ctx, sid);
  expect(full.view).toBe('full');
  expect(full.expectedCashMinor).toBe(11500);
  const fromSql = Number(
    sql(`select 10000 + coalesce((select sum("amountMinor" + "roundingMinor") from payments where "sessionId"='${sid}' and method='CASH'),0)
      + coalesce((select sum(case when kind='PAY_IN' then "amountMinor" else -"amountMinor" end) from cash_movements where "sessionId"='${sid}'),0)`),
  );
  expect(fromSql).toBe(11500);
  // FD operator view: no expected cash, no X-report (blind).
  const fdView = await session(s.fd.ctx, sid);
  expect(fdView.view).toBe('operator');
  expect(keysMatching(fdView, /expected|overShort|openingFloat|openingVariance/i)).toEqual([]);
  expect(fdView.zReport).toBeNull();
  expect(fdView.myActivity.count).toBeGreaterThan(0);
  // Drawer check / large pay-out: FD gets only a boolean.
  const chk = await ok(s.fd.ctx, 'POST', `/api/register-sessions/${sid}/drawer-check`, { amountMinor: 20000 });
  expect(chk).toEqual({ exceedsExpectedCash: true });
  const big = await mv(s.fd.ctx, { kind: 'PAY_OUT', amountMinor: 20000, reason: 'BANK_DEPOSIT' });
  expect(big.status, 'allowed with a warning').toBe(201);
  expect(big.body.exceedsExpectedCash).toBe(true);
  expect(keysMatching(big.body, /expectedCash/)).toEqual([]);
  const mgrChk = await ok(s.manager.ctx, 'POST', `/api/register-sessions/${sid}/drawer-check`, { amountMinor: 100 });
  expect(mgrChk.expectedCashMinor).toBe(-8500);
  // Undo the bank deposit with a pay-in so the drawer is 115.00 again.
  expect((await mv(s.owner.ctx, { kind: 'PAY_IN', amountMinor: 20000, reason: 'OTHER', note: 'Deposit not made' })).status).toBe(201);
  // Blind close by FD: first count 100.00 (−15.00 short, above the $5 threshold → note required).
  const c1 = await ok(s.fd.ctx, 'POST', `/api/register-sessions/${sid}/close/check`, { countedCashMinor: 10000, cardTerminalTotalMinor: 1100 });
  expect(c1).toMatchObject({ expectedCashMinor: 11500, overShortMinor: -1500, noteRequired: true, attempts: 1, card: { recordedMinor: 1000, terminalTotalMinor: 1100, differenceMinor: 100 } });
  const c2 = await ok(s.fd.ctx, 'POST', `/api/register-sessions/${sid}/close/check`, { countedCashMinor: 11200 });
  expect(c2).toMatchObject({ overShortMinor: -300, noteRequired: false, attempts: 2 });
  const c3 = await ok(s.fd.ctx, 'POST', `/api/register-sessions/${sid}/close/check`, { countedCashMinor: 10000 });
  expect(c3.attempts).toBe(3);
  const noNote = await call(s.fd.ctx, 'POST', `/api/register-sessions/${sid}/close`, { countedCashMinor: 10000, leftInDrawerMinor: 5000 }, k());
  expect(noNote.status).toBe(400);
  expect(noNote.body.code).toBe('CASH_VARIANCE_NOTE_REQUIRED');
  const tooMuchLeft = await call(s.fd.ctx, 'POST', `/api/register-sessions/${sid}/close`, { countedCashMinor: 10000, leftInDrawerMinor: 10001, note: 'Short' }, k());
  expect(tooMuchLeft.status).toBe(400);
  const closed = await call(s.fd.ctx, 'POST', `/api/register-sessions/${sid}/close`, { countedCashMinor: 10000, leftInDrawerMinor: 5000, cardTerminalTotalMinor: 1100, note: 'Fifteen short, checked twice' }, k());
  expect(closed.status, JSON.stringify(closed.body)).toBe(200);
  const z = closed.body.zReport;
  expect(z, 'the closer gets the Z-report').toBeTruthy();
  // Z-report = Σ the session's rows.
  expect(z.sales.invoices).toEqual({ count: 2, totalMinor: 3000 });
  expect(z.sales.refunds).toEqual({ count: 1, totalMinor: 1000 });
  expect(z.sales.netSalesMinor).toBe(2000);
  expect(z.drawer).toMatchObject({ openingFloatMinor: 10000, cashSalesMinor: 2000, cashRefundsMinor: 1000, expectedMinor: 11500, countedMinor: 10000, overShortMinor: -1500, leftInDrawerMinor: 5000, removedMinor: 5000 });
  expect(z.drawer.payIns.map((x: Json) => x.amountMinor).sort()).toEqual([2000, 20000]);
  expect(z.drawer.payOuts.map((x: Json) => x.amountMinor).sort()).toEqual([1500, 20000]);
  expect(z.card).toEqual({ recordedMinor: 1000, terminalTotalMinor: 1100, differenceMinor: 100 });
  const cashT = (z.tenders as Json[]).find((t) => t.method === 'CASH')!;
  expect(cashT).toMatchObject({ takenMinor: 2000, refundedMinor: 1000, netMinor: 1000 });
  // Stored session: attempts, note, closer; the owner sees it all; the close columns can't be changed in SQL.
  const st = await session(s.owner.ctx, sid);
  expect(st).toMatchObject({ status: 'CLOSED', countedCashMinor: 10000, overShortMinor: -1500, closeNote: 'Fifteen short, checked twice', leftInDrawerMinor: 5000 });
  expect((st.countAttempts as Json[]).map((x) => x.countedMinor)).toEqual([10000, 11200, 10000]);
  expect(() => sql(`update register_sessions set "countedCashMinor" = 11500 where id='${sid}'`)).toThrow();
  // Closed session: no more money in it, no second close.
  expect((await mv(s.fd.ctx, { kind: 'PAY_IN', amountMinor: 100, reason: 'FLOAT_TOP_UP' })).body.code).toBe('REGISTER_SESSION_CLOSED');
  expect((await call(s.owner.ctx, 'POST', `/api/register-sessions/${sid}/close`, { countedCashMinor: 0, leftInDrawerMinor: 0 }, k())).body.code).toBe('REGISTER_SESSION_CLOSED');
  // Manager note on the closed session (append-only, reports.view); FD can't.
  expect((await call(s.fd.ctx, 'POST', `/api/register-sessions/${sid}/notes`, { body: 'Found $15 in the safe' })).status).toBe(403);
  expect((await call(s.manager.ctx, 'POST', `/api/register-sessions/${sid}/notes`, { body: 'Found $15 in the safe' })).status).toBeLessThan(300);
  // Next open: default = left in drawer ($50); counting $45 stores an opening variance of −$5.
  const reg = await mainRegister(s.owner.ctx);
  expect(reg.lastClosedSession).toMatchObject({ leftInDrawerMinor: 5000 });
  const next = await ok(s.fd.ctx, 'POST', `/api/registers/${s.registerId}/sessions`, { openingFloatMinor: 4500 }, k());
  const nextFull = await session(s.owner.ctx, next.id);
  expect(nextFull).toMatchObject({ number: 2, openingFloatMinor: 4500, openingVarianceMinor: -500 });
  expect(keysMatching(next, /openingVariance|expected/i), 'FD open response is blind too').toEqual([]);
});

test('REG-02 FD visibility: session list, Z-report print data only for a session they closed, register list and dashboard without expected cash', async () => {
  const s = await shop5('GB', 'RegVis', 5000);
  await sellOk(s.fd.ctx, s.sessionId, { lines: [custom('Labour', 2000)] });
  // History needs reports.view; FD gets only `mine=true` without amounts.
  expect((await call(s.fd.ctx, 'GET', '/api/register-sessions')).status).toBe(403);
  const fdMine = await ok(s.fd.ctx, 'GET', '/api/register-sessions?mine=true');
  expect(keysMatching(fdMine, /expected|overShort/i)).toEqual([]);
  // Register list and dashboard: no expected cash for FD; sales today only for reports.view.
  expect(keysMatching(await ok(s.fd.ctx, 'GET', '/api/registers'), /expected|float|leftInDrawer/i).filter((k2) => !/lastClosedSession/.test(k2))).toEqual([]);
  const fdDash = await ok(s.fd.ctx, 'GET', '/api/dashboard');
  expect(fdDash.sales).toBeTruthy();
  expect(fdDash.sales.salesToday).toBeUndefined();
  const ownerDash = await ok(s.owner.ctx, 'GET', '/api/dashboard');
  expect(ownerDash.sales.salesToday).toMatchObject({ netMinor: 2000, count: 1 });
  expect((await ok(s.tech.ctx, 'GET', '/api/dashboard')).sales ?? null, 'technician: no sales block').toBeNull();
  // Owner closes → another FD can't print that Z-report; FD who closes their own can.
  const z1 = await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: 7000 });
  await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: 7000, leftInDrawerMinor: z1.defaultLeftInDrawerMinor }, k());
  const notMine = await call(s.fd.ctx, 'GET', `/api/register-sessions/${s.sessionId}/print-data?paper=THERMAL_80`);
  expect(notMine.status).toBe(403);
  expect((await session(s.fd.ctx, s.sessionId)).zReport, 'operator view of a session closed by someone else').toBeNull();
  const own = await reopen(s, 5000);
  const c = await ok(s.fd.ctx, 'POST', `/api/register-sessions/${own}/close/check`, { countedCashMinor: 5000 });
  await ok(s.fd.ctx, 'POST', `/api/register-sessions/${own}/close`, { countedCashMinor: 5000, leftInDrawerMinor: c.defaultLeftInDrawerMinor }, k());
  const pd = await call(s.fd.ctx, 'GET', `/api/register-sessions/${own}/print-data?paper=THERMAL_80`);
  expect(pd.status, JSON.stringify(pd.body)).toBe(200);
  expect((await session(s.fd.ctx, own)).zReport).toBeTruthy();
  // The owner sees the history with over/short.
  const hist = await ok(s.owner.ctx, 'GET', '/api/register-sessions');
  expect((hist.items as Json[]).length).toBeGreaterThanOrEqual(2);
  expect((hist.items as Json[])[0]).toHaveProperty('overShortMinor');
});

test('REG-03 registers: max 3 active, unique names, archive blocked while open, archived can\'t be opened, restore', async () => {
  const s = await shop5('PK', 'Regs');
  expect((await call(s.fd.ctx, 'POST', '/api/registers', { name: 'Back office' })).status).toBe(403);
  const b = await ok(s.owner.ctx, 'POST', '/api/registers', { name: 'Back office' });
  expect((await call(s.owner.ctx, 'POST', '/api/registers', { name: 'back OFFICE' })).body.code).toBe('REGISTER_NAME_TAKEN');
  const c = await ok(s.owner.ctx, 'POST', '/api/registers', { name: 'Counter 2' });
  const fourth = await call(s.owner.ctx, 'POST', '/api/registers', { name: 'Counter 3' });
  expect(fourth.status).toBe(409);
  expect(fourth.body.code).toBe('REGISTER_LIMIT');
  expect((await call(s.owner.ctx, 'POST', `/api/registers/${s.registerId}/archive`)).body.code).toBe('REGISTER_HAS_OPEN_SESSION');
  // Two registers open at once, each with its own session; a sale in one doesn't show in the other.
  const sb = await ok(s.fd.ctx, 'POST', `/api/registers/${b.id}/sessions`, { openingFloatMinor: 0 }, k());
  await sellOk(s.fd.ctx, sb.id, { lines: [custom('Labour', 100000, 'SERVICES')] });
  const main = await session(s.owner.ctx, s.sessionId);
  expect(main.report.sales.invoices.count).toBe(0);
  expect((await session(s.owner.ctx, sb.id)).report.sales.invoices.count).toBe(1);
  expect((await ok(s.owner.ctx, 'POST', `/api/registers/${c.id}/archive`)).archivedAt).not.toBeNull();
  expect((await call(s.fd.ctx, 'POST', `/api/registers/${c.id}/sessions`, { openingFloatMinor: 0 }, k())).body.code).toBe('REGISTER_ARCHIVED');
  expect((await ok(s.owner.ctx, 'POST', '/api/registers', { name: 'Counter 3' })).name).toBe('Counter 3');
  expect((await call(s.owner.ctx, 'POST', `/api/registers/${c.id}/restore`)).body.code).toBe('REGISTER_LIMIT');
  // PKR float must be whole rupees.
  const reg3 = ((await ok(s.owner.ctx, 'GET', '/api/registers')).items as Json[]).find((r) => r.name === 'Counter 3')!;
  expect((await call(s.fd.ctx, 'POST', `/api/registers/${reg3.id}/sessions`, { openingFloatMinor: 50050 }, k())).status).toBe(400);
});

test('REG-04 close racing checkouts: each sale either lands in the Z-report or fails REGISTER_SESSION_CLOSED; nothing in between', async () => {
  const s = await shop5('US', 'Race');
  const p = await item(s.owner.ctx, 'USD', uniq('US tip'), 500, 50);
  const bodies = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const pv = await ok(s.fd.ctx, 'POST', '/api/sales/preview', { ticketIds: [], lines: [pl(p.id)] });
      return { sessionId: s.sessionId, ticketIds: [], lines: [pl(p.id)], expectedTotalMinor: pv.expectedTotalMinor, ticketItemsVersions: {}, tenders: [{ method: 'CASH', amountMinor: 500, tenderedMinor: 500 }] };
    }),
  );
  const closing = (async () => {
    await new Promise((r) => setTimeout(r, 150));
    return call(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: 0, leftInDrawerMinor: 0, note: 'Race test close' }, k());
  })();
  // Staggered every 60 ms around the close at 150 ms, so some commit before it and some after.
  const results = await Promise.all(bodies.map((b, i) => new Promise((r) => setTimeout(r, i * 60)).then(() => call(s.fd.ctx, 'POST', '/api/sales/checkout', b, k()))));
  const close = await closing;
  expect(close.status, JSON.stringify(close.body)).toBe(200);
  for (const r of results) {
    expect([201, 409], JSON.stringify(r.body)).toContain(r.status);
    if (r.status === 409) expect(r.body.code).toBe('REGISTER_SESSION_CLOSED');
  }
  const won = results.filter((r) => r.status === 201).length;
  const st = await session(s.owner.ctx, s.sessionId);
  expect(st.report.sales.invoices.count, 'Z-report counts exactly the sales that committed').toBe(won);
  expect(st.report.drawer.expectedMinor).toBe(won * 500);
  expect(Number(sql(`select count(*) from invoices where "sessionId"='${s.sessionId}'`))).toBe(won);
  test.info().annotations.push({ type: 'race', description: `${won} of 8 sales committed before the close` });
});

test('REG-05 settings: only settings.manage edits, FD reads payment methods, duplicate labels, variance threshold applies', async () => {
  const s = await shop5('GB', 'SalesSet');
  const st = await ok(s.fd.ctx, 'GET', '/api/shop/sales-settings');
  expect(st.otherPaymentMethods.map((m: Json) => m.label)).toEqual(['Bank transfer']);
  expect((await call(s.fd.ctx, 'PATCH', '/api/shop/sales-settings', { version: st.version, cashVarianceNoteThresholdMinor: 0 })).status).toBe(403);
  expect((await call(s.tech.ctx, 'GET', '/api/shop/sales-settings')).status).toBe(403);
  const dup = await call(s.owner.ctx, 'PATCH', '/api/shop/sales-settings', { version: st.version, otherPaymentMethods: [{ label: 'PayPal' }, { label: 'paypal' }] });
  expect([400, 409]).toContain(dup.status);
  const cashName = await call(s.owner.ctx, 'PATCH', '/api/shop/sales-settings', { version: st.version, otherPaymentMethods: [{ label: 'Cash' }] });
  expect([400, 409]).toContain(cashName.status);
  const nine = Array.from({ length: 9 }, (_, i) => ({ label: `M${i}` }));
  expect((await call(s.owner.ctx, 'PATCH', '/api/shop/sales-settings', { version: st.version, otherPaymentMethods: nine })).status).toBe(400);
  const up = await ok(s.owner.ctx, 'PATCH', '/api/shop/sales-settings', { version: st.version, cashVarianceNoteThresholdMinor: 0, refundPolicyText: 'This does not affect your statutory rights.' });
  expect((await call(s.owner.ctx, 'PATCH', '/api/shop/sales-settings', { version: st.version, emailReceiptByDefault: false })).body.code).toBe('STALE_RECORD');
  expect(up.cashVarianceNoteThresholdMinor).toBe(0);
  // Threshold 0: a 1p variance needs a note.
  const c = await ok(s.fd.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: 1 });
  expect(c).toMatchObject({ overShortMinor: 1, noteRequired: true });
  // A ticket sale shows on the register's session; audit of the settings change has field names, no free text.
  const t = await ticketWith(s, [{ description: 'Glass', priceMinor: 3000 }]);
  expect((await sell(s.fd.ctx, s.sessionId, { ticketIds: [t.id] })).status).toBe(201);
  const audits = (await ok(s.owner.ctx, 'GET', `/api/audit-events?from=${new Date(Date.now() - 864e5).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 864e5).toISOString().slice(0, 10)}&limit=100`)).items as Json[];
  const a = audits.find((x) => x.action === 'shop.sales_settings_updated');
  expect(a).toBeTruthy();
  expect(JSON.stringify(a)).not.toContain('statutory');
});

test('REG-06 UI: front desk sees no expected cash on the register page, the session page or the close dialog before counting', async ({ page }) => {
  const s = await shop5('US', 'RegUI', 10000);
  await sellOk(s.fd.ctx, s.sessionId, { lines: [custom('Labour', 2500)] });
  await signInContext(page, s.fd.email);
  for (const path of ['/sales/register', `/sales/register/sessions/${s.sessionId}`]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expect(page.getByText(/expected/i), `${path}: no expected cash for FD`).toHaveCount(0);
    await expect(page.getByText('$125.00'), `${path}: no drawer total`).toHaveCount(0);
  }
  await page.screenshot({ path: shot5('fd-session-operator-view') });
  await page.goto('/sales');
  await bar(page).getByRole('button', { name: 'Register actions' }).click();
  await page.getByRole('menuitem', { name: 'Close register…' }).click();
  const dialog = page.getByRole('dialog', { name: /^Close / });
  await expect(dialog.getByText('Count the cash in the drawer, then check it.')).toBeVisible();
  await expect(dialog.getByText(/expected|\$125\.00/i)).toHaveCount(0);
  await page.screenshot({ path: shot5('fd-close-blind-before-count') });
  await dialog.getByRole('textbox', { name: 'Counted cash' }).fill('125.00');
  await dialog.getByRole('button', { name: 'Check count' }).click();
  await expect(dialog.getByText(/\$125\.00/).first(), 'after the count the expected cash is revealed (RG3.2)').toBeVisible();
  await page.screenshot({ path: shot5('fd-close-after-count') });
});
