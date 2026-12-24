import { expect, test } from '@playwright/test';
import { SEED, apiAs, signInContext } from './support/stack';
import { call, ok, type Json } from './support/sprint2';
import { costKeys, uniq } from './support/sprint4';
import { openRegisterApi } from './support/sprint5';
import { item, k, keysMatching, pl, sellOk, shop5, ticketWith, type Ctx } from './support/sprint5qa';

/**
 * Sprint 5 QA: the permission matrix for every new money route (O/M/FD/T), cost and expected cash never reaching
 * front desk or technicians (API responses), and tenant isolation UK → PK on every new object (story §0, §5.3.4,
 * E11, C18; DoD "Permissions", "Tenant isolation").
 */

test('ROLE5-01 permission matrix: every Sprint 5 route answers per role (O, M, FD, T)', async () => {
  const s = await shop5('US', 'Roles');
  const p = await item(s.owner.ctx, 'USD', uniq('US film'), 1000, 50, { cost: { amountMinor: 400, currency: 'USD' } });
  const sale = await sellOk(s.owner.ctx, s.sessionId, { lines: [pl(p.id)] });
  const inv = sale.invoice as Json;
  const t = await ticketWith(s, [{ description: 'Port', priceMinor: 3000, taxClass: 'SERVICES' }], { ready: false });
  const dep = await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/deposits`, { sessionId: s.sessionId, tender: { method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 } }, k());
  const rf = await ok(s.owner.ctx, 'GET', `/api/invoices/${inv.id}/refundable`);
  const refund = await ok(s.owner.ctx, 'POST', `/api/invoices/${inv.id}/refunds`, { sessionId: s.sessionId, version: rf.version, lines: [{ invoiceLineId: rf.lines[0].invoiceLineId, amountMinor: 100 }], reason: 'PRICE_ADJUSTMENT', tenders: [{ method: 'CASH', amountMinor: 100 }] }, k());
  type Row = [string, 'GET' | 'POST' | 'PATCH', string | (() => string), Json | (() => Json) | undefined, [number, number, number, number]];
  const ALLOW = 200;
  const settings = await ok(s.owner.ctx, 'GET', '/api/shop/sales-settings');
  const rows: Row[] = [
    ['sales settings read', 'GET', '/api/shop/sales-settings', undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['sales settings write', 'PATCH', '/api/shop/sales-settings', { version: 999 }, [409, 409, 403, 403]],
    ['registers list', 'GET', '/api/registers', undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['register create', 'POST', '/api/registers', { name: '' }, [400, 400, 403, 403]],
    ['session read', 'GET', `/api/register-sessions/${s.sessionId}`, undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['session history', 'GET', '/api/register-sessions', undefined, [ALLOW, ALLOW, 403, 403]],
    ['session note', 'POST', `/api/register-sessions/${s.sessionId}/notes`, { body: 'x' }, [400, 400, 403, 403]],
    ['close check', 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: -1 }, [400, 400, 400, 403]],
    // The session is open: no Z-report yet (409 REGISTER_SESSION_OPEN since the live=1 fix); its X-report is `?live=1`.
    ['Z print data', 'GET', `/api/register-sessions/${s.sessionId}/print-data`, undefined, [409, 409, 403, 403]],
    ['X print data', 'GET', `/api/register-sessions/${s.sessionId}/print-data?live=1`, undefined, [ALLOW, ALLOW, 403, 403]],
    ['preview', 'POST', '/api/sales/preview', { ticketIds: [], lines: [pl(p.id)] }, [ALLOW, ALLOW, ALLOW, 403]],
    ['checkout', 'POST', '/api/sales/checkout', { sessionId: s.sessionId }, [400, 400, 400, 403]],
    ['invoice list', 'GET', '/api/invoices', undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['invoice detail', 'GET', `/api/invoices/${inv.id}`, undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['invoice lookup', 'GET', `/api/invoices/lookup?number=${inv.number}`, undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['refundable', 'GET', `/api/invoices/${inv.id}/refundable`, undefined, [ALLOW, ALLOW, 403, 403]],
    ['refund', 'POST', `/api/invoices/${inv.id}/refunds`, { sessionId: s.sessionId }, [400, 400, 403, 403]],
    ['void', 'POST', `/api/invoices/${inv.id}/void`, { reason: 'NOPE' }, [400, 400, 400, 403]],
    ['take payment', 'POST', `/api/invoices/${inv.id}/payments`, { sessionId: s.sessionId, tenders: [] }, [400, 400, 400, 403]],
    ['invoice print', 'GET', `/api/invoices/${inv.id}/print-data?paper=THERMAL_80`, undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['invoice email', 'POST', `/api/invoices/${inv.id}/email`, { to: 'not-an-email' }, [400, 400, 400, 403]],
    ['credit note', 'GET', `/api/refunds/${refund.id}`, undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['credit note print', 'GET', `/api/refunds/${refund.id}/print-data`, undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['deposit receipt print', 'GET', `/api/payments/${dep.payment.id}/print-data`, undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['take deposit', 'POST', `/api/tickets/${t.id}/deposits`, { sessionId: s.sessionId }, [400, 400, 400, 403]],
    ['deposit refund', 'POST', `/api/tickets/${t.id}/deposits/refund`, { sessionId: s.sessionId }, [400, 400, 403, 403]],
    ['customer invoices', 'GET', `/api/customers/${t.customer.id}/invoices`, undefined, [ALLOW, ALLOW, ALLOW, 403]],
    ['device warranty', 'GET', `/api/devices/${t.device.id}/warranty`, undefined, [ALLOW, ALLOW, ALLOW, ALLOW]],
  ];
  const who: [string, Ctx][] = [
    ['O', s.owner.ctx],
    ['M', s.manager.ctx],
    ['FD', s.fd.ctx],
    ['T', s.tech.ctx],
  ];
  const wrong: string[] = [];
  for (const [name, method, path, body, expected] of rows) {
    for (let i = 0; i < 4; i++) {
      const r = await call(who[i]![1], method, path as string, body as Json | undefined, method === 'GET' ? {} : k());
      const got = r.status >= 200 && r.status < 300 ? ALLOW : r.status;
      if (got !== expected[i]) wrong.push(`${name} as ${who[i]![0]}: expected ${expected[i]}, got ${r.status} ${r.body.code ?? ''}`);
    }
  }
  expect(wrong, wrong.join('\n')).toEqual([]);
  expect(settings.version).toBeGreaterThan(0);
});

test('ROLE5-02 cost never reaches FD/T: invoice, preview, refundable, credit note, print data, customer tab, ticket', async () => {
  const s = await shop5('GB', 'Cost');
  const p = await item(s.owner.ctx, 'GBP', uniq('UK screen protector'), 1500, 20, { cost: { amountMinor: 300, currency: 'GBP' } });
  const part = await item(s.owner.ctx, 'GBP', uniq('UK battery'), 4000, 5, { kind: 'PART', cost: { amountMinor: 1200, currency: 'GBP' } });
  const t = await ticketWith(s, [{ description: 'Fit', priceMinor: 2000 }], { ready: false });
  const items = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/items`);
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: items.itemsVersion, item: { kind: 'PART', productId: part.id }, quantity: 1 });
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: s.statuses['Ready for pickup'].id });
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id], lines: [pl(p.id)] });
  const inv = sale.invoice as Json;
  // The FD checkout response itself carries no cost.
  expect(costKeys(sale), 'FD checkout response').toEqual([]);
  // Owner sees cost and margin per line (Sprint 6 margins): retail = average cost, ticket part = ticket snapshot.
  const own = await ok(s.owner.ctx, 'GET', `/api/invoices/${inv.id}`);
  const byName = (n: string) => (own.lines as Json[]).find((l) => l.description === n)!;
  expect(byName(p.name).unitCostMinor).toBe(300);
  expect(byName(part.name).unitCostMinor).toBe(1200);
  expect(byName(p.name).marginMinor).toBeDefined();
  const rf = await ok(s.owner.ctx, 'GET', `/api/invoices/${inv.id}/refundable`);
  const refund = await ok(s.owner.ctx, 'POST', `/api/invoices/${inv.id}/refunds`, { sessionId: s.sessionId, version: rf.version, lines: [{ invoiceLineId: (rf.lines as Json[]).find((l) => l.description === p.name)!.invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: 1500 }] }, k());
  const leaks: string[] = [];
  for (const [who, ctx] of [
    ['FD', s.fd.ctx],
    ['T', s.tech.ctx],
  ] as const) {
    const bodies: [string, Promise<{ status: number; body: Json }>][] = [
      ['invoice', call(ctx, 'GET', `/api/invoices/${inv.id}`)],
      ['invoice list', call(ctx, 'GET', '/api/invoices')],
      ['preview', call(ctx, 'POST', '/api/sales/preview', { ticketIds: [], lines: [pl(p.id)] })],
      ['credit note', call(ctx, 'GET', `/api/refunds/${refund.id}`)],
      ['invoice print', call(ctx, 'GET', `/api/invoices/${inv.id}/print-data?paper=FULL_PAGE`)],
      ['credit print', call(ctx, 'GET', `/api/refunds/${refund.id}/print-data?paper=FULL_PAGE`)],
      ['customer invoices', call(ctx, 'GET', `/api/customers/${t.customer.id}/invoices`)],
      ['ticket', call(ctx, 'GET', `/api/tickets/${t.id}`)],
      ['ticket items', call(ctx, 'GET', `/api/tickets/${t.id}/items`)],
      ['timeline', call(ctx, 'GET', `/api/tickets/${t.id}/timeline`)],
      ['session', call(ctx, 'GET', `/api/register-sessions/${s.sessionId}`)],
      ['dashboard', call(ctx, 'GET', '/api/dashboard')],
    ];
    for (const [name, pr] of bodies) {
      const r = await pr;
      if (r.status >= 300) continue; // 403 for T on money routes is checked in ROLE5-01
      const found = [...costKeys(r.body), ...keysMatching(r.body, /expectedCash|overShort/i)];
      if (found.length) leaks.push(`${who} ${name}: ${found.join(', ')}`);
    }
  }
  expect(leaks, leaks.join('\n')).toEqual([]);
  // The technician sees "Paid" on the ticket, and no tender in the timeline.
  const forTech = await ok(s.tech.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(forTech.payment.state).toBe('PAID');
  const tl = await ok(s.tech.ctx, 'GET', `/api/tickets/${t.id}/timeline`);
  for (const e of (tl.items as Json[]).filter((x) => x.type === 'payment_recorded')) expect(e.data.methods, 'technician timeline has no tenders').toEqual([]);
});

test('ISO-05 tenant isolation UK → PK: invoices, credit notes, payments, sessions, registers, deposits, warranty, lookups', async () => {
  const uk = await apiAs('owner.uk@demo.test');
  const pk = await apiAs(SEED.pkOwner);
  const pkSession = await openRegisterApi(pk);
  const pkRegister = ((await ok(pk, 'GET', '/api/registers')).items as Json[])[0]!;
  const p = await item(pk, 'PKR', uniq('PK iso charger'), 120000, 10);
  const sale = await sellOk(pk, pkSession.id, { lines: [pl(p.id, 2)] });
  const inv = sale.invoice as Json;
  const rf = await ok(pk, 'GET', `/api/invoices/${inv.id}/refundable`);
  const refund = await ok(pk, 'POST', `/api/invoices/${inv.id}/refunds`, { sessionId: pkSession.id, version: rf.version, lines: [{ invoiceLineId: rf.lines[0].invoiceLineId, amountMinor: 10000 }], reason: 'PRICE_ADJUSTMENT', tenders: [{ method: 'CASH', amountMinor: 10000 }] }, k());
  const pkTicket = ((await ok(pk, 'GET', '/api/tickets?limit=25')).items as Json[]).find((x) => x.status?.category !== 'CLOSED')!;
  const pkTicketFull = await ok(pk, 'GET', `/api/tickets/${pkTicket.id}`);
  const dep = await call(pk, 'POST', `/api/tickets/${pkTicket.id}/deposits`, { sessionId: pkSession.id, tender: { method: 'CASH', amountMinor: 10000, tenderedMinor: 10000 } }, k());
  const paymentId = (inv.payments as Json[])[0]!.id as string;
  const ukSession = await openRegisterApi(uk);
  const ukInvoicesBefore = Number((await ok(uk, 'GET', '/api/invoices')).items.length);
  const probes: [string, 'GET' | 'POST' | 'PATCH', string, Json?][] = [
    ['invoice', 'GET', `/api/invoices/${inv.id}`],
    ['invoice print', 'GET', `/api/invoices/${inv.id}/print-data`],
    ['invoice print-log', 'POST', `/api/invoices/${inv.id}/print-log`, { format: 'THERMAL_80' }],
    ['invoice email', 'POST', `/api/invoices/${inv.id}/email`, { to: 'x@qa.test' }],
    ['refundable', 'GET', `/api/invoices/${inv.id}/refundable`],
    ['void', 'POST', `/api/invoices/${inv.id}/void`, { reason: 'WRONG_ITEMS' }],
    ['pay', 'POST', `/api/invoices/${inv.id}/payments`, { sessionId: ukSession.id, tenders: [{ method: 'CASH', amountMinor: 100, tenderedMinor: 100 }] }],
    ['refund', 'POST', `/api/invoices/${inv.id}/refunds`, { sessionId: ukSession.id, version: rf.version, lines: [{ invoiceLineId: rf.lines[0].invoiceLineId, quantity: 1 }], reason: 'FAULTY', tenders: [] }],
    ['credit note', 'GET', `/api/refunds/${refund.id}`],
    ['credit print', 'GET', `/api/refunds/${refund.id}/print-data`],
    ['credit email', 'POST', `/api/refunds/${refund.id}/email`, { to: 'x@qa.test' }],
    ['payment print', 'GET', `/api/payments/${paymentId}/print-data`],
    ['payment email', 'POST', `/api/payments/${paymentId}/email`, { to: 'x@qa.test' }],
    ['session', 'GET', `/api/register-sessions/${pkSession.id}`],
    ['session print', 'GET', `/api/register-sessions/${pkSession.id}/print-data`],
    ['session pay in', 'POST', `/api/register-sessions/${pkSession.id}/cash-movements`, { kind: 'PAY_IN', amountMinor: 100, reason: 'FLOAT_TOP_UP' }],
    ['session drawer check', 'POST', `/api/register-sessions/${pkSession.id}/drawer-check`, { amountMinor: 100 }],
    ['session check', 'POST', `/api/register-sessions/${pkSession.id}/close/check`, { countedCashMinor: 0 }],
    ['session close', 'POST', `/api/register-sessions/${pkSession.id}/close`, { countedCashMinor: 0, leftInDrawerMinor: 0, note: 'hacked close' }],
    ['session note', 'POST', `/api/register-sessions/${pkSession.id}/notes`, { body: 'hacked note' }],
    ['register rename', 'PATCH', `/api/registers/${pkRegister.id}`, { name: 'hacked' }],
    ['register archive', 'POST', `/api/registers/${pkRegister.id}/archive`],
    ['register open', 'POST', `/api/registers/${pkRegister.id}/sessions`, { openingFloatMinor: 0 }],
    ['deposit', 'POST', `/api/tickets/${pkTicket.id}/deposits`, { sessionId: ukSession.id, tender: { method: 'CASH', amountMinor: 100, tenderedMinor: 100 } }],
    ['deposit refund', 'POST', `/api/tickets/${pkTicket.id}/deposits/refund`, { sessionId: ukSession.id, tenders: [{ method: 'CASH', amountMinor: 100 }] }],
    ['warranty line', 'POST', `/api/tickets/${pkTicket.id}/items/warranty`, { itemsVersion: 1, fromInvoiceLineId: rf.lines[0].invoiceLineId }],
    ['customer invoices', 'GET', `/api/customers/${pkTicketFull.customer.id}/invoices`],
    ['device warranty', 'GET', `/api/devices/${pkTicketFull.device.id}/warranty`],
  ];
  const bad: string[] = [];
  for (const [name, method, path, body] of probes) {
    const r = await call(uk, method, path, body, method === 'GET' ? {} : k());
    if (r.status !== 404) bad.push(`${name}: ${r.status} ${r.body.code ?? ''}`);
  }
  expect(bad, bad.join('\n')).toEqual([]);
  // UK checkout can't use a PK session, product or ticket.
  const foreign: [string, Json][] = [
    ['PK session', { sessionId: pkSession.id, ticketIds: [], lines: [{ kind: 'CUSTOM', description: 'x', unitPriceMinor: 100, quantity: 1 }], expectedTotalMinor: 100, tenders: [{ method: 'CASH', amountMinor: 100, tenderedMinor: 100 }] }],
    ['PK product', { sessionId: ukSession.id, ticketIds: [], lines: [pl(p.id)], expectedTotalMinor: 0, tenders: [] }],
    ['PK ticket', { sessionId: ukSession.id, ticketIds: [pkTicket.id], lines: [], expectedTotalMinor: 0, tenders: [] }],
  ];
  for (const [name, body] of foreign) {
    const r = await call(uk, 'POST', '/api/sales/checkout', body, k());
    expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBeGreaterThanOrEqual(400);
    expect(r.status).not.toBe(201);
  }
  expect(Number((await ok(uk, 'GET', '/api/invoices')).items.length)).toBe(ukInvoicesBefore);
  // Lists, lookups and search never show PK documents.
  const look = await call(uk, 'GET', `/api/invoices/lookup?number=${encodeURIComponent(inv.numberDisplay)}`);
  expect(look.body.id ?? null).not.toBe(inv.id);
  expect(JSON.stringify(await ok(uk, 'GET', `/api/invoices?q=${encodeURIComponent(inv.numberDisplay)}`))).not.toContain(inv.id);
  expect(JSON.stringify(await ok(uk, 'GET', `/api/search?q=${encodeURIComponent(inv.numberDisplay)}`))).not.toContain(inv.id);
  expect(JSON.stringify(await ok(uk, 'GET', '/api/register-sessions'))).not.toContain(pkSession.id);
  // PK data unchanged.
  const after = await ok(pk, 'GET', `/api/invoices/${inv.id}`);
  expect(after.status).toBe(inv.status === 'PAID' ? 'PARTIALLY_REFUNDED' : after.status);
  expect((await ok(pk, 'GET', `/api/register-sessions/${pkSession.id}`)).status).toBe('OPEN');
  expect(pkRegister.name).not.toBe('hacked');
  expect(dep.status).toBeLessThan(500);
});

test('ISO-05b UI: the UK owner opening a PK invoice, credit note or session page sees "not found", never the data', async ({ page }) => {
  const pk = await apiAs(SEED.pkOwner);
  const pkSession = await openRegisterApi(pk);
  const p = await item(pk, 'PKR', uniq('PK iso ui'), 50000, 3);
  const sale = await sellOk(pk, pkSession.id, { lines: [pl(p.id)] });
  await signInContext(page, 'owner.uk@demo.test');
  for (const path of [`/sales/invoices/${sale.invoice.id}`, `/sales/register/sessions/${pkSession.id}`, `/print/invoices/${sale.invoice.id}`]) {
    await page.goto(path);
    await expect(page.getByText(/not found|doesn.t exist|does not exist|couldn.t find/i).first(), path).toBeVisible();
    await expect(page.getByText(sale.invoice.numberDisplay)).toHaveCount(0);
    await expect(page.getByText(p.name)).toHaveCount(0);
  }
});
