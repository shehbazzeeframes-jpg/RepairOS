import { expect, test } from '@playwright/test';
import { sql, waitForEmail } from './support/stack';
import { call, checkIn, ok, type Json } from './support/sprint2';
import { uniq } from './support/sprint4';
import { custom, item, k, pl, sell, sellOk, shop5, ticketWith, type Ctx, type Shop5 } from './support/sprint5qa';

/**
 * Sprint 5 QA: print titles per market and tax ID (PR1–PR2, R5), COPY after the first print (E30), VOID watermark,
 * receipt emails to the outbox (PR3), and warranty (§9, E34–E37).
 */

const pd = async (ctx: Ctx, kind: 'invoices' | 'refunds' | 'payments', id: string, paper: 'THERMAL_80' | 'FULL_PAGE'): Promise<Json> =>
  ok(ctx, 'GET', `/api/${kind}/${id}/print-data?paper=${paper}`);
const titles = async (ctx: Ctx, id: string) => [(await pd(ctx, 'invoices', id, 'THERMAL_80')).title, (await pd(ctx, 'invoices', id, 'FULL_PAGE')).title];

async function setTaxIds(s: Shop5, body: Json): Promise<Json> {
  const cur = await ok(s.owner.ctx, 'GET', '/api/shop/print-settings');
  return ok(s.owner.ctx, 'PATCH', '/api/shop/print-settings', { version: cur.version, ...body });
}

test('PRT-01 invoice titles per market and tax ID: US Receipt/Invoice; UK VAT receipt/VAT invoice once a VAT number is set; PK Sales tax invoice with STRN', async () => {
  const us = await shop5('US', 'PrtUS');
  const a = await sellOk(us.fd.ctx, us.sessionId, { lines: [custom('Case', 1000)] });
  expect(await titles(us.fd.ctx, a.invoice.id)).toEqual(['Receipt', 'Invoice']);
  const us2 = await call(us.owner.ctx, 'PATCH', '/api/shop/print-settings', { version: (await ok(us.owner.ctx, 'GET', '/api/shop/print-settings')).version, vatNumber: 'GB123456789' });
  expect(us2.status, 'VAT number is GB only').toBe(400);

  const uk = await shop5('GB', 'PrtUK');
  const b = await sellOk(uk.fd.ctx, uk.sessionId, { lines: [custom('Case', 1200)] });
  expect(await titles(uk.fd.ctx, b.invoice.id)).toEqual(['Receipt', 'Invoice']);
  expect((await setTaxIds(uk, { vatNumber: 'gb 123 4567 89' })).vatNumber).toBe('GB123456789');
  const b2 = await sellOk(uk.fd.ctx, uk.sessionId, { lines: [custom('Case', 1200)] });
  expect(await titles(uk.fd.ctx, b2.invoice.id)).toEqual(['VAT receipt', 'VAT invoice']);
  const full = await pd(uk.fd.ctx, 'invoices', b2.invoice.id, 'FULL_PAGE');
  expect(full.shop.vatNumber).toBe('GB123456789');
  expect(full.totals).toMatchObject({ pricesIncludeTax: true, totalMinor: 1200, taxTotalMinor: 200 });
  expect(full.taxCodes[0]).toMatchObject({ code: 'A', rateMilliPct: 20000 });

  const pk = await shop5('PK', 'PrtPK');
  const c = await sellOk(pk.fd.ctx, pk.sessionId, { lines: [custom('Charger', 100000)] });
  expect(await titles(pk.fd.ctx, c.invoice.id)).toEqual(['Receipt', 'Invoice']);
  expect((await call(pk.owner.ctx, 'PATCH', '/api/shop/print-settings', { version: (await ok(pk.owner.ctx, 'GET', '/api/shop/print-settings')).version, strn: '12345' })).status).toBe(400);
  await setTaxIds(pk, { strn: '1234567890123', ntn: '1234567' });
  const c2 = await sellOk(pk.fd.ctx, pk.sessionId, { lines: [custom('Charger', 100000)] });
  expect(await titles(pk.fd.ctx, c2.invoice.id)).toEqual(['Sales tax invoice', 'Sales tax invoice']);
  const pkFull = await pd(pk.fd.ctx, 'invoices', c2.invoice.id, 'FULL_PAGE');
  expect(pkFull.shop).toMatchObject({ strn: '1234567890123', ntn: '1234567' });
  // US documents use tax codes T / N.
  const usT = await shop5('US', 'PrtCodes');
  await ok(usT.owner.ctx, 'POST', '/api/shop/tax-rates', { name: 'NY', rateMilliPct: 8875, appliesTo: 'goods', isDefaultGoods: true });
  const d = await sellOk(usT.fd.ctx, usT.sessionId, { lines: [custom('Case', 1000, 'GOODS'), custom('Labour', 2000, 'SERVICES')] });
  const usFull = await pd(usT.fd.ctx, 'invoices', d.invoice.id, 'FULL_PAGE');
  expect((usFull.lines as Json[]).map((l) => l.taxCode).sort()).toEqual(['N', 'T']);
});

test('PRT-02 COPY after the first print, VOID watermark, credit note / deposit / payment receipt titles', async () => {
  const s = await shop5('GB', 'PrtCopy');
  const p = await item(s.owner.ctx, 'GBP', uniq('UK glass'), 1500, 10);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(p.id, 2)] });
  const id = sale.invoice.id;
  expect((await pd(s.fd.ctx, 'invoices', id, 'THERMAL_80')).copy, 'preview before the first print is not a copy').toBe(false);
  expect((await ok(s.fd.ctx, 'POST', `/api/invoices/${id}/print-log`, { format: 'THERMAL_80' })).copy).toBe(1);
  expect((await pd(s.fd.ctx, 'invoices', id, 'THERMAL_80')).copy).toBe(true);
  expect((await pd(s.fd.ctx, 'invoices', id, 'FULL_PAGE')).copy, 'COPY is per document, any paper').toBe(true);
  expect((await ok(s.fd.ctx, 'POST', `/api/invoices/${id}/print-log`, { format: 'A4', copies: 2 })).copy).toBe(2);
  expect((await call(s.fd.ctx, 'POST', `/api/invoices/${id}/print-log`, { format: 'A4', copies: 99 })).status).toBe(400);
  // Credit note: thermal "Refund receipt", full page "Credit note CN-00001".
  const rf = await ok(s.owner.ctx, 'GET', `/api/invoices/${id}/refundable`);
  const refund = await ok(s.owner.ctx, 'POST', `/api/invoices/${id}/refunds`, { sessionId: s.sessionId, version: rf.version, lines: [{ invoiceLineId: rf.lines[0].invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: 1500 }] }, k());
  expect((await pd(s.fd.ctx, 'refunds', refund.id, 'THERMAL_80')).title).toBe('Refund receipt');
  const cnFull = await pd(s.fd.ctx, 'refunds', refund.id, 'FULL_PAGE');
  expect(cnFull).toMatchObject({ title: 'Credit note CN-00001', document: 'credit_note', invoice: { numberDisplay: sale.invoice.numberDisplay }, totalMinor: 1500 });
  // VOID: a voided sale prints with the void block.
  const v = await sellOk(s.fd.ctx, s.sessionId, { lines: [custom('Case', 900)] });
  await ok(s.fd.ctx, 'POST', `/api/invoices/${v.invoice.id}/void`, { reason: 'WRONG_ITEMS' }, k());
  const voided = await pd(s.fd.ctx, 'invoices', v.invoice.id, 'THERMAL_80');
  expect(voided.void).toMatchObject({ reason: 'WRONG_ITEMS' });
  expect(voided.numberDisplay).toBe(v.invoice.numberDisplay);
  // Deposit receipt: never a tax invoice, in every market (R5).
  const t = await ticketWith(s, [{ description: 'Screen', priceMinor: 8000 }], { ready: false });
  const dep = await ok(s.fd.ctx, 'POST', `/api/tickets/${t.id}/deposits`, { sessionId: s.sessionId, tender: { method: 'CASH', amountMinor: 2000, tenderedMinor: 2000 } }, k());
  const depPd = await pd(s.fd.ctx, 'payments', dep.payment.id, 'THERMAL_80');
  expect(depPd).toMatchObject({ document: 'deposit_receipt', title: 'Deposit receipt — not a tax invoice', depositsToDateMinor: 2000 });
  expect(JSON.stringify(depPd)).not.toMatch(/VAT receipt|VAT invoice/);
  // Payment receipt for a later payment on an owed invoice.
  const owed = await sell(s.owner.ctx, s.sessionId, { lines: [custom('Board repair', 10000)], customerId: t.customer.id }, [{ method: 'CARD', amountMinor: 4000, cardLast4: '4242' }], { leaveBalance: { reason: 'PAY_NEXT_VISIT' } });
  expect(owed.status, JSON.stringify(owed.body)).toBe(201);
  const inv = await ok(s.fd.ctx, 'GET', `/api/invoices/${owed.body.invoice.id}`);
  const pay = await ok(s.fd.ctx, 'POST', `/api/invoices/${inv.id}/payments`, { sessionId: s.sessionId, tenders: [{ method: 'CASH', amountMinor: 6000, tenderedMinor: 6000 }] }, k());
  const lastPayment = ((pay.invoice ?? pay).payments as Json[]).find((x) => x.amountMinor === 6000)!;
  const payPd = await pd(s.fd.ctx, 'payments', lastPayment.id, 'THERMAL_80');
  expect(payPd.title).toBe('Payment receipt');
  // Technicians can't print money documents.
  expect((await call(s.tech.ctx, 'GET', `/api/invoices/${id}/print-data?paper=THERMAL_80`)).status).toBe(403);
});

test('EML-01 receipt email at checkout to the outbox, typed address for a walk-in, resend, credit note email, EMAIL_REQUIRED', async () => {
  const s = await shop5('US', 'Mail');
  const t = await ticketWith(s, [{ description: 'Battery', priceMinor: 6000 }]);
  const to = t.customer.email as string;
  expect(to).toBeTruthy();
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] }, 'exact-cash', { email: { send: true } });
  expect(sale.emailQueued).toBe(true);
  const nr = sale.invoice.numberDisplay as string;
  const m = await waitForEmail(to, new RegExp(`: receipt ${nr}$`));
  expect(m.subject).toBe(`${s.shop.name}: receipt ${nr}`);
  expect(m.text).toContain(nr);
  expect(m.text).toMatch(/60\.00/);
  expect(m.text, 'no cost in the email').not.toMatch(/cost|margin/i);
  // Walk-in with a typed address (not saved anywhere).
  const walkTo = `walkin.${Date.now()}@qa.test`;
  const w = await sellOk(s.fd.ctx, s.sessionId, { lines: [custom('Cable', 1500)] }, 'exact-cash', { email: { send: true, to: walkTo } });
  await waitForEmail(walkTo, new RegExp(`receipt ${w.invoice.numberDisplay}`));
  expect(Number(sql(`select count(*) from customers where "shopId"='${s.shop.id}' and email='${walkTo}'`))).toBe(0);
  // Walk-in without an address: nothing to send to.
  const noAddr = await call(s.fd.ctx, 'POST', `/api/invoices/${w.invoice.id}/email`, {}, k());
  expect(noAddr.status).toBe(400);
  expect(noAddr.body.code).toBe('EMAIL_REQUIRED');
  // Resend with a typed address; the timeline / response shows a masked address only.
  const again = `again.${Date.now()}@qa.test`;
  const re = await ok(s.fd.ctx, 'POST', `/api/invoices/${sale.invoice.id}/email`, { to: again }, k());
  expect(re.toMasked).toBe(`a•••@qa.test`);
  await waitForEmail(again, new RegExp(`receipt ${nr}`));
  // Credit note email.
  const rf = await ok(s.owner.ctx, 'GET', `/api/invoices/${sale.invoice.id}/refundable`);
  const refund = await ok(s.owner.ctx, 'POST', `/api/invoices/${sale.invoice.id}/refunds`, { sessionId: s.sessionId, version: rf.version, lines: [{ invoiceLineId: rf.lines[0].invoiceLineId, amountMinor: 1000 }], reason: 'PRICE_ADJUSTMENT', tenders: [{ method: 'CASH', amountMinor: 1000 }] }, k());
  await ok(s.fd.ctx, 'POST', `/api/refunds/${refund.id}/email`, {}, k());
  await waitForEmail(to, new RegExp(`credit note ${refund.numberDisplay}`));
  // Deposit receipt email.
  const t2 = await ticketWith(s, [{ description: 'Port', priceMinor: 5000 }], { ready: false, customerId: t.customer.id });
  const dep = await ok(s.fd.ctx, 'POST', `/api/tickets/${t2.id}/deposits`, { sessionId: s.sessionId, tender: { method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 } }, k());
  await ok(s.fd.ctx, 'POST', `/api/payments/${dep.payment.id}/email`, {}, k());
  await waitForEmail(to, new RegExp(`deposit receipt for ${t2.numberLabel ?? 'T-'}`));
  // Technicians can't send money documents.
  expect((await call(s.tech.ctx, 'POST', `/api/invoices/${sale.invoice.id}/email`, {}, k())).status).toBe(403);
});

test('WAR-01 warranty: ends on business date + days, device warranty list, zero-price warranty lines, permission for lines not covered, zero-total collect', async () => {
  const s = await shop5('GB', 'Warr');
  const part = await item(s.owner.ctx, 'GBP', uniq('UK screen'), 6000, 5, { kind: 'PART' });
  // Shop default for parts: 30 days (the product-level value is BUG-03, see WAR-01b).
  const st = await ok(s.owner.ctx, 'GET', '/api/shop/sales-settings');
  await ok(s.owner.ctx, 'PATCH', '/api/shop/sales-settings', { version: st.version, defaultProductWarrantyDays: 30 });
  const battery = await item(s.owner.ctx, 'GBP', uniq('UK battery'), 3000, 5, { kind: 'PART' });
  const t = await ticketWith(s, [{ description: 'Labour', priceMinor: 2000 }], { ready: false });
  for (const pid of [part.id, battery.id]) {
    const items = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/items`);
    await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: items.itemsVersion, item: { kind: 'PART', productId: pid }, quantity: 1 });
  }
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: s.statuses['Ready for pickup'].id });
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] }, 'exact-cash', { collect: { ticketIds: [t.id] } });
  expect(sale.collectedTicketIds).toEqual([t.id]);
  const inv = await ok(s.owner.ctx, 'GET', `/api/invoices/${sale.invoice.id}`);
  const line = (n: string) => (inv.lines as Json[]).find((l) => l.description === n)!;
  const today = inv.businessDate as string;
  const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  expect(line(part.name)).toMatchObject({ warrantyDays: 30, warrantyEndsOn: plus(today, 30), warranty: { status: 'ACTIVE', daysLeft: 30 } });
  expect(line(battery.name)).toMatchObject({ warrantyDays: 30, warrantyEndsOn: plus(today, 30) });
  expect(line('Labour').warranty.status).toBe('NONE');
  // The device's warranty list (tickets.view: technicians too).
  const dw = await ok(s.tech.ctx, 'GET', `/api/devices/${t.device.id}/warranty`);
  expect((dw.items as Json[]).find((x) => x.description === part.name)).toMatchObject({ status: 'ACTIVE', endsOn: plus(today, 30), invoiceNumberDisplay: inv.numberDisplay });
  // Refund the battery → REFUNDED; age the screen's end date → EXPIRED.
  const rf = await ok(s.owner.ctx, 'GET', `/api/invoices/${inv.id}/refundable`);
  await ok(s.owner.ctx, 'POST', `/api/invoices/${inv.id}/refunds`, { sessionId: s.sessionId, version: rf.version, lines: [{ invoiceLineId: line(battery.name).id, quantity: 1, restock: false }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: 3000 }] }, k());
  // Warranty ticket for the same device; a different device is refused.
  const wt = await checkIn(s.fd.ctx, { customerId: t.customer.id, deviceId: t.device.id, warrantyOfTicketId: t.id });
  expect(wt.isWarranty ?? true).toBe(true);
  const other = await call(s.fd.ctx, 'POST', '/api/tickets', { customerId: t.customer.id, newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 12' }, issues: [{ code: 'SCREEN_CRACKED' }], warrantyOfTicketId: t.id }, k());
  expect(other.body.code).toBe('WARRANTY_NOT_ALLOWED');
  const add = async (ctx: Ctx, invoiceLineId: string) => {
    const items = await ok(s.owner.ctx, 'GET', `/api/tickets/${wt.id}/items`);
    return call(ctx, 'POST', `/api/tickets/${wt.id}/items/warranty`, { itemsVersion: items.itemsVersion, fromInvoiceLineId: invoiceLineId });
  };
  // ACTIVE line: the technician can add it at zero price.
  const a1 = await add(s.tech.ctx, line(part.name).id);
  expect(a1.status, JSON.stringify(a1.body)).toBe(201);
  const wItem = (a1.body.items as Json[]).find((x) => x.description === part.name)!;
  expect(wItem).toMatchObject({ unitPriceMinor: 0, totalMinor: 0, priceOverride: { reason: 'WARRANTY' } });
  // REFUNDED / NONE lines need pos.discount.
  for (const n of [battery.name, 'Labour']) {
    const r = await add(s.tech.ctx, line(n).id);
    expect(r.body.code, n).toBe('WARRANTY_LINE_NOT_COVERED');
    expect((await add(s.fd.ctx, line(n).id)).body.code, `FD ${n}`).toBe('WARRANTY_LINE_NOT_COVERED');
  }
  expect((await add(s.manager.ctx, line(battery.name).id)).status).toBe(201);
  // Not a warranty ticket → WARRANTY_NOT_ALLOWED.
  const plain = await ticketWith(s, [], { ready: false, customerId: t.customer.id });
  const pi = await ok(s.owner.ctx, 'GET', `/api/tickets/${plain.id}/items`);
  expect((await call(s.owner.ctx, 'POST', `/api/tickets/${plain.id}/items/warranty`, { itemsVersion: pi.itemsVersion, fromInvoiceLineId: line(part.name).id })).body.code).toBe('WARRANTY_NOT_ALLOWED');
  // Zero-total warranty ticket collects without an invoice and without a register session.
  await ok(s.fd.ctx, 'POST', `/api/tickets/${wt.id}/status`, { statusId: s.statuses['Ready for pickup'].id });
  const col = await call(s.fd.ctx, 'POST', `/api/tickets/${wt.id}/status`, { statusId: s.statuses.Collected.id }, k());
  expect(col.status, JSON.stringify(col.body)).toBeLessThan(300);
  const after = await ok(s.owner.ctx, 'GET', `/api/tickets/${wt.id}`);
  expect(after.payment?.invoice ?? null).toBeNull();
  expect(Number(sql(`select count(*) from invoices i join invoice_lines l on l."invoiceId"=i.id where l."ticketId"='${wt.id}'`))).toBe(0);
  // Expired: move the screen's end date into the past.
  sql(`set session_replication_role = replica; update invoice_lines set "warrantyEndsOn" = date '${plus(today, -1)}' where id='${line(part.name).id}'`);
  const dw2 = await ok(s.owner.ctx, 'GET', `/api/devices/${t.device.id}/warranty`);
  const byName = (n: string) => (dw2.items as Json[]).find((x) => x.invoiceLineId === line(n).id)!;
  expect(byName(part.name).status).toBe('EXPIRED');
  expect(byName(battery.name).status).toBe('REFUNDED');
});

test('WAR-01b a product\'s own warranty days (WA1.1) are saved and used on the invoice instead of the shop default', async () => {
  // Regression for QA S5 BUG-03 (fixed on fix/s5-qa): products.service.ts writes and returns warrantyDays.
  const s = await shop5('US', 'WarrProd');
  const p = await item(s.owner.ctx, 'USD', uniq('US 30-day cable'), 1000, 5, { warrantyDays: 30 });
  expect(sql(`select coalesce("warrantyDays"::text, 'null') from products where id='${p.id}'`), 'stored').toBe('30');
  const sale = await sellOk(s.fd.ctx, s.sessionId, { lines: [pl(p.id)] });
  expect(sale.invoice.lines[0].warrantyDays).toBe(30);
});

test('WAR-01c a custom ticket line carries the optional warranty from the line editor (WA1.2) onto the invoice and receipt', async () => {
  // QA S5 O4 (ruled in scope, fixed on fix/s5-qa): CUSTOM ticket items take `warrantyDays` on add and edit.
  const s = await shop5('GB', 'WarrCustom');
  const t = await ticketWith(s, [{ description: 'Labour', priceMinor: 2000 }], { ready: false });
  let items = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/items`);
  items = await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, {
    itemsVersion: items.itemsVersion,
    item: { kind: 'CUSTOM', description: 'Board rework', unitPrice: { amountMinor: 4500, currency: 'GBP' }, taxClass: 'SERVICES', warrantyDays: 60 },
    quantity: 1,
  });
  const rework = (items.items as Json[]).find((i) => i.description === 'Board rework')!;
  expect(rework.warrantyDays).toBe(60);
  expect(sql(`select "warrantyDays"::text from ticket_items where id='${rework.id}'`)).toBe('60');
  // Front desk edits it to 45 (tickets.edit is enough for a custom line).
  items = await ok(s.fd.ctx, 'PATCH', `/api/tickets/${t.id}/items/${rework.id}`, { itemsVersion: items.itemsVersion, warrantyDays: 45 });
  expect((items.items as Json[]).find((i) => i.id === rework.id)!.warrantyDays).toBe(45);
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: s.statuses['Ready for pickup'].id });
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] });
  const inv = await ok(s.owner.ctx, 'GET', `/api/invoices/${sale.invoice.id}`);
  const line = (n: string) => (inv.lines as Json[]).find((l) => l.description === n)!;
  const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  expect(line('Board rework')).toMatchObject({ warrantyDays: 45, warrantyEndsOn: plus(inv.businessDate as string, 45), warranty: { status: 'ACTIVE' } });
  // The ticketWith custom line had none: custom lines default to no warranty.
  expect(line('Labour')).toMatchObject({ warrantyDays: null, warrantyEndsOn: null });
  const print = await ok(s.owner.ctx, 'GET', `/api/invoices/${inv.id}/print-data?paper=THERMAL_80`);
  expect((print.lines as Json[]).find((l) => l.description === 'Board rework')).toMatchObject({ warrantyDays: 45 });
});
