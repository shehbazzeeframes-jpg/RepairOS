import { expect, test } from '@playwright/test';
import { sql } from './support/stack';
import { call, ok, type Json } from './support/sprint2';
import { expectLedger, uniq } from './support/sprint4';
import { creditNoteNumbers, custom, item, k, pl, reopen, sellOk, session, shop5, ticketWith, type Shop5 } from './support/sprint5qa';

/**
 * Sprint 5 QA: voids and refunds on the real stack (story §6.1–§6.2, §7 SA1.5–SA1.6, E16–E20, RF2).
 * Σ movements = on-hand after every money operation.
 */

const inv = (ctx: Json['ctx'], id: string) => ok(ctx, 'GET', `/api/invoices/${id}`);
const voidIt = (ctx: Json['ctx'], id: string, reason = 'WRONG_ITEMS') => call(ctx, 'POST', `/api/invoices/${id}/void`, { reason }, k());
const refundable = (ctx: Json['ctx'], id: string) => ok(ctx, 'GET', `/api/invoices/${id}/refundable`);

async function refund(s: Shop5, ctx: Json['ctx'], invoiceId: string, lines: Json[], tenders: Json[], extra: Json = {}) {
  const r = await refundable(s.owner.ctx, invoiceId);
  return call(ctx, 'POST', `/api/invoices/${invoiceId}/refunds`, { sessionId: s.sessionId, version: r.version, lines, reason: 'FAULTY', tenders, ...extra }, k());
}

/** The credit the API would give for `lines` (asks with no tenders: 400 REFUND_TENDER_MISMATCH carries the amount). */
async function creditFor(s: Shop5, invoiceId: string, lines: Json[]): Promise<number> {
  const r = await refund(s, s.owner.ctx, invoiceId, lines, []);
  expect(r.body.code, JSON.stringify(r.body)).toBe('REFUND_TENDER_MISMATCH');
  return r.body.details.paidOutMinor as number;
}

/** Moves an invoice (and its checkout payments) back in time; test setup only (triggers off for this statement). */
function age(invoiceId: string, minutes: number) {
  sql(`set session_replication_role = replica;
    update invoices set "issuedAt" = "issuedAt" - interval '${minutes} minutes' where id='${invoiceId}';
    update payments set "createdAt" = "createdAt" - interval '${minutes} minutes' where "invoiceId"='${invoiceId}';`);
}

test('VOID-01 front desk voids own sale within 10 minutes: VOID keeps its number, stock back, cash leaves expected', async () => {
  const s = await shop5('GB', 'Void', 5000);
  const p = await item(s.owner.ctx, 'GBP', uniq('UK case'), 2500, 5);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(p.id, 2)] }, [{ method: 'CASH', amountMinor: 5000, tenderedMinor: 5000 }]);
  expectLedger(p.id, 3);
  const d = await inv(s.fd.ctx, sale.invoice.id);
  expect(d.actions.void).toMatchObject({ allowed: true, reason: null });
  expect(d.actions.void.until).not.toBeNull();
  expect(d.actions.refund).toBe(false);
  const v = await voidIt(s.fd.ctx, sale.invoice.id);
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  expect(v.body).toMatchObject({ status: 'VOID', number: 1, numberDisplay: 'INV-00001', balanceDueMinor: 0 });
  expect((v.body.payments as Json[]).every((x) => x.voided)).toBe(true);
  expectLedger(p.id, 5);
  // Again → INVOICE_VOID / already void.
  const again = await voidIt(s.owner.ctx, sale.invoice.id);
  expect(again.status).toBe(409);
  // Expected cash: the float only (cash taken then given back).
  expect((await session(s.owner.ctx, s.sessionId)).expectedCashMinor).toBe(5000);
  // The next sale gets INV-00002: the void kept its number (gapless).
  const next = await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(p.id)] });
  expect(next.invoice.number).toBe(2);
  // Payment on a void invoice → INVOICE_VOID.
  const pay = await call(s.fd.ctx, 'POST', `/api/invoices/${sale.invoice.id}/payments`, { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 100, tenderedMinor: 100 }] }, k());
  expect(pay.body.code).toBe('INVOICE_VOID');
  expectLedger(p.id, 4);
});

test('VOID-02 void rules: not_creator, too_late (FD > 10 min), manager any time while open, has_refunds, session_closed', async () => {
  const s = await shop5('US', 'VoidRules');
  const cart = { lines: [custom('Labour', 3000, 'SERVICES')] };
  // Another person's sale: FD can't void it.
  const mgrSale = await sellOk(s.manager.ctx, s.sessionId, cart);
  const notMine = await voidIt(s.fd.ctx, mgrSale.invoice.id);
  expect(notMine.status).toBe(409);
  expect(notMine.body.code).toBe('VOID_NOT_ALLOWED');
  expect(JSON.stringify(notMine.body)).toContain('not_creator');
  // FD's own sale, 11 minutes old → too_late; the manager still can.
  const fdSale = await sellOk(s.fd.ctx, s.sessionId, cart);
  age(fdSale.invoice.id, 11);
  const late = await voidIt(s.fd.ctx, fdSale.invoice.id);
  expect(late.body.code).toBe('VOID_NOT_ALLOWED');
  expect(JSON.stringify(late.body)).toContain('too_late');
  expect((await inv(s.fd.ctx, fdSale.invoice.id)).actions.void).toMatchObject({ allowed: false, reason: 'too_late' });
  expect((await voidIt(s.manager.ctx, fdSale.invoice.id)).status).toBe(200);
  // FD's own sale at 9 minutes → still allowed.
  const nine = await sellOk(s.fd.ctx, s.sessionId, cart);
  age(nine.invoice.id, 9);
  expect((await voidIt(s.fd.ctx, nine.invoice.id)).status).toBe(200);
  // A refunded invoice can't be voided (has_refunds).
  const refunded = await sellOk(s.owner.ctx, s.sessionId, cart);
  const lineId = refunded.invoice.lines[0].id;
  expect((await refund(s, s.owner.ctx, refunded.invoice.id, [{ invoiceLineId: lineId, amountMinor: 500 }], [{ method: 'CASH', amountMinor: 500 }])).status).toBe(201);
  const hr = await voidIt(s.owner.ctx, refunded.invoice.id);
  expect(JSON.stringify(hr.body)).toContain('has_refunds');
  // A later payment also blocks a void.
  const cust = await ok(s.owner.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Lou', lastName: 'Later', phones: [], email: `${Date.now()}.${Math.random().toString(36).slice(2, 6)}@qa.test` });
  const partly = await sellOk(s.manager.ctx, s.sessionId, { ...cart, customerId: cust.id }, [{ method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 }], { leaveBalance: { reason: 'PAY_NEXT_VISIT' } });
  await ok(s.fd.ctx, 'POST', `/api/invoices/${partly.invoice.id}/payments`, { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 500, tenderedMinor: 500 }] }, k());
  expect(JSON.stringify((await voidIt(s.owner.ctx, partly.invoice.id)).body)).toContain('has_refunds');
  // Close the session: no more voids, even for the owner (E18) → refund instead.
  const fresh = await sellOk(s.owner.ctx, s.sessionId, cart);
  const chk = await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: 0 });
  await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: chk.expectedCashMinor, leftInDrawerMinor: 0 }, k());
  const closed = await voidIt(s.owner.ctx, fresh.invoice.id);
  expect(closed.body.code).toBe('VOID_NOT_ALLOWED');
  expect(JSON.stringify(closed.body)).toContain('session_closed');
});

test('VOID-03 void of a ticket sale: collection undone, lines unlock, deposits back on the ticket, timeline', async () => {
  const s = await shop5('US', 'VoidTicket');
  const t = await ticketWith(s, [{ description: 'Camera', priceMinor: 7000, taxClass: 'SERVICES' }], { ready: false });
  await ok(s.fd.ctx, 'POST', `/api/tickets/${t.id}/deposits`, { sessionId: s.sessionId, tender: { method: 'CASH', amountMinor: 2000, tenderedMinor: 2000 } }, k());
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: s.statuses['Ready for pickup'].id });
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] }, 'exact-cash', { collect: { ticketIds: [t.id] } });
  expect(sale.invoice.depositsAppliedMinor).toBe(2000);
  expect((await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`)).status.systemRole).toBe('COLLECTED');
  expect((await voidIt(s.fd.ctx, sale.invoice.id, 'WRONG_CUSTOMER')).status).toBe(200);
  const after = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(after.status.name).toBe('Ready for pickup');
  expect(after.payment).toMatchObject({ state: 'DEPOSIT', depositNetMinor: 2000, invoice: null });
  const tl = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`);
  const pr = (tl.items as Json[]).filter((e) => e.type === 'payment_recorded').map((e) => e.data.action);
  expect(pr).toEqual(expect.arrayContaining(['deposit', 'checkout', 'void']));
  expect((tl.items as Json[]).some((e) => e.type === 'payment_recorded' && e.data.collectionUndone === true)).toBe(true);
  // Re-check out: the deposit is applied again.
  const re = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] });
  expect(re.invoice).toMatchObject({ depositsAppliedMinor: 2000, totalMinor: 7000, paidMinor: 7000 });
});

test('REF-01 refund by quantity with and without restock; proportional amounts add back to the line exactly (UK)', async () => {
  const s = await shop5('GB', 'RefQty');
  const p = await item(s.owner.ctx, 'GBP', uniq('UK cable'), 999, 10);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(p.id, 3)] }, [{ method: 'CARD', amountMinor: 2997, cardLast4: '4242' }]);
  const line = sale.invoice.lines[0];
  expectLedger(p.id, 7);
  // FD can't refund, can't read refundable.
  expect((await call(s.fd.ctx, 'GET', `/api/invoices/${sale.invoice.id}/refundable`)).status).toBe(403);
  expect((await refund(s, s.fd.ctx, sale.invoice.id, [{ invoiceLineId: line.id, quantity: 1, restock: true }], [{ method: 'CARD', amountMinor: 999 }])).status).toBe(403);
  const rf = await refundable(s.owner.ctx, sale.invoice.id);
  expect(rf.lines[0]).toMatchObject({ remainingQty: 3, isTracked: true, isTicketPart: false, restockDefault: true });
  expect(rf.originalTenders[0]).toMatchObject({ method: 'CARD', cardLast4: '4242', refundableMinor: 2997 });
  // More than remaining → REFUND_EXCEEDS. Money out > credit → REFUND_TENDER_MISMATCH.
  expect((await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: line.id, quantity: 4 }], [{ method: 'CARD', amountMinor: 3996 }])).body.code).toBe('REFUND_EXCEEDS');
  const one = await creditFor(s, sale.invoice.id, [{ invoiceLineId: line.id, quantity: 1 }]);
  const tooMuch = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: line.id, quantity: 1 }], [{ method: 'CARD', amountMinor: one + 1 }]);
  expect(tooMuch.body.code, 'money out > credit').toBe('REFUND_TENDER_MISMATCH');
  const r1 = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: line.id, quantity: 1, restock: true }], [{ method: 'CARD', amountMinor: one, cardLast4: '4242' }]);
  expect(r1.status, JSON.stringify(r1.body)).toBe(201);
  expect(r1.body).toMatchObject({ kind: 'INVOICE', numberDisplay: 'CN-00001', totalMinor: one });
  expectLedger(p.id, 8);
  // Two more, one without restock (the last one).
  const r2 = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: line.id, quantity: 2, restock: false }], [{ method: 'CASH', amountMinor: 2997 - one }]);
  expect(r2.status, JSON.stringify(r2.body)).toBe(201);
  expect(r2.body.numberDisplay).toBe('CN-00002');
  expectLedger(p.id, 8);
  const all = [r1.body, r2.body];
  expect(all.reduce((a, r) => a + r.totalMinor, 0)).toBe(line.totalMinor);
  expect(all.reduce((a, r) => a + r.taxMinor, 0), 'tax credited = line tax').toBe(line.taxMinor);
  expect(all.reduce((a, r) => a + r.netMinor, 0)).toBe(line.netMinor);
  const d = await inv(s.owner.ctx, sale.invoice.id);
  expect(d).toMatchObject({ status: 'REFUNDED', creditedMinor: 2997, refundedMinor: 2997, balanceDueMinor: 0, totalMinor: 2997 });
  // The original invoice's lines and totals never change (RF1.9).
  expect(d.lines[0]).toMatchObject({ quantity: 3, totalMinor: line.totalMinor, refundedQuantity: 3 });
  // Nothing left → any refund is REFUND_EXCEEDS.
  expect((await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: line.id, quantity: 1 }], [{ method: 'CASH', amountMinor: 999 }])).body.code).toBe('REFUND_EXCEEDS');
  // Stock effects list on the invoice: SALE −3, SALE_RETURN +1 with CN-00001.
  expect(d.stockEffects).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'SALE', quantity: -3 }), expect.objectContaining({ kind: 'SALE_RETURN', quantity: 1, creditNote: 'CN-00001' })]));
});

test('REF-01b refunding 1 of 3 × £9.99 credits £9.99 (the line total in proportion), not £10.00', async () => {
  // BUG-02: refundLineAmounts slices net and tax separately with largest remainder (packages/contracts/src/
  // sales-helpers.ts:500-502), so both round up on the first unit: net 8.33 + VAT 1.67 = £10.00 for a £9.99 item.
  test.fail(true, 'BUG-02 partial quantity refund total is not the proportional line total');
  const s = await shop5('GB', 'RefUnit');
  const p = await item(s.owner.ctx, 'GBP', uniq('UK cable'), 999, 10);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(p.id, 3)] }, [{ method: 'CARD', amountMinor: 2997, cardLast4: '4242' }]);
  const one = await creditFor(s, sale.invoice.id, [{ invoiceLineId: sale.invoice.lines[0].id, quantity: 1 }]);
  expect(one, 'credit for one £9.99 cable').toBe(999);
});

test('REF-02 amount refund on a repair line: tax split at the original rate, ticket shows refunded, lines stay locked', async () => {
  const s = await shop5('GB', 'RefAmt');
  const t = await ticketWith(s, [{ description: 'Screen repair', priceMinor: 8900 }]);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] }, 'exact-cash', { collect: { ticketIds: [t.id] } });
  const line = sale.invoice.lines[0];
  // Change the VAT rate afterwards: the credit still uses the snapshot 20 %.
  const rates = (await ok(s.owner.ctx, 'GET', '/api/shop/tax-rates')).items as Json[];
  const rate0 = rates[0]!;
  await ok(s.owner.ctx, 'PATCH', `/api/shop/tax-rates/${rate0.id}`, { version: rate0.version, rateMilliPct: 17500 });
  const restock = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: line.id, amountMinor: 2000, restock: true }], []);
  expect(restock.status, 'a part-price refund cannot restock').toBe(400);
  const r = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: line.id, amountMinor: 2000 }], [{ method: 'CASH', amountMinor: 2000 }], { reason: 'REPAIR_NOT_SATISFACTORY' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  // £20 incl. 20 % → net 16.67, VAT 3.33.
  expect(r.body).toMatchObject({ totalMinor: 2000, netMinor: 1667, taxMinor: 333 });
  expect(r.body.lines[0]).toMatchObject({ quantity: 0, rateMilliPct: 20000, restockedQuantity: 0 });
  const d = await inv(s.owner.ctx, sale.invoice.id);
  expect(d).toMatchObject({ status: 'PARTIALLY_REFUNDED', creditedMinor: 2000 });
  const tk = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(tk.status.systemRole).toBe('COLLECTED');
  expect(tk.payment.refunds).toEqual([expect.objectContaining({ numberDisplay: 'CN-00001', totalMinor: 2000 })]);
  // Refund the rest → ticket REFUNDED, warranty of that line REFUNDED.
  const rest = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: line.id, quantity: 1 }], [{ method: 'CASH', amountMinor: 6900 }]);
  expect(rest.status, JSON.stringify(rest.body)).toBe(201);
  expect(rest.body.totalMinor).toBe(6900);
  const tk2 = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(tk2.payment.state).toBe('REFUNDED');
  expect((await inv(s.owner.ctx, sale.invoice.id)).lines[0].warranty.status).toBe('REFUNDED');
});

test('REF-03 money out never exceeds money in; a balance due is reduced first; tenders proposed newest first', async () => {
  const s = await shop5('US', 'RefBal');
  const cust = await ok(s.owner.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Bea', lastName: 'Balance', phones: [], email: `${Date.now()}.${Math.random().toString(36).slice(2, 6)}@qa.test` });
  const sale = await sellOk(s.manager.ctx, s.sessionId, { lines: [custom('Board work', 3000, 'SERVICES'), custom('Diag', 3000, 'SERVICES')], customerId: cust.id }, [{ method: 'CASH', amountMinor: 2000, tenderedMinor: 2000 }], {
    leaveBalance: { reason: 'BUSINESS_ACCOUNT' },
  });
  const l1 = (sale.invoice.lines as Json[])[0]!;
  // Paid 20, owes 40. Refunding a 30 line: credit 30 reduces the balance first → nothing is paid out.
  const rf = await refundable(s.owner.ctx, sale.invoice.id);
  expect(rf).toMatchObject({ balanceDueMinor: 4000, maxPayOutMinor: 2000 });
  const paidOut = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: l1.id, quantity: 1 }], [{ method: 'CASH', amountMinor: 1000 }]);
  expect(paidOut.body.code).toBe('REFUND_TENDER_MISMATCH');
  const r = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: l1.id, quantity: 1 }], []);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body).toMatchObject({ totalMinor: 3000, balanceReducedMinor: 3000, paidOutMinor: 0 });
  const d = await inv(s.owner.ctx, sale.invoice.id);
  expect(d).toMatchObject({ balanceDueMinor: 1000, creditedMinor: 3000, status: 'PARTIALLY_REFUNDED' });
  // Second line: credit 30, balance 10 → 10 reduced, 20 paid out (exactly the money taken).
  const l2 = (sale.invoice.lines as Json[])[1]!;
  const r2 = await refund(s, s.owner.ctx, sale.invoice.id, [{ invoiceLineId: l2.id, quantity: 1 }], [{ method: 'CASH', amountMinor: 2000 }]);
  expect(r2.status, JSON.stringify(r2.body)).toBe(201);
  expect(r2.body).toMatchObject({ balanceReducedMinor: 1000, paidOutMinor: 2000 });
  const net = Number(sql(`select coalesce(sum("amountMinor"),0) from payments where "invoiceId"='${sale.invoice.id}'`));
  expect(net, 'money in − money out').toBe(0);
  // Original tenders newest first.
  const multi = await sellOk(s.owner.ctx, s.sessionId, { lines: [custom('Two tender', 5000, 'SERVICES')] }, [
    { method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 },
    { method: 'CARD', amountMinor: 4000, cardLast4: '5555' },
  ]);
  const tenders = (await refundable(s.owner.ctx, multi.invoice.id)).originalTenders as Json[];
  expect(tenders.map((x) => x.method)).toHaveLength(2);
  const times = tenders.map((x) => Date.parse(x.at));
  expect(times[0]).toBeGreaterThanOrEqual(times[1]!);
});

test('REF-04 credit notes: own gapless sequence under 5 parallel refunds, stale version, later session, ticket part restock default off', async () => {
  const s = await shop5('PK', 'RefSeq');
  const p = await item(s.owner.ctx, 'PKR', uniq('PK cover'), 33500, 20);
  const sales: Json[] = [];
  for (let i = 0; i < 5; i++) sales.push(await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(p.id, 3)] }));
  expectLedger(p.id, 5);
  // 3 × Rs 335 = Rs 1,005, GST 18 % = 180.90 → Rs 181. Refund 1 unit of each line in parallel.
  const line0 = sales[0]!.invoice.lines[0];
  expect(line0).toMatchObject({ netMinor: 100500, taxMinor: 18100, totalMinor: 118600 });
  const rs = await Promise.all(
    sales.map(async (x) => {
      const r = await refundable(s.owner.ctx, x.invoice.id);
      const unit = Math.round(r.lines[0].totalMinor / 3 / 100) * 100;
      return { x, r, unit };
    }),
  );
  const out = await Promise.all(
    rs.map(({ x, r }) =>
      call(s.owner.ctx, 'POST', `/api/invoices/${x.invoice.id}/refunds`, { sessionId: s.sessionId, version: r.version, lines: [{ invoiceLineId: r.lines[0].invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: 0 + 1 }] }, k()),
    ),
  );
  // Tender amount must equal the credit; the wrong amount (Rs 0.01) is refused and burns no CN number.
  expect(out.every((o) => o.status === 400)).toBe(true);
  expect(creditNoteNumbers(s.shop.id)).toEqual([]);
  const dry = await call(s.owner.ctx, 'POST', `/api/invoices/${sales[0]!.invoice.id}/refunds`, { sessionId: s.sessionId, version: rs[0]!.r.version, lines: [{ invoiceLineId: rs[0]!.r.lines[0].invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [] }, k());
  expect(dry.body.code).toBe('REFUND_TENDER_MISMATCH');
  // 1 of 3 units of Rs 1,186: largest remainder gives the first unit the extra rupee → Rs 396 (whole rupees).
  const oneUnit = dry.body.details.paidOutMinor as number;
  expect(oneUnit).toBe(39600);
  const good = await Promise.all(
    rs.map(({ x, r }) =>
      call(s.owner.ctx, 'POST', `/api/invoices/${x.invoice.id}/refunds`, { sessionId: s.sessionId, version: r.version, lines: [{ invoiceLineId: r.lines[0].invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: oneUnit }] }, k()),
    ),
  );
  expect(good.map((g) => g.status), JSON.stringify(good.map((g) => g.body.code))).toEqual([201, 201, 201, 201, 201]);
  expect(creditNoteNumbers(s.shop.id)).toEqual([1, 2, 3, 4, 5]);
  for (const g of good) for (const f of ['netMinor', 'taxMinor', 'totalMinor']) expect(g.body[f] % 100, `${f} whole rupees`).toBe(0);
  expectLedger(p.id, 10);
  // Stale sheet: the version from before the refund → STALE_RECORD.
  const stale = await call(s.owner.ctx, 'POST', `/api/invoices/${sales[0]!.invoice.id}/refunds`, { sessionId: s.sessionId, version: rs[0]!.r.version, lines: [{ invoiceLineId: rs[0]!.r.lines[0].invoiceLineId, quantity: 1 }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: oneUnit }] }, k());
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('STALE_RECORD');
  // The other two units of invoice 1 add back to the line exactly (largest remainder).
  const rest = await refundable(s.owner.ctx, sales[0]!.invoice.id);
  const restCredit = rest.lines[0].remainingAmountMinor as number;
  expect(oneUnit + restCredit).toBe(118600);
  // A refund in a later session: money out is recorded in the session open now.
  const chk = await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: 0 });
  await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: chk.expectedCashMinor, leftInDrawerMinor: 0 }, k());
  const first = s.sessionId;
  await reopen(s, 0);
  const later = await call(s.owner.ctx, 'POST', `/api/invoices/${sales[0]!.invoice.id}/refunds`, { sessionId: s.sessionId, version: rest.version, lines: [{ invoiceLineId: rest.lines[0].invoiceLineId, quantity: 2, restock: true }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: restCredit }] }, k());
  expect(later.status, JSON.stringify(later.body)).toBe(201);
  expect(later.body.session.id).not.toBe(first);
  expect(later.body.exceedsExpectedCash, 'the new drawer holds Rs 0').toBe(true);
  expectLedger(p.id, 12);
  // A ticket part line: restock default OFF (it was fitted in the device).
  const part = await item(s.owner.ctx, 'PKR', uniq('PK lcd'), 500000, 3, { kind: 'PART' });
  const t = await ticketWith(s, [{ description: 'Fit', priceMinor: 100000 }], { ready: false });
  const items = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/items`);
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: items.itemsVersion, item: { kind: 'PART', productId: part.id }, quantity: 1 });
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: s.statuses['Ready for pickup'].id });
  const ts = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] });
  expectLedger(part.id, 2);
  const tr = await refundable(s.owner.ctx, ts.invoice.id);
  const partLine = (tr.lines as Json[]).find((l) => l.description === part.name)!;
  expect(partLine).toMatchObject({ isTicketPart: true, restockDefault: false, isTracked: true });
  const pr = await call(s.owner.ctx, 'POST', `/api/invoices/${ts.invoice.id}/refunds`, { sessionId: s.sessionId, version: tr.version, lines: [{ invoiceLineId: partLine.invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: partLine.totalMinor }] }, k());
  expect(pr.status, JSON.stringify(pr.body)).toBe(201);
  expectLedger(part.id, 3);
  expect(creditNoteNumbers(s.shop.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});
