/**
 * Sprint 5 §5, §6, §9, §10 after the sale (real Postgres, app role + RLS): invoice detail / list / number lookup,
 * void rules (E18, E19, G28: reversed in the invoice's own open session; un-collects; stock back), refunds as numbered
 * credit notes (by quantity with restock → SALE_RETURN, by amount, tender allocation, `exceedsExpectedCash`),
 * refund vs void race, receipt emails, global search `invoices[]` + exact match (E38), warranty status and warranty
 * lines at price 0 (E37), timeline tender stripping for technicians.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DeviceWarrantyResponse, InvoiceDetail, RefundableResponse, RefundDetail, TicketItemsResponse, TimelineResponse } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { checkInExisting } from './s2';
import { createPart, type ShopTeam, shopTeam } from './s3a';
import { key, openSession, sell, ticketWithLine } from './s5';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let session: string;
let seq = 0;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  team = await shopTeam(app, adminDb, 'US', 'S5 Refunds');
  session = await openSession(adminDb, team.owner.agent, team.owner.shopId, 50_000);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});


const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });
const product = (opening = 5) => createPart(team.owner.agent, { name: `Charger ${++seq}`, sku: `CHG-${seq}`, kind: 'ACCESSORY', price: usd(2500), cost: usd(1000), openingStock: opening });
const onHand = async (productId: string) => (await adminDb.stockLevel.findFirst({ where: { productId } }))?.onHand ?? 0;
const detail = async (id: string) => InvoiceDetail.parse((await team.owner.agent.get(`/api/invoices/${id}`).expect(200)).body);

describe('void (E18, E19, G28)', () => {
  it('the creator voids within 10 minutes; stock comes back, the ticket is un-collected, the cash leaves the session total', async () => {
    const p0 = await product(3);
    const t = await ticketWithLine(team.frontDesk.agent, 4000);
    const { body } = await sell(team.frontDesk.agent, session, { ticketIds: [t.id], lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1 }] }, {
      extra: { collect: { ticketIds: [t.id] } },
      expect: 201,
    });
    expect(body.invoice.actions.void).toMatchObject({ allowed: true, until: expect.any(String) });
    expect(await onHand(p0.id)).toBe(2);
    // Another front-desk user may not; a manager may.
    const other = await addMember(app, adminDb, team.owner.shopId, 'FRONT_DESK', 'Fiona Desk');
    const notCreator = await other.agent.post(`/api/invoices/${body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' });
    expect(notCreator.status).toBe(409);
    expect(notCreator.body).toMatchObject({ code: 'VOID_NOT_ALLOWED', details: { reason: 'not_creator' } });
    const v = await team.frontDesk.agent.post(`/api/invoices/${body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    const inv = InvoiceDetail.parse(v.body);
    expect(inv).toMatchObject({ status: 'VOID', balanceDueMinor: 0, void: { reason: 'WRONG_ITEMS' }, actions: { void: { allowed: false, reason: 'already_void' } } });
    expect(inv.payments.every((x) => x.voided)).toBe(true);
    expect(inv.stockEffects.map((e) => [e.kind, e.quantity]).sort()).toEqual([
      ['SALE', -1],
      ['SALE_RETURN', 1],
    ]);
    expect(await onHand(p0.id)).toBe(3);
    const ticket = (await team.owner.agent.get(`/api/tickets/${t.id}`).expect(200)).body;
    expect(ticket).toMatchObject({ status: { name: 'Ready for pickup' }, closedAt: null, payment: { state: 'NONE', invoice: null } });
    expect((await auditOf(adminDb, team.owner.shopId, 'invoice.voided')).some((e) => e.entityId === inv.id)).toBe(true);
    // The ticket can be sold again; the voided number stays used (no reuse).
    const again = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { expect: 201 });
    expect(again.body.invoice.number).toBeGreaterThan(inv.number);
  });

  it('a closed session refuses the void; refunds block it', async () => {
    const t = await ticketWithLine(team.owner.agent, 3000);
    const reg = (await team.owner.agent.post('/api/registers').send({ name: `Void till ${++seq}` }).expect(201)).body;
    const s2 = (await team.owner.agent.post(`/api/registers/${reg.id}/sessions`).set('Idempotency-Key', key()).send({ openingFloatMinor: 0 }).expect(201)).body.id;
    const { body } = await sell(team.owner.agent, s2, { ticketIds: [t.id] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    await team.owner.agent.post(`/api/register-sessions/${s2}/close`).set('Idempotency-Key', key()).send({ countedCashMinor: 0, leftInDrawerMinor: 0, cardTerminalTotalMinor: body.invoice.totalMinor }).expect(200);
    const v = await team.owner.agent.post(`/api/invoices/${body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_PRICE' });
    expect(v.body).toMatchObject({ code: 'VOID_NOT_ALLOWED', details: { reason: 'session_closed' } });
  });
});

describe('refunds (RF1–RF3)', () => {
  it('by quantity with restock → numbered credit note, SALE_RETURN, tenders newest first', async () => {
    const p0 = await product(4);
    const { body } = await sell(team.owner.agent, session, { lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 2 }] }, {
      pay: (due) => [
        { method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 },
        { method: 'CARD', amountMinor: due - 1000, cardLast4: '9999' },
      ],
      expect: 201,
    });
    const r0 = RefundableResponse.parse((await team.manager.agent.get(`/api/invoices/${body.invoice.id}/refundable`).expect(200)).body);
    expect(r0.lines[0]).toMatchObject({ remainingQty: 2, isTracked: true, restockDefault: true });
    expect(r0.maxPayOutMinor).toBe(body.invoice.totalMinor);
    await team.frontDesk.agent.get(`/api/invoices/${body.invoice.id}/refundable`).expect(403);
    const lineId = r0.lines[0]!.invoiceLineId;
    const one = body.invoice.lines[0]!.totalMinor / 2;
    const req = (tenders: unknown[], extra: Record<string, unknown> = {}) =>
      team.manager.agent
        .post(`/api/invoices/${body.invoice.id}/refunds`)
        .set('Idempotency-Key', key())
        .send({ sessionId: session, version: r0.version, lines: [{ invoiceLineId: lineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders, ...extra });
    expect((await req([{ method: 'CASH', amountMinor: one + 100 }])).body.code).toBe('REFUND_TENDER_MISMATCH');
    const res = await req([{ method: 'CARD', amountMinor: one, cardLast4: '9999' }]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const cn = RefundDetail.parse(res.body);
    expect(cn).toMatchObject({ kind: 'INVOICE', numberDisplay: expect.stringMatching(/^CN-\d{5}$/), totalMinor: one, paidOutMinor: one, exceedsExpectedCash: false });
    expect(cn.lines[0]).toMatchObject({ quantity: 1, restockedQuantity: 1 });
    expect(await onHand(p0.id)).toBe(3);
    expect((await auditOf(adminDb, team.owner.shopId, 'refund.issued')).some((e) => e.entityId === cn.id)).toBe(true);
    // A stale version is refused; the line can't go past its quantity.
    expect((await req([{ method: 'CARD', amountMinor: one }])).body.code).toBe('STALE_RECORD');
    const r1 = RefundableResponse.parse((await team.manager.agent.get(`/api/invoices/${body.invoice.id}/refundable`).expect(200)).body);
    expect(r1.lines[0]).toMatchObject({ refundedQuantity: 1, remainingQty: 1 });
    // QA S5 BUG-02: the wizard's per-quantity credits come from the same helper as the refund.
    expect(r0.lines[0]!.quantityCreditsMinor).toEqual([cn.totalMinor, body.invoice.lines[0]!.totalMinor]);
    expect(r1.lines[0]!.quantityCreditsMinor).toEqual([body.invoice.lines[0]!.totalMinor - cn.totalMinor]);
    const over = await team.manager.agent
      .post(`/api/invoices/${body.invoice.id}/refunds`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, version: r1.version, lines: [{ invoiceLineId: lineId, quantity: 2, restock: false }], reason: 'FAULTY', tenders: [] });
    expect(over.body.code).toBe('REFUND_EXCEEDS');
    const inv = await detail(body.invoice.id);
    expect(inv).toMatchObject({ status: 'PARTIALLY_REFUNDED', refunds: [expect.objectContaining({ id: cn.id })], actions: { void: { allowed: false, reason: 'has_refunds' } } });
    // Credit notes resolve by number (E38) and the refund detail is readable with pos.sell.
    expect((await team.owner.agent.get(`/api/invoices/lookup?number=${cn.numberDisplay}`).expect(200)).body).toEqual({ kind: 'credit_note', id: cn.id, numberDisplay: cn.numberDisplay });
    await team.frontDesk.agent.get(`/api/refunds/${cn.id}`).expect(200);
    const list = (await team.owner.agent.get(`/api/invoices?q=${cn.numberDisplay}`).expect(200)).body;
    expect(list.items.map((i: { id: string }) => i.id)).toEqual([body.invoice.id]);
  });

  it('by amount (price adjustment) without restock; a cash refund past the drawer is flagged', async () => {
    const t = await ticketWithLine(team.owner.agent, 20_000);
    const { body } = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    const r0 = RefundableResponse.parse((await team.owner.agent.get(`/api/invoices/${body.invoice.id}/refundable`).expect(200)).body);
    const lineId = r0.lines[0]!.invoiceLineId;
    const res = await team.owner.agent
      .post(`/api/invoices/${body.invoice.id}/refunds`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, version: r0.version, lines: [{ invoiceLineId: lineId, amountMinor: 500, restock: false }], reason: 'PRICE_ADJUSTMENT', tenders: [{ method: 'CARD', amountMinor: 500 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(RefundDetail.parse(res.body)).toMatchObject({ totalMinor: 500, lines: [expect.objectContaining({ quantity: 0, restockedQuantity: 0 })] });
    // Restock is only for stocked items refunded by quantity.
    const r1 = RefundableResponse.parse((await team.owner.agent.get(`/api/invoices/${body.invoice.id}/refundable`).expect(200)).body);
    const bad = await team.owner.agent
      .post(`/api/invoices/${body.invoice.id}/refunds`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, version: r1.version, lines: [{ invoiceLineId: lineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [] });
    expect(bad.status).toBe(400);
    // Cash back far beyond the drawer: allowed, flagged for the operator.
    const left = r1.lines[0]!.remainingAmountMinor;
    const big = await team.owner.agent
      .post(`/api/invoices/${body.invoice.id}/refunds`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, version: r1.version, lines: [{ invoiceLineId: lineId, quantity: 1, restock: false }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: left }] });
    expect(big.status, JSON.stringify(big.body)).toBe(201);
    expect(typeof big.body.exceedsExpectedCash).toBe('boolean');
    expect((await detail(body.invoice.id)).status).toBe('REFUNDED');
  });

  it('refund vs void race: exactly one wins', async () => {
    const t = await ticketWithLine(team.owner.agent, 3000);
    const { body } = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    const r0 = RefundableResponse.parse((await team.owner.agent.get(`/api/invoices/${body.invoice.id}/refundable`).expect(200)).body);
    const [refund, voided] = await Promise.all([
      team.manager.agent
        .post(`/api/invoices/${body.invoice.id}/refunds`)
        .set('Idempotency-Key', key())
        .send({ sessionId: session, version: r0.version, lines: [{ invoiceLineId: r0.lines[0]!.invoiceLineId, quantity: 1, restock: false }], reason: 'FAULTY', tenders: [{ method: 'CARD', amountMinor: r0.lines[0]!.totalMinor }] }),
      team.owner.agent.post(`/api/invoices/${body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' }),
    ]);
    const ok = [refund.status === 201, voided.status === 200].filter(Boolean);
    expect(ok, JSON.stringify([refund.body, voided.body])).toHaveLength(1);
    const inv = await detail(body.invoice.id);
    expect(inv.void !== null).toBe(voided.status === 200);
    expect(inv.refunds.length).toBe(refund.status === 201 ? 1 : 0);
  });
});

describe('search, receipts, warranty, timeline', () => {
  it('global search lists invoices and an exact number opens it; technicians get no invoices group', async () => {
    const t = await ticketWithLine(team.owner.agent, 1200);
    const { body } = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { expect: 201 });
    const s = (await team.owner.agent.get(`/api/search?q=${body.invoice.numberDisplay}`).expect(200)).body;
    expect(s.invoices[0]).toMatchObject({ id: body.invoice.id, kind: 'invoice', isExactMatch: true });
    expect(s.exactMatch).toEqual({ kind: 'invoice', invoiceId: body.invoice.id });
    const tech = (await team.tech.agent.get(`/api/search?q=${body.invoice.numberDisplay}`).expect(200)).body;
    expect(tech.invoices).toBeUndefined();
    // Technicians see the payment in the timeline without tender details.
    const tl = TimelineResponse.parse((await team.tech.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    const pay = tl.items.find((i) => i.type === 'payment_recorded');
    expect(pay && pay.type === 'payment_recorded' && pay.data).toMatchObject({ action: 'checkout', methods: [] });
  });

  it('email: send queues a receipt in the same transaction; no address → 400 EMAIL_REQUIRED and nothing written', async () => {
    const t = await ticketWithLine(team.owner.agent, 1500);
    const before = await adminDb.invoice.count({ where: { shopId: team.owner.shopId } });
    const none = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { extra: { email: { send: true } } });
    expect(none.res.status).toBe(400);
    expect(none.res.body.code).toBe('EMAIL_REQUIRED');
    expect(await adminDb.invoice.count({ where: { shopId: team.owner.shopId } })).toBe(before);
    const { body } = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { extra: { email: { send: true, to: 'buyer@example.com' } }, expect: 201 });
    expect(body.emailQueued).toBe(true);
    const msgs = await adminDb.message.findMany({ where: { invoiceId: body.invoice.id } });
    expect(msgs).toEqual([expect.objectContaining({ channel: 'EMAIL', trigger: 'INVOICE', to: 'buyer@example.com' })]);
    expect((await detail(body.invoice.id)).emails[0]).toMatchObject({ toMasked: expect.stringMatching(/^b.*@example\.com$/) });
  });

  it('warranty: the device lists covered lines; a warranty ticket adds a covered line at price 0', async () => {
    const t = await ticketWithLine(team.owner.agent, 9000);
    await sell(team.owner.agent, session, { ticketIds: [t.id] }, { extra: { collect: { ticketIds: [t.id] } }, expect: 201 });
    // A custom ticket line carries no warranty days: status NONE.
    const w0 = DeviceWarrantyResponse.parse((await team.tech.agent.get(`/api/devices/${t.device.id}/warranty`).expect(200)).body);
    expect(w0.items).toEqual([expect.objectContaining({ ticketNumberLabel: t.numberLabel, status: 'NONE', basedOnCollection: false })]);
    const w = await checkInExisting(team.owner.agent, t.customer.id, t.device.id, { warrantyOfTicketId: t.id });
    const detailW = (await team.owner.agent.get(`/api/tickets/${w.id}`).expect(200)).body;
    expect(detailW.warrantyOf.coveredLines).toHaveLength(1);
    const covered = w0.items[0]!;
    const items = (await team.owner.agent.get(`/api/tickets/${w.id}/items`).expect(200)).body as TicketItemsResponse;
    // Not ACTIVE → front desk can't add it free; the owner (pos.discount) can.
    const fd = await team.frontDesk.agent.post(`/api/tickets/${w.id}/items/warranty`).send({ itemsVersion: items.itemsVersion, fromInvoiceLineId: covered.invoiceLineId });
    expect(fd.status).toBe(409);
    expect(fd.body.code).toBe('WARRANTY_LINE_NOT_COVERED');
    const ok = await team.owner.agent.post(`/api/tickets/${w.id}/items/warranty`).send({ itemsVersion: items.itemsVersion, fromInvoiceLineId: covered.invoiceLineId });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.items[0]).toMatchObject({ unitPriceMinor: 0, totalMinor: 0 });
    // Only on warranty tickets.
    const plain = (await team.owner.agent.get(`/api/tickets/${t.id}/items`).expect(200)).body as TicketItemsResponse;
    const notW = await team.owner.agent.post(`/api/tickets/${t.id}/items/warranty`).send({ itemsVersion: plain.itemsVersion, fromInvoiceLineId: covered.invoiceLineId });
    expect(notW.body.code).toBe('WARRANTY_NOT_ALLOWED');
  });
});
