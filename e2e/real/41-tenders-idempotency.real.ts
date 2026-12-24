import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { sql } from './support/stack';
import { call, ok, type Json } from './support/sprint2';
import { expectLedger, patchInventorySettings, uniq } from './support/sprint4';
import { checkoutBody, creditNoteNumbers, custom, invoiceNumbers, item, k, pl, sell, sellOk, session, shop5 } from './support/sprint5qa';

/**
 * Sprint 5 QA: tenders, cash rounding, card details, idempotency and gapless numbers on the real stack
 * (story §4 PY1–PY2, §5.1, E1, E7, E15, E29; DoD "Numbers", "Idempotency", "No card number in any log").
 */

async function salesSettings(ctx: Json['ctx']) {
  return ok(ctx, 'GET', '/api/shop/sales-settings');
}
async function patchSales(ctx: Json['ctx'], body: Json) {
  const v = (await salesSettings(ctx)).version;
  return call(ctx, 'PATCH', '/api/shop/sales-settings', { version: v, ...body });
}

test('TND-01 cash rounding off by default; USD nearest 0.05 rounds only when cash settles the whole rest, never the invoice', async () => {
  const s = await shop5('US', 'Round');
  // US services default 0 %: custom SERVICES lines are untaxed, so the totals are exactly the prices.
  const cart98 = { lines: [custom('Labour 98', 2498, 'SERVICES')] };
  const cart97 = { lines: [custom('Labour 97', 2497, 'SERVICES')] };
  // Off: exact cash needed; 24.95 for 24.97 is short.
  const short = await sell(s.fd.ctx, s.sessionId, cart97, [{ method: 'CASH', amountMinor: 2497, tenderedMinor: 2495 }]);
  expect(short.status).toBe(400);
  expect(short.body.code).toBe('TENDER_INSUFFICIENT');
  const r = await patchSales(s.owner.ctx, { cashRoundingUnitMinor: 5 });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  // Invalid unit for USD (only 5) → 400.
  expect((await patchSales(s.owner.ctx, { cashRoundingUnitMinor: 10 })).status).toBe(400);
  const up = await sellOk(s.fd.ctx, s.sessionId, cart98, [{ method: 'CASH', amountMinor: 2498, tenderedMinor: 2500 }]);
  expect(up).toMatchObject({ cashRoundingMinor: 2, changeMinor: 0 });
  expect(up.invoice).toMatchObject({ totalMinor: 2498, status: 'PAID', balanceDueMinor: 0 });
  expect(up.invoice.payments[0]).toMatchObject({ method: 'CASH', amountMinor: 2498, roundingMinor: 2, tenderedMinor: 2500, changeMinor: 0 });
  const down = await sellOk(s.fd.ctx, s.sessionId, cart97, [{ method: 'CASH', amountMinor: 2497, tenderedMinor: 2495 }]);
  expect(down).toMatchObject({ cashRoundingMinor: -2, changeMinor: 0 });
  expect(down.invoice.totals.totalMinor).toBe(2497);
  // A part cash payment is never rounded; card never rounded.
  const split = await sellOk(s.fd.ctx, s.sessionId, cart98, [
    { method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 },
    { method: 'CARD', amountMinor: 1498, cardLast4: '4242' },
  ]);
  expect(split.cashRoundingMinor).toBe(0);
  expect((split.invoice.payments as Json[]).map((p) => p.roundingMinor)).toEqual([0, 0]);
  // Expected cash counts the rounding (RG3.3): 24.98 + 2 + 24.97 − 2 + 10.00 = 59.95.
  const sess = await session(s.owner.ctx, s.sessionId);
  expect(sess.expectedCashMinor).toBe(2500 + 2495 + 1000);
});

test('TND-02 PKR cash rounding Rs 5 / Rs 10 and whole-rupee tenders', async () => {
  const s = await shop5('PK', 'RoundPK');
  const cart = { lines: [custom('Flash', 298300, 'EXEMPT')] };
  // EXEMPT custom lines need pos.discount; the owner sells. Rs 2,983 exactly.
  const paisa = await sell(s.owner.ctx, s.sessionId, cart, [{ method: 'CASH', amountMinor: 298350, tenderedMinor: 298350 }]);
  expect(paisa.status, 'a paisa tender is refused').toBe(400);
  expect((await patchSales(s.owner.ctx, { cashRoundingUnitMinor: 5 })).status, 'Rs 0.05 is not a PKR unit').toBe(400);
  expect((await patchSales(s.owner.ctx, { cashRoundingUnitMinor: 1000 })).status).toBe(200);
  const ten = await sellOk(s.owner.ctx, s.sessionId, cart, [{ method: 'CASH', amountMinor: 298300, tenderedMinor: 300000 }]);
  // Rs 2,983 → Rs 2,980 (−3), change Rs 20.
  expect(ten).toMatchObject({ cashRoundingMinor: -300, changeMinor: 2000 });
  expect((await patchSales(s.owner.ctx, { cashRoundingUnitMinor: 500 })).status).toBe(200);
  const five = await sellOk(s.owner.ctx, s.sessionId, cart, [{ method: 'CASH', amountMinor: 298300, tenderedMinor: 298500 }]);
  expect(five).toMatchObject({ cashRoundingMinor: 200, changeMinor: 0 });
  expect(five.invoice.totals.totalMinor).toBe(298300);
});

test('TND-03 split tenders: cash + card + JazzCash, change only from cash, limits per tender', async () => {
  const s = await shop5('PK', 'Split');
  const st = await salesSettings(s.owner.ctx);
  const jazz = (st.otherPaymentMethods as Json[]).find((m) => m.label === 'JazzCash')!;
  const p = await item(s.owner.ctx, 'PKR', uniq('PK earbuds'), 500000, 5); // Rs 5,000 + 18 % = Rs 5,900
  const cart = { lines: [pl(p.id)] };
  // Card can't exceed what's left (400/409 PAYMENT_EXCEEDS_BALANCE).
  const over = await sell(s.fd.ctx, s.sessionId, cart, [{ method: 'CARD', amountMinor: 600000 }]);
  expect(over.body.code).toBe('PAYMENT_EXCEEDS_BALANCE');
  // An unknown / switched-off other method.
  const unknown = await sell(s.fd.ctx, s.sessionId, cart, [{ method: 'OTHER', otherMethodId: 'nope', amountMinor: 590000 }]);
  expect(unknown.body.code).toBe('PAYMENT_METHOD_UNKNOWN');
  const sale = await sellOk(s.fd.ctx, s.sessionId, cart, [
    { method: 'CARD', amountMinor: 200000, cardLast4: '1881', reference: 'AUTH 77812' },
    { method: 'OTHER', otherMethodId: jazz.id, amountMinor: 190000, reference: 'JC-55120931' },
    { method: 'CASH', amountMinor: 200000, tenderedMinor: 500000 },
  ]);
  expect(sale.changeMinor).toBe(300000);
  const pays = sale.invoice.payments as Json[];
  expect(pays).toHaveLength(3);
  expect(pays.map((x) => [x.method, x.methodLabel, x.amountMinor, x.changeMinor]).sort()).toEqual(
    [
      ['CARD', 'Card', 200000, null],
      ['CASH', 'Cash', 200000, 300000],
      ['OTHER', 'JazzCash', 190000, null],
    ].sort(),
  );
  expect(pays.find((x) => x.method === 'CARD')).toMatchObject({ cardLast4: '1881', reference: 'AUTH 77812' });
  // Two cards on one sale are allowed, each its own row.
  const two = await sellOk(s.fd.ctx, s.sessionId, cart, [
    { method: 'CARD', amountMinor: 300000, cardLast4: '1111' },
    { method: 'CARD', amountMinor: 290000, cardLast4: '2222' },
  ]);
  expect((two.invoice.payments as Json[]).map((x) => x.cardLast4).sort()).toEqual(['1111', '2222']);
  // Cash over-tender limit: total + 100,000 major units.
  const huge = await sell(s.fd.ctx, s.sessionId, cart, [{ method: 'CASH', amountMinor: 590000, tenderedMinor: 590000 + 100_000_00 + 100 }]);
  expect(huge.status).toBe(400);
  // Switch JazzCash off: old payments keep the label snapshot, the method is refused for new tenders.
  const methods = (st.otherPaymentMethods as Json[]).map((m) => ({ id: m.id, label: m.label, active: m.id === jazz.id ? false : m.active }));
  expect((await patchSales(s.owner.ctx, { otherPaymentMethods: methods })).status).toBe(200);
  const off = await sell(s.fd.ctx, s.sessionId, cart, [{ method: 'OTHER', otherMethodId: jazz.id, amountMinor: 590000 }]);
  expect(off.body.code).toBe('PAYMENT_METHOD_UNKNOWN');
  const again = await ok(s.owner.ctx, 'GET', `/api/invoices/${sale.invoice.id}`);
  expect((again.payments as Json[]).some((x) => x.methodLabel === 'JazzCash')).toBe(true);
  // A used method can only be switched off, not removed (G27).
  const removed = await patchSales(s.owner.ctx, { otherPaymentMethods: methods.filter((m) => m.id !== jazz.id) });
  expect(removed.status).toBe(409);
  expect(removed.body.code).toBe('PAYMENT_METHOD_IN_USE');
  expectLedger(p.id, 3);
});

test('TND-04 card: last 4 must be exactly 4 digits, a full card number is refused anywhere it could be typed, and never stored', async () => {
  const s = await shop5('US', 'Card');
  const cart = { lines: [custom('Diag', 4000, 'SERVICES')] };
  const pan = '4242 4242 4242 4242';
  const bad: [Json, number, string?][] = [
    [{ method: 'CARD', amountMinor: 4000, cardLast4: '42424' }, 400],
    [{ method: 'CARD', amountMinor: 4000, cardLast4: '42a2' }, 400],
    [{ method: 'CARD', amountMinor: 4000, cardLast4: '4242', reference: pan }, 400, 'CARD_NUMBER_NOT_ALLOWED'],
    [{ method: 'CARD', amountMinor: 4000, reference: '4242424242424242' }, 400, 'CARD_NUMBER_NOT_ALLOWED'],
    [{ method: 'CARD', amountMinor: 4000, reference: '4242-4242-4242-4242' }, 400, 'CARD_NUMBER_NOT_ALLOWED'],
    [{ method: 'CARD', amountMinor: 4000, cardLast4: '4242424242424242' }, 400],
  ];
  for (const [tender, status, code] of bad) {
    const r = await sell(s.fd.ctx, s.sessionId, cart, [tender]);
    expect(r.status, JSON.stringify(tender)).toBe(status);
    if (code) expect(r.body.code).toBe(code);
  }
  const st = await salesSettings(s.owner.ctx);
  const zelle = (st.otherPaymentMethods as Json[])[0]!;
  const viaOther = await sell(s.fd.ctx, s.sessionId, cart, [{ method: 'OTHER', otherMethodId: zelle.id, amountMinor: 4000, reference: '4242424242424242' }]);
  expect(viaOther.body.code).toBe('CARD_NUMBER_NOT_ALLOWED');
  // A ticket deposit and a refund tender are checked too.
  const sale = await sellOk(s.fd.ctx, s.sessionId, cart, [{ method: 'CARD', amountMinor: 4000, cardLast4: '4242', reference: 'APPR 004512' }]);
  const refundable = await ok(s.owner.ctx, 'GET', `/api/invoices/${sale.invoice.id}/refundable`);
  const rf = await call(
    s.owner.ctx,
    'POST',
    `/api/invoices/${sale.invoice.id}/refunds`,
    { sessionId: s.sessionId, version: refundable.version, lines: [{ invoiceLineId: refundable.lines[0].invoiceLineId, quantity: 1 }], reason: 'FAULTY', tenders: [{ method: 'CARD', amountMinor: 4000, reference: pan }] },
    k(),
  );
  expect(rf.body.code).toBe('CARD_NUMBER_NOT_ALLOWED');
  // Nothing anywhere holds 12+ digits in a row: payments, audit payloads, messages, idempotency keys.
  const hits = sql(`select
    (select count(*) from payments where "shopId"='${s.shop.id}' and (coalesce(reference,'') ~ '[0-9]{12}' or coalesce("cardLast4",'') ~ '[0-9]{5}'))
    + (select count(*) from audit_logs where "shopId"='${s.shop.id}' and regexp_replace(coalesce("before"::text, '') || coalesce("after"::text, ''), '[ -]', '', 'g') ~ '4242424242424242')
    + (select count(*) from sales_idempotency_keys where "shopId"='${s.shop.id}' and regexp_replace(coalesce("responseJson"::text, ''), '[ -]', '', 'g') ~ '4242424242424242')`);
  expect(Number(hits)).toBe(0);
  // API log (if the run captures it): no full card number either.
  const log = process.env.REAL_API_LOG;
  if (log && existsSync(log)) expect(readFileSync(log, 'utf8').replace(/[ -]/g, '')).not.toContain('4242424242424242');
});

test('TND-05 every money write needs an Idempotency-Key; replay returns the same invoice; another body is 422', async () => {
  const s = await shop5('GB', 'Idem');
  const p = await item(s.owner.ctx, 'GBP', uniq('UK fob'), 1200, 10);
  const body = await checkoutBody(s.fd.ctx, s.sessionId, { lines: [pl(p.id)] }, 'exact-cash');
  const none = await call(s.fd.ctx, 'POST', '/api/sales/checkout', body);
  expect(none.status).toBe(400);
  expect(none.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  const notUuid = await call(s.fd.ctx, 'POST', '/api/sales/checkout', body, { 'Idempotency-Key': 'abc' });
  expect(notUuid.status).toBe(400);
  const key = randomUUID();
  const first = await call(s.fd.ctx, 'POST', '/api/sales/checkout', body, { 'Idempotency-Key': key });
  expect(first.status).toBe(201);
  const second = await call(s.fd.ctx, 'POST', '/api/sales/checkout', body, { 'Idempotency-Key': key });
  expect(second.status).toBe(201);
  expect(second.body.invoice.id).toBe(first.body.invoice.id);
  expect(second.body.changeMinor).toBe(first.body.changeMinor);
  const other = await call(s.fd.ctx, 'POST', '/api/sales/checkout', { ...body, lines: [pl(p.id, 2)] }, { 'Idempotency-Key': key });
  expect(other.status).toBe(422);
  expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  expect(invoiceNumbers(s.shop.id)).toEqual([1]);
  expectLedger(p.id, 9);
  // Every other money route refuses a missing key too.
  const t = await ok(s.owner.ctx, 'GET', `/api/invoices/${first.body.invoice.id}`);
  const routes: [string, string, Json][] = [
    ['POST', `/api/registers/${s.registerId}/sessions`, { openingFloatMinor: 0 }],
    ['POST', `/api/register-sessions/${s.sessionId}/cash-movements`, { kind: 'PAY_IN', amountMinor: 100, reason: 'FLOAT_TOP_UP' }],
    ['POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: 0, leftInDrawerMinor: 0 }],
    ['POST', `/api/invoices/${t.id}/void`, { reason: 'WRONG_ITEMS' }],
    ['POST', `/api/invoices/${t.id}/payments`, { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 100, tenderedMinor: 100 }] }],
    ['POST', `/api/invoices/${t.id}/refunds`, { sessionId: s.sessionId, version: 1, lines: [{ invoiceLineId: t.lines[0].id, quantity: 1 }], reason: 'FAULTY', tenders: [] }],
  ];
  for (const [m, path, data] of routes) {
    const r = await call(s.owner.ctx, m as 'POST', path, data);
    expect(r.body.code, `${path} without a key`).toBe('IDEMPOTENCY_KEY_REQUIRED');
  }
  expect((await ok(s.owner.ctx, 'GET', `/api/invoices/${t.id}`)).status).toBe('PAID');
});

test('TND-06 10 parallel identical checkouts (double click / Wi-Fi retry) → one invoice, one stock movement', async () => {
  const s = await shop5('US', 'Burst');
  const p = await item(s.owner.ctx, 'USD', uniq('US clip'), 1500, 10);
  const body = await checkoutBody(s.fd.ctx, s.sessionId, { lines: [pl(p.id)] }, 'exact-cash');
  const key = { 'Idempotency-Key': randomUUID() };
  const rs = await Promise.all(Array.from({ length: 10 }, () => call(s.fd.ctx, 'POST', '/api/sales/checkout', body, key)));
  const ok201 = rs.filter((r) => r.status === 201);
  // Every attempt either returns the one invoice or a retryable conflict; never a second sale.
  expect(rs.every((r) => r.status === 201 || r.status === 409), rs.map((r) => `${r.status} ${r.body.code ?? ''}`).join(', ')).toBe(true);
  expect(ok201.length).toBeGreaterThan(0);
  expect(new Set(ok201.map((r) => r.body.invoice.id)).size).toBe(1);
  expect(invoiceNumbers(s.shop.id)).toEqual([1]);
  expect(Number(sql(`select count(*) from payments where "shopId"='${s.shop.id}'`))).toBe(1);
  expectLedger(p.id, 9);
});

test('TND-07 gapless invoice numbers under 20 parallel checkouts; failed sales burn no number; raised counter; prefix snapshot', async () => {
  const s = await shop5('GB', 'Gapless');
  const p = await item(s.owner.ctx, 'GBP', uniq('UK tag'), 500, 100);
  const body = await checkoutBody(s.fd.ctx, s.sessionId, { lines: [pl(p.id)] }, 'exact-cash');
  const bad = { ...body, tenders: [{ method: 'CASH', amountMinor: 500, tenderedMinor: 400 }] };
  const rs = await Promise.all(
    Array.from({ length: 24 }, (_, i) => call(s.fd.ctx, 'POST', '/api/sales/checkout', i % 6 === 5 ? bad : body, k())),
  );
  const codes = rs.map((r) => r.status);
  expect(codes.filter((c) => c === 201)).toHaveLength(20);
  expect(codes.filter((c) => c === 400)).toHaveLength(4);
  expect(invoiceNumbers(s.shop.id)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  expectLedger(p.id, 80);
  // Lower → 400 INVOICE_NUMBER_TOO_LOW; raise to 500 with a new prefix: old invoices keep "INV-".
  const low = await patchSales(s.owner.ctx, { nextInvoiceNumber: 5 });
  expect(low.status).toBe(400);
  expect(low.body.code).toBe('INVOICE_NUMBER_TOO_LOW');
  expect((await patchSales(s.owner.ctx, { nextInvoiceNumber: 500, invoicePrefix: 'CAM-' })).status).toBe(200);
  const next = await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(p.id)] });
  expect(next.invoice).toMatchObject({ number: 500, numberDisplay: 'CAM-00500' });
  const old = await ok(s.owner.ctx, 'GET', '/api/invoices?q=INV-00001');
  expect((old.items as Json[]).map((i) => i.numberDisplay)).toContain('INV-00001');
  // Lookup accepts any prefix (§5.1.4).
  const look = await ok(s.owner.ctx, 'GET', '/api/invoices/lookup?number=00500');
  expect(look).toMatchObject({ kind: 'invoice', numberDisplay: 'CAM-00500' });
  // A stock-blocked sale (prevent below zero) writes nothing and burns no number.
  await patchInventorySettings(s.owner.ctx, { preventNegativeStock: true });
  const few = await item(s.owner.ctx, 'GBP', uniq('UK rare'), 900, 1);
  const blocked = await sell(s.fd.ctx, s.sessionId, { lines: [pl(few.id, 2)] });
  expect(blocked.status).toBe(409);
  expect(blocked.body.code).toBe('INSUFFICIENT_STOCK');
  expectLedger(few.id, 1);
  const after = await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(few.id)] });
  expect(after.invoice.number).toBe(501);
  expectLedger(few.id, 0);
  expect(creditNoteNumbers(s.shop.id)).toEqual([]);
});

test('TND-08 no session: every tender needs an open session on the register (E8); a closed session is refused', async () => {
  const s = await shop5('US', 'NoSess');
  const cart = { lines: [custom('Labour', 1000, 'SERVICES')] };
  const card = [{ method: 'CARD', amountMinor: 1000, cardLast4: '4242' }];
  const missing = await sell(s.fd.ctx, 'cl_nosuchsession000000000', cart, card);
  expect([409, 404, 400]).toContain(missing.status);
  if (missing.status === 409) expect(missing.body.code).toBe('REGISTER_SESSION_REQUIRED');
  const counted = await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: 0 });
  await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: 0, leftInDrawerMinor: counted.defaultLeftInDrawerMinor }, k());
  const closed = await sell(s.fd.ctx, s.sessionId, cart, card);
  expect(closed.status).toBe(409);
  expect(closed.body.code).toBe('REGISTER_SESSION_CLOSED');
  expect(invoiceNumbers(s.shop.id)).toEqual([]);
});
