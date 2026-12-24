import { expect, test } from '@playwright/test';
import { sql } from './support/stack';
import { call, checkIn, ok, setStatus, type Json } from './support/sprint2';
import { addPart, expectLedger, ticketItems, uniq } from './support/sprint4';
import { checkoutBody, custom, item, k, pl, sell, sellOk, session, shop5, ticketWith, type Shop5 } from './support/sprint5qa';

/**
 * Sprint 5 QA: deposits, balance due / pay later, the collect guard, cancel with deposits and the line lock on the
 * real stack (story §4 PY3–PY5, §5.4, §6.3, E22–E28, R8/G8).
 */

const ticket = (ctx: Json['ctx'], id: string) => ok(ctx, 'GET', `/api/tickets/${id}`);
const cashTender = (amountMinor: number, tenderedMinor = amountMinor) => ({ method: 'CASH', amountMinor, tenderedMinor });

async function deposit(s: Shop5, ctx: Json['ctx'], ticketId: string, tender: Json, headers = k()) {
  return call(ctx, 'POST', `/api/tickets/${ticketId}/deposits`, { sessionId: s.sessionId, tender }, headers);
}

test('DEP-01 deposit cap: quote total minus deposits; per-currency cap without a quote (USD $100, GBP £100, PKR Rs 25,000)', async () => {
  for (const [country, cap] of [
    ['US', 10000],
    ['GB', 10000],
    ['PK', 2500000],
  ] as const) {
    const s = await shop5(country, `DepCap${country}`);
    const open = await checkIn(s.owner.ctx);
    const over = await deposit(s, s.fd.ctx, open.id, cashTender(cap + 100));
    expect(over.status, `${country} over cap: ${JSON.stringify(over.body)}`).toBe(400);
    expect(over.body.code).toBe('DEPOSIT_EXCEEDS_QUOTE');
    const at = await deposit(s, s.fd.ctx, open.id, cashTender(cap));
    expect(at.status, `${country} at cap: ${JSON.stringify(at.body)}`).toBe(201);
    const more = await deposit(s, s.fd.ctx, open.id, cashTender(100));
    expect(more.body.code, `${country} nothing left under the cap`).toBe('DEPOSIT_EXCEEDS_QUOTE');
  }
  // With lines: the line total is the cap; two deposits allowed; technicians can't take money.
  const s = await shop5('GB', 'DepQuote');
  const t = await ticketWith(s, [{ description: 'Back glass', priceMinor: 12900 }], { ready: false });
  expect((await deposit(s, s.fd.ctx, t.id, cashTender(5000, 6000))).body.changeMinor).toBe(1000);
  const tech = await deposit(s, s.tech.ctx, t.id, cashTender(1000));
  expect(tech.status).toBe(403);
  const over = await deposit(s, s.fd.ctx, t.id, { method: 'CARD', amountMinor: 8000, cardLast4: '4242' });
  expect(over.body.code).toBe('DEPOSIT_EXCEEDS_QUOTE');
  expect((await deposit(s, s.fd.ctx, t.id, { method: 'CARD', amountMinor: 7900, cardLast4: '4242' })).status).toBe(201);
  const after = await ticket(s.owner.ctx, t.id);
  expect(after.payment).toMatchObject({ state: 'DEPOSIT', depositNetMinor: 12900, maxDepositMinor: 0 });
  // Technician sees the payment state but no tender details (§0 special rules).
  const forTech = await ticket(s.tech.ctx, t.id);
  expect(forTech.payment.state).toBe('DEPOSIT');
  for (const d of forTech.payment.deposits as Json[]) expect([d.method, d.label, d.last4]).toEqual([null, null, null]);
  // The ticket list badge / filter.
  const list = await ok(s.owner.ctx, 'GET', '/api/tickets?payment=deposit');
  expect((list.items as Json[]).map((x) => x.id)).toContain(t.id);
  // Deposit on a closed ticket → TICKET_CLOSED.
  const done = await ticketWith(s, [{ description: 'Freebie', priceMinor: 0 }]);
  expect((await setStatus(s.owner.ctx, done.id, s.statuses.Collected.id)).status).toBeLessThan(300);
  expect((await deposit(s, s.fd.ctx, done.id, cashTender(100))).body.code).toBe('TICKET_CLOSED');
});

test('DEP-02 deposits applied at checkout, excess deposit returned (FD, pos.sell only), Z-report deposit rows', async () => {
  const s = await shop5('US', 'DepApply');
  const t = await ticketWith(s, [{ description: 'Charging port', priceMinor: 8000, taxClass: 'SERVICES' }], { ready: false });
  expect((await deposit(s, s.fd.ctx, t.id, cashTender(5000))).status).toBe(201);
  expect((await deposit(s, s.fd.ctx, t.id, { method: 'CARD', amountMinor: 3000, cardLast4: '4444' })).status).toBe(201);
  // The repair costs less in the end: change the line to 60.00, then ready.
  const items = await ticketItems(s.owner.ctx, t.id);
  const it = (items.items as Json[])[0]!;
  await ok(s.owner.ctx, 'PATCH', `/api/tickets/${t.id}/items/${it.id}`, { itemsVersion: items.itemsVersion, unitPriceMinor: 6000 });
  await setStatus(s.owner.ctx, t.id, s.statuses['Ready for pickup'].id);
  const body = await checkoutBody(s.fd.ctx, s.sessionId, { ticketIds: [t.id] }, []);
  const p = await ok(s.fd.ctx, 'POST', '/api/sales/preview', { ticketIds: [t.id], lines: [] });
  expect(p.totals).toMatchObject({ totalMinor: 6000, depositsAppliedMinor: 8000, amountToPayMinor: 0, depositReturnMinor: 2000 });
  // Without the return tender → REFUND_TENDER_MISMATCH; with it (cash) → issued, PAID, applied 8000, return −2000.
  const noReturn = await call(s.fd.ctx, 'POST', '/api/sales/checkout', body, k());
  expect(noReturn.body.code).toBe('REFUND_TENDER_MISMATCH');
  const sale = await ok(s.fd.ctx, 'POST', '/api/sales/checkout', { ...body, depositReturn: [{ method: 'CASH', amountMinor: 2000 }], collect: { ticketIds: [t.id] } }, k());
  expect(sale.invoice).toMatchObject({ totalMinor: 6000, depositsAppliedMinor: 8000, status: 'PAID', balanceDueMinor: 0, paidMinor: 6000 });
  expect((sale.invoice.payments as Json[]).map((x) => [x.kind, x.method, x.amountMinor])).toEqual([['DEPOSIT_RETURN', 'CASH', -2000]]);
  expect(sale.collectedTicketIds).toEqual([t.id]);
  const after = await ticket(s.owner.ctx, t.id);
  expect(after.payment.state).toBe('PAID');
  expect(after.status.systemRole).toBe('COLLECTED');
  // Drawer: +50 deposit cash − 20 returned; the card deposit never touches the drawer.
  const sess = await session(s.owner.ctx, s.sessionId);
  expect(sess.expectedCashMinor).toBe(3000);
  const rep = JSON.stringify(sess.report);
  expect(rep).toContain('8000'); // deposits taken
  expect(rep).toContain('2000'); // deposits returned
});

test('PAY-01 pay later: FD must pay in full; manager leaves a balance with a reason and a customer; later payments; parallel payers', async () => {
  const s = await shop5('GB', 'Later');
  const p = await item(s.owner.ctx, 'GBP', uniq('UK dock'), 6000, 5);
  const cust = await ok(s.owner.ctx, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Ada', lastName: 'Later', phones: [], email: `ada.${Date.now()}@qa.test` });
  const part = [cashTender(2000)];
  // FD: balance due not allowed.
  const fd = await sell(s.fd.ctx, s.sessionId, { lines: [pl(p.id)], customerId: cust.id }, part, { leaveBalance: { reason: 'PAY_NEXT_VISIT' } });
  expect(fd.status).toBe(403);
  const fd2 = await sell(s.fd.ctx, s.sessionId, { lines: [pl(p.id)], customerId: cust.id }, part);
  expect(fd2.status).toBe(409);
  expect(fd2.body.code).toBe('BALANCE_DUE_NOT_ALLOWED');
  // Manager without a customer → CUSTOMER_REQUIRED; with → PARTIALLY_PAID.
  const walkIn = await sell(s.manager.ctx, s.sessionId, { lines: [pl(p.id)] }, part, { leaveBalance: { reason: 'PAY_NEXT_VISIT' } });
  expect(walkIn.body.code).toBe('CUSTOMER_REQUIRED');
  const sale = await sellOk(s.manager.ctx, s.sessionId, { lines: [pl(p.id)], customerId: cust.id }, part, { leaveBalance: { reason: 'BUSINESS_ACCOUNT' } });
  const inv = sale.invoice as Json;
  expect(inv).toMatchObject({ status: 'PARTIALLY_PAID', balanceDueMinor: 4000, paidMinor: 2000, unpaidReason: 'BUSINESS_ACCOUNT' });
  // Balance-due list with the owed total; customer tab owes.
  const due = await ok(s.fd.ctx, 'GET', '/api/invoices?status=balance_due');
  expect((due.items as Json[]).map((x) => x.id)).toEqual([inv.id]);
  expect(due.owedTotalMinor).toBe(4000);
  expect((await ok(s.fd.ctx, 'GET', `/api/customers/${cust.id}/invoices`)).owedMinor).toBe(4000);
  // FD takes payment later: card can't exceed the balance, cash can (change).
  const pay = (ctx: Json['ctx'], tenders: Json[]) => call(ctx, 'POST', `/api/invoices/${inv.id}/payments`, { sessionId: s.sessionId, tenders }, k());
  const overCard = await pay(s.fd.ctx, [{ method: 'CARD', amountMinor: 4100 }]);
  expect(overCard.body.code).toBe('PAYMENT_EXCEEDS_BALANCE');
  expect((await pay(s.tech.ctx, [cashTender(100)])).status).toBe(403);
  // Two staff pay the rest at once: one wins, the other is refused with the new balance; never over-paid.
  const [a, b] = await Promise.all([pay(s.fd.ctx, [{ method: 'CARD', amountMinor: 4000, cardLast4: '9999' }]), pay(s.manager.ctx, [{ method: 'CARD', amountMinor: 4000, cardLast4: '8888' }])]);
  expect([a.status, b.status].sort()).toEqual([201, 409]);
  const after = await ok(s.owner.ctx, 'GET', `/api/invoices/${inv.id}`);
  expect(after).toMatchObject({ status: 'PAID', balanceDueMinor: 0, paidMinor: 6000 });
  const cashLater = await pay(s.fd.ctx, [cashTender(100, 500)]);
  expect(cashLater.body.code, 'nothing left to pay').toBe('PAYMENT_EXCEEDS_BALANCE');
  expectLedger(p.id, 4);
});

test('COL-01 collect guard: FD BALANCE_DUE; zero-total collects with no invoice; manager collects unpaid → UNPAID invoice in the session', async () => {
  const s = await shop5('US', 'Guard');
  const t = await ticketWith(s, [{ description: 'Logic board', priceMinor: 12900, taxClass: 'SERVICES' }]);
  const fd = await setStatus(s.fd.ctx, t.id, s.statuses.Collected.id);
  expect(fd.status).toBe(409);
  expect(fd.body.code).toBe('BALANCE_DUE');
  expect(fd.body.message).toContain('$129.00');
  // FD with "unpaid" → 403 (pos.allow_unpaid is O/M only).
  const fdUnpaid = await call(s.fd.ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: s.statuses.Collected.id, unpaid: { reason: 'PAY_NEXT_VISIT', sessionId: s.sessionId } }, k());
  expect(fdUnpaid.status).toBe(403);
  // Manager without a session → REGISTER_SESSION_REQUIRED; with → collected + UNPAID invoice.
  const noSess = await call(s.manager.ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: s.statuses.Collected.id, unpaid: { reason: 'PAY_NEXT_VISIT' } }, k());
  expect(noSess.body.code).toBe('REGISTER_SESSION_REQUIRED');
  const okc = await call(s.manager.ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: s.statuses.Collected.id, unpaid: { reason: 'BUSINESS_ACCOUNT', sessionId: s.sessionId } }, k());
  expect(okc.status, JSON.stringify(okc.body)).toBeLessThan(300);
  const after = await ticket(s.owner.ctx, t.id);
  expect(after.status.systemRole).toBe('COLLECTED');
  expect(after.payment.state).toBe('BALANCE_DUE');
  expect(after.payment.invoice).toMatchObject({ status: 'UNPAID', balanceDueMinor: 12900 });
  const inv = await ok(s.owner.ctx, 'GET', `/api/invoices/${after.payment.invoice.id}`);
  expect(inv.session.id).toBe(s.sessionId);
  // Owed block on the Z/X report.
  expect(JSON.stringify((await session(s.owner.ctx, s.sessionId)).report)).toContain('12900');
  // Zero-total (warranty / no charge) collects for FD, no invoice.
  const free = await ticketWith(s, [{ description: 'Re-seat cable', priceMinor: 0 }]);
  expect((await setStatus(s.fd.ctx, free.id, s.statuses.Collected.id)).status).toBeLessThan(300);
  expect((await ticket(s.owner.ctx, free.id)).payment).toMatchObject({ state: 'NONE', invoice: null });
  // Paid in full at checkout without collect → "Paid" badge, then FD may collect.
  const paid = await ticketWith(s, [{ description: 'Speaker', priceMinor: 3000, taxClass: 'SERVICES' }]);
  await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [paid.id] });
  expect((await ticket(s.owner.ctx, paid.id)).payment.state).toBe('PAID');
  expect((await setStatus(s.fd.ctx, paid.id, s.statuses.Collected.id)).status).toBeLessThan(300);
  // Deposit covering the whole price without an invoice: still "check out first".
  const covered = await ticketWith(s, [{ description: 'Battery', priceMinor: 5000, taxClass: 'SERVICES' }]);
  expect((await deposit(s, s.fd.ctx, covered.id, cashTender(5000))).status).toBe(201);
  const cov = await setStatus(s.fd.ctx, covered.id, s.statuses.Collected.id);
  expect(cov.body.code).toBe('BALANCE_DUE');
  // QA S5 O2 (fixed on fix/s5-qa): the copy says the deposits cover it, not "has $0.00 to pay".
  expect(cov.body).toMatchObject({ details: { balanceDueMinor: 0, coveredByDeposits: true } });
  expect(cov.body.message).toMatch(/is fully covered by deposits\. Check out to issue the invoice\./);
  expect(cov.body.message).not.toMatch(/0\.00/);
});

test('CAN-01 cancel with deposits: TICKET_HAS_DEPOSIT, FD refunds to the original tenders inside Cancel, other method needs pos.refund', async () => {
  const s = await shop5('GB', 'CancelDep');
  const t = await ticketWith(s, [{ description: 'Water damage', priceMinor: 15000 }], { ready: false });
  expect((await deposit(s, s.fd.ctx, t.id, cashTender(3000))).status).toBe(201);
  expect((await deposit(s, s.fd.ctx, t.id, { method: 'CARD', amountMinor: 2000, cardLast4: '1234' })).status).toBe(201);
  const base = { reason: 'CUSTOMER_TOOK_BACK', returnedConfirmed: true };
  const plain = await call(s.fd.ctx, 'POST', `/api/tickets/${t.id}/cancel`, base, k());
  expect(plain.status).toBe(409);
  expect(plain.body.code).toBe('TICKET_HAS_DEPOSIT');
  // A card-only deposit given back as cash by FD is a method change → needs pos.refund (E24).
  const cardOnly = await ticketWith(s, [{ description: 'Card deposit', priceMinor: 9000 }], { ready: false });
  expect((await deposit(s, s.fd.ctx, cardOnly.id, { method: 'CARD', amountMinor: 2000, cardLast4: '7777' })).status).toBe(201);
  const cardAsCash = await call(s.fd.ctx, 'POST', `/api/tickets/${cardOnly.id}/cancel`, { ...base, depositRefund: { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 2000 }] } }, k());
  expect(cardAsCash.status, JSON.stringify(cardAsCash.body)).toBe(403);
  // Partial amount is refused (all deposits go back on cancel).
  const part = await call(s.fd.ctx, 'POST', `/api/tickets/${t.id}/cancel`, { ...base, depositRefund: { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 3000 }] } }, k());
  expect(part.status).toBeGreaterThanOrEqual(400);
  const done = await call(
    s.fd.ctx,
    'POST',
    `/api/tickets/${t.id}/cancel`,
    { ...base, depositRefund: { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 3000 }, { method: 'CARD', amountMinor: 2000, cardLast4: '1234' }] } },
    k(),
  );
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  const after = await ticket(s.owner.ctx, t.id);
  expect(after.status.systemRole).toBe('CANCELLED');
  expect(after.payment).toMatchObject({ state: 'NONE', depositNetMinor: 0 });
  const rows = sql(`select string_agg(kind || ':' || method || ':' || "amountMinor", ',' order by "createdAt", kind) from payments where "ticketId"='${t.id}'`);
  expect(rows.split(',').filter((r) => r.startsWith('DEPOSIT_RETURN')).sort()).toEqual(['DEPOSIT_RETURN:CARD:-2000', 'DEPOSIT_RETURN:CASH:-3000']);
  // A deposit Refund row of kind DEPOSIT with no credit-note number (E17).
  expect(sql(`select kind || ':' || coalesce(number::text, 'null') from refunds where "ticketId"='${t.id}'`)).toBe('DEPOSIT:null');
  // Cancel with deposits and no open session → REGISTER_SESSION_REQUIRED (via a closed session id).
  const t2 = await ticketWith(s, [{ description: 'Hinge', priceMinor: 4000 }], { ready: false });
  expect((await deposit(s, s.fd.ctx, t2.id, cashTender(1000))).status).toBe(201);
  const check = await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: 1000 });
  await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: 1000, leftInDrawerMinor: check.defaultLeftInDrawerMinor }, k());
  const closed = await call(s.fd.ctx, 'POST', `/api/tickets/${t2.id}/cancel`, { ...base, depositRefund: { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 1000 }] } }, k());
  expect(closed.status).toBe(409);
  expect(['REGISTER_SESSION_CLOSED', 'REGISTER_SESSION_REQUIRED']).toContain(closed.body.code);
});

test('CAN-01b FD cancel with a cash + card deposit cannot give the card part back as cash (E24)', async () => {
  // Regression for QA S5 BUG-01 (fixed on fix/s5-qa): refundDepositInTx caps each give-back method at the net deposit
  // taken by that method for users without pos.refund.
  const s = await shop5('GB', 'CancelMix');
  const t = await ticketWith(s, [{ description: 'Water damage', priceMinor: 15000 }], { ready: false });
  expect((await deposit(s, s.fd.ctx, t.id, cashTender(3000))).status).toBe(201);
  expect((await deposit(s, s.fd.ctx, t.id, { method: 'CARD', amountMinor: 2000, cardLast4: '1234' })).status).toBe(201);
  const asCash = await call(
    s.fd.ctx,
    'POST',
    `/api/tickets/${t.id}/cancel`,
    { reason: 'CUSTOMER_TOOK_BACK', returnedConfirmed: true, depositRefund: { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 5000 }] } },
    k(),
  );
  expect(asCash.status, 'FD paid a £20 card deposit out of the drawer').toBe(403);
});

test('CAN-02 refund deposit outside Cancel needs pos.refund; reopen keeps the deposit', async () => {
  const s = await shop5('PK', 'DepRefund');
  const t = await ticketWith(s, [{ description: 'Screen', priceMinor: 800000 }], { ready: false });
  expect((await deposit(s, s.fd.ctx, t.id, cashTender(200000))).status).toBe(201);
  const body = { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 50000 }], reason: 'CHANGED_MIND' };
  expect((await call(s.fd.ctx, 'POST', `/api/tickets/${t.id}/deposits/refund`, body, k())).status).toBe(403);
  const r = await call(s.manager.ctx, 'POST', `/api/tickets/${t.id}/deposits/refund`, body, k());
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body).toMatchObject({ kind: 'DEPOSIT', number: null, paidOutMinor: 50000 });
  const tooMuch = await call(s.manager.ctx, 'POST', `/api/tickets/${t.id}/deposits/refund`, { ...body, tenders: [{ method: 'CASH', amountMinor: 160000 }] }, k());
  expect(tooMuch.status, 'more than the net deposits').toBeGreaterThanOrEqual(400);
  expect((await ticket(s.owner.ctx, t.id)).payment.depositNetMinor).toBe(150000);
});

test('LOCK-01 lines lock once invoiced (TICKET_INVOICED), cancel blocked, void unlocks; reopen keeps the invoice', async () => {
  const s = await shop5('US', 'Lock');
  const part = await item(s.owner.ctx, 'USD', uniq('US screen'), 4000, 5, { kind: 'PART' });
  const t = await ticketWith(s, [{ description: 'Labour', priceMinor: 5000, taxClass: 'SERVICES' }], { ready: false });
  await addPart(s.owner.ctx, t.id, part.id, 1);
  expectLedger(part.id, 4);
  await setStatus(s.owner.ctx, t.id, s.statuses['Ready for pickup'].id);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] });
  // Ticket lines never move stock at checkout (SA1.2).
  expectLedger(part.id, 4);
  const items = await ticketItems(s.owner.ctx, t.id);
  const add = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, {
    itemsVersion: items.itemsVersion,
    item: { kind: 'CUSTOM', description: 'Extra', unitPrice: { amountMinor: 100, currency: 'USD' }, taxClass: 'SERVICES' },
    quantity: 1,
  });
  expect(add.status).toBe(409);
  expect(add.body.code).toBe('TICKET_INVOICED');
  expect(add.body.message).toContain(sale.invoice.numberDisplay);
  const cancel = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/cancel`, { reason: 'CREATED_BY_MISTAKE' }, k());
  expect(cancel.body.code).toBe('TICKET_INVOICED');
  // Already invoiced → second checkout refused.
  const again = await sell(s.fd.ctx, s.sessionId, { ticketIds: [t.id] });
  expect(again.body.code).toBe('TICKET_ALREADY_INVOICED');
  // Void → lines unlock, invoiceId clears, the part stays on the ticket (no stock move for ticket lines).
  const v = await call(s.owner.ctx, 'POST', `/api/invoices/${sale.invoice.id}/void`, { reason: 'WRONG_PRICE' }, k());
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  expectLedger(part.id, 4);
  const items2 = await ticketItems(s.owner.ctx, t.id);
  expect(
    (await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, {
      itemsVersion: items2.itemsVersion,
      item: { kind: 'CUSTOM', description: 'Extra', unitPrice: { amountMinor: 100, currency: 'USD' }, taxClass: 'SERVICES' },
      quantity: 1,
    })).status,
  ).toBeLessThan(300);
  // Re-invoice + collect, then reopen: the invoice stays and lines stay locked (E27).
  const re = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] }, 'exact-cash', { collect: { ticketIds: [t.id] } });
  expect(re.invoice.number).toBe(2);
  const reopen = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/reopen`, { reason: 'Came back', statusId: s.statuses['In repair'].id });
  expect(reopen.status, JSON.stringify(reopen.body)).toBeLessThan(300);
  const t3 = await ticket(s.owner.ctx, t.id);
  expect(t3.payment.invoice.id).toBe(re.invoice.id);
  const items3 = await ticketItems(s.owner.ctx, t.id);
  const add3 = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: items3.itemsVersion, item: { kind: 'CUSTOM', description: 'More', unitPrice: { amountMinor: 100, currency: 'USD' }, taxClass: 'SERVICES' }, quantity: 1 });
  expect(add3.body.code).toBe('TICKET_INVOICED');
});

test('CO-01 checkout rules: not ready → TICKET_NOT_READY; no lines; another customer\'s ticket; 5 tickets max; preview writes nothing', async () => {
  const s = await shop5('GB', 'CoRules');
  const open = await ticketWith(s, [{ description: 'Diag', priceMinor: 2000 }], { ready: false });
  expect((await sell(s.fd.ctx, s.sessionId, { ticketIds: [open.id] })).body.code).toBe('TICKET_NOT_READY');
  const empty = await checkIn(s.owner.ctx);
  await setStatus(s.owner.ctx, empty.id, s.statuses['Ready for pickup'].id);
  expect((await sell(s.fd.ctx, s.sessionId, { ticketIds: [empty.id] })).body.code).toBe('TICKET_NO_LINES');
  const a = await ticketWith(s, [{ description: 'A', priceMinor: 1000 }]);
  const b = await ticketWith(s, [{ description: 'B', priceMinor: 1000 }]);
  expect((await sell(s.fd.ctx, s.sessionId, { ticketIds: [a.id, b.id] })).body.code).toBe('TICKET_CUSTOMER_MISMATCH');
  // Same customer: two tickets in one sale.
  const c = await ticketWith(s, [{ description: 'C', priceMinor: 1500 }], { customerId: a.customer.id });
  const both = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [a.id, c.id], lines: [custom('Case', 500)] }, 'exact-cash', { collect: { ticketIds: [a.id, c.id] } });
  expect(both.invoice.tickets.map((x: Json) => x.id).sort()).toEqual([a.id, c.id].sort());
  expect(both.invoice.totals.totalMinor).toBe(3000);
  expect(both.collectedTicketIds.sort()).toEqual([a.id, c.id].sort());
  const six = Array.from({ length: 6 }, () => a.id);
  const tooMany = await call(s.fd.ctx, 'POST', '/api/sales/preview', { ticketIds: six.map((_, i) => `${a.id.slice(0, -1)}${i}`), lines: [] });
  expect(tooMany.status).toBe(400);
  expect(Number(sql(`select count(*) from invoices where "shopId"='${s.shop.id}'`))).toBe(1);
});
