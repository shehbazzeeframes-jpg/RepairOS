/**
 * Sprint 5 §3–§5, §7 checkout (real Postgres, app role + RLS): preview (writes nothing, problems as data), checkout in
 * one transaction (ticket + retail + custom lines, discounts, split tenders with change, card last 4, deposits,
 * balance due with `pos.allow_unpaid`, collect, bill-to, warranty dates, stock SALE), idempotency (replay, 422, 400,
 * 10 parallel → 1 invoice), gapless numbers, permissions, sessions, the collect guard, deposits (take / refund /
 * Cancel), line lock after invoicing, the ticket list payment filter, tenant isolation (UK → PK) and races.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { CheckoutResponse, DepositResponse, InvoiceDetail, RefundDetail, SalesPreviewResponse, TicketDetail } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { addItem, createPart, items, type ShopTeam, shopTeam } from './s3a';
import { key, openSession, preview, sell, setStatus, ticketWithLine } from './s5';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let pk: ShopTeam;
let session: string;
let seq = 0;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  [team, pk] = await Promise.all([shopTeam(app, adminDb, 'GB', 'S5 Checkout UK'), shopTeam(app, adminDb, 'PK', 'S5 Checkout PK')]);
  session = await openSession(adminDb, team.owner.agent, team.owner.shopId);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const gbp = (amountMinor: number) => ({ amountMinor, currency: 'GBP' as const });
async function product(opening = 5, body: Record<string, unknown> = {}) {
  return createPart(team.owner.agent, { name: `Case ${++seq}`, sku: `CASE-${seq}`, kind: 'ACCESSORY', price: gbp(2000), cost: gbp(800), openingStock: opening, ...body });
}
const onHand = async (productId: string) => (await adminDb.stockLevel.findFirst({ where: { productId } }))?.onHand ?? 0;
async function integrityEmpty(shopId: string) {
  const rows = await adminDb.$queryRaw<{ productId: string }[]>`SELECT "productId" FROM app_stock_integrity_check(${shopId}::text)`;
  expect(rows).toEqual([]);
}
const gbTicket = (price = 10_000, opts: { ready?: boolean } = {}) => ticketWithLine(team.owner.agent, price, { ...opts, currency: 'GBP' });

describe('preview (CO2)', () => {
  it('writes nothing and reports problems, stock warnings and ticket info as data', async () => {
    const open = await gbTicket(5000, { ready: false });
    const p0 = await product(1);
    const before = await adminDb.invoice.count({ where: { shopId: team.owner.shopId } });
    const p = SalesPreviewResponse.parse(
      await preview(team.owner.agent, { ticketIds: [open.id], lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 2 }] }),
    );
    expect(p.problems.map((x) => x.code)).toEqual(['TICKET_NOT_READY']);
    expect(p.stockWarnings).toEqual([expect.objectContaining({ productId: p0.id, available: 1, requested: 2, blocks: false })]);
    expect(p.tickets[0]).toMatchObject({ id: open.id, pickupSignatureMode: expect.any(String), itemsVersion: expect.any(Number) });
    expect(p.lines.map((l) => l.key)).toEqual([expect.stringMatching(/^t:/), 'c:0']);
    expect(p.totals.totalMinor).toBe(p.lines.reduce((s, l) => s + l.totalMinor, 0));
    expect(await adminDb.invoice.count({ where: { shopId: team.owner.shopId } })).toBe(before);
    // Technicians can't sell; preview needs pos.sell.
    await team.tech.agent.post('/api/sales/preview').send({ ticketIds: [open.id] }).expect(403);
  });
});

describe('checkout (CO3–CO5, PY1, SA1)', () => {
  it('sells a ticket + retail + custom line with discounts, split tenders, change and collect in one transaction', async () => {
    const t = await gbTicket(10_000);
    const p0 = await product(5);
    const cart = {
      ticketIds: [t.id],
      lines: [
        { kind: 'PRODUCT', productId: p0.id, quantity: 2, discount: { amountMinor: 500, reason: { code: 'BUNDLE' } } },
        { kind: 'CUSTOM', description: 'Screen protector fitting', unitPriceMinor: 1000, quantity: 1, warrantyDays: 30 },
      ],
      orderDiscount: { percentBp: 1000, reason: { code: 'GOODWILL' } },
    };
    const { res, body, preview: p } = await sell(team.owner.agent, session, cart, {
      pay: (due) => [
        { method: 'CARD', amountMinor: 5000, cardLast4: '4242' },
        { method: 'CASH', amountMinor: due - 5000, tenderedMinor: due - 5000 + 1000 },
      ],
      extra: { collect: { ticketIds: [t.id] }, note: 'Thanks' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const out = CheckoutResponse.parse(body);
    expect(out.changeMinor).toBe(1000);
    expect(out.collectedTicketIds).toEqual([t.id]);
    expect(out.invoice).toMatchObject({ status: 'PAID', balanceDueMinor: 0, totalMinor: p.totals.totalMinor, numberDisplay: expect.stringMatching(/^INV-\d{5}$/) });
    expect(out.invoice.totals.orderDiscountMinor).toBeGreaterThan(0);
    expect(out.invoice.lines).toHaveLength(3);
    expect(out.invoice.lines.find((l) => l.description === 'Screen protector fitting')!.warrantyEndsOn).not.toBeNull();
    expect(out.invoice.payments.map((x) => [x.method, x.cardLast4]).sort()).toEqual([
      ['CARD', '4242'],
      ['CASH', null],
    ]);
    expect(out.invoice.stockEffects).toEqual([expect.objectContaining({ productId: p0.id, quantity: -2, kind: 'SALE' })]);
    expect(out.invoice.billTo.name).toBe(t.customer.displayName);
    expect(await onHand(p0.id)).toBe(3);
    const after = TicketDetail.parse((await team.owner.agent.get(`/api/tickets/${t.id}`).expect(200)).body);
    expect(after.status.name).toBe('Collected');
    expect(after.payment).toMatchObject({ state: 'PAID', invoice: { id: out.invoice.id, status: 'PAID' } });
    expect((await auditOf(adminDb, team.owner.shopId, 'invoice.issued')).some((e) => e.entityId === out.invoice.id)).toBe(true);
    expect((await auditOf(adminDb, team.owner.shopId, 'invoice.discounted')).some((e) => e.entityId === out.invoice.id)).toBe(true);
    // E27: the ticket's lines are locked now.
    const cur = await items(team.owner.agent, t.id);
    const locked = await team.owner.agent
      .post(`/api/tickets/${t.id}/items`)
      .send({ itemsVersion: cur.itemsVersion, item: { kind: 'CUSTOM', description: 'More', unitPrice: gbp(100), taxClass: 'SERVICES' }, quantity: 1 });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ code: 'TICKET_INVOICED', message: expect.stringContaining(out.invoice.numberDisplay) });
    // No full card number anywhere.
    const rows = await adminDb.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM payments WHERE coalesce(reference,'') ~ '[0-9]{12}'`;
    expect(rows[0]!.n).toBe(0);
    await integrityEmpty(team.owner.shopId);
  });

  it('TOTALS_CHANGED when the cart changed since the preview; a full card number is refused', async () => {
    const t = await gbTicket(4000);
    const p = await preview(team.owner.agent, { ticketIds: [t.id] });
    const stale = await team.owner.agent
      .post('/api/sales/checkout')
      .set('Idempotency-Key', key())
      .send({ sessionId: session, ticketIds: [t.id], expectedTotalMinor: p.totals.totalMinor + 100, ticketItemsVersions: p.ticketItemsVersions, tenders: [{ method: 'CASH', amountMinor: p.totals.totalMinor, tenderedMinor: p.totals.totalMinor }] });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('TOTALS_CHANGED');
    expect(stale.body.details.preview.totals.totalMinor).toBe(p.totals.totalMinor);
    const card = await team.owner.agent
      .post('/api/sales/checkout')
      .set('Idempotency-Key', key())
      .send({ sessionId: session, ticketIds: [t.id], expectedTotalMinor: p.totals.totalMinor, ticketItemsVersions: p.ticketItemsVersions, tenders: [{ method: 'CARD', amountMinor: p.totals.totalMinor, reference: '4111 1111 1111 1111' }] });
    expect(card.body.code).toBe('CARD_NUMBER_NOT_ALLOWED');
    // Over-paying by card is refused; cash under the total without allow_unpaid is refused.
    const over = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { pay: (due) => [{ method: 'CARD', amountMinor: due + 100 }] });
    expect(over.res.body.code).toBe('PAYMENT_EXCEEDS_BALANCE');
    const under = await sell(team.frontDesk.agent, session, { ticketIds: [t.id] }, { pay: (due) => [{ method: 'CASH', amountMinor: due - 100, tenderedMinor: due - 100 }] });
    expect(under.res.status).toBe(409);
    expect(under.res.body.code).toBe('BALANCE_DUE_NOT_ALLOWED');
  });

  it('idempotency: missing key 400, replay returns the same invoice, another body 422, 10 parallel → 1 invoice', async () => {
    const t = await gbTicket(3000);
    const p = await preview(team.owner.agent, { ticketIds: [t.id] });
    const body = { sessionId: session, ticketIds: [t.id], expectedTotalMinor: p.totals.totalMinor, ticketItemsVersions: p.ticketItemsVersions, tenders: [{ method: 'CARD', amountMinor: p.totals.totalMinor }] };
    expect((await team.owner.agent.post('/api/sales/checkout').send(body)).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const k = key();
    const results = await Promise.all(Array.from({ length: 10 }, () => team.owner.agent.post('/api/sales/checkout').set('Idempotency-Key', k).send(body)));
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(new Set(results.map((r) => r.body.invoice.id)).size).toBe(1);
    expect(await adminDb.invoice.count({ where: { id: results[0]!.body.invoice.id } })).toBe(1);
    expect(await adminDb.payment.count({ where: { invoiceId: results[0]!.body.invoice.id } })).toBe(1);
    const reuse = await team.owner.agent.post('/api/sales').set('Idempotency-Key', k).send({ ...body, note: 'different' });
    expect(reuse.status).toBe(422);
    expect(reuse.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('a ticket sale without the items versions is refused (E5): 400 VALIDATION_FAILED, nothing written', async () => {
    const t = await gbTicket(2500);
    const p = await preview(team.owner.agent, { ticketIds: [t.id] });
    const res = await team.owner.agent
      .post('/api/sales/checkout')
      .set('Idempotency-Key', key())
      .send({ sessionId: session, ticketIds: [t.id], expectedTotalMinor: p.totals.totalMinor, tenders: [{ method: 'CARD', amountMinor: p.totals.totalMinor }] });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await adminDb.invoiceLine.count({ where: { ticketId: t.id } })).toBe(0);
  });

  it('replay re-renders for the replaying actor: owner checks out with key K, front desk replays K → no cost fields', async () => {
    const p0 = await product(3);
    const t = await gbTicket(2000);
    const k = key();
    const cart = { ticketIds: [t.id], lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1 }] };
    const first = await sell(team.owner.agent, session, cart, { key: k, pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    // The owner sees costs and margins.
    expect(first.body.invoice.lines.some((l) => typeof l.unitCostMinor === 'number')).toBe(true);
    const body = {
      sessionId: session,
      ...cart,
      expectedTotalMinor: first.preview.totals.totalMinor,
      ticketItemsVersions: first.preview.ticketItemsVersions,
      tenders: [{ method: 'CARD', amountMinor: first.preview.totals.amountToPayMinor }],
    };
    const replay = await team.frontDesk.agent.post('/api/sales/checkout').set('Idempotency-Key', k).send(body);
    expect(replay.status, JSON.stringify(replay.body)).toBe(201);
    expect(replay.body.invoice.id).toBe(first.body.invoice.id);
    for (const l of replay.body.invoice.lines as Record<string, unknown>[]) {
      expect(l.unitCostMinor ?? null).toBeNull();
      expect(l.marginMinor ?? null).toBeNull();
    }
    expect(JSON.stringify(replay.body)).not.toContain('"marginMinor":');
    // The actor-neutral facts survive the replay; nothing new was written.
    expect(replay.body).toMatchObject({ changeMinor: first.body.changeMinor, emailQueued: false, print: first.body.print });
    expect(await adminDb.invoice.count({ where: { id: first.body.invoice.id } })).toBe(1);
    // The stored key keeps only the result id and neutral facts, never the rendered invoice.
    const stored = await adminDb.salesIdempotencyKey.findFirstOrThrow({ where: { shopId: team.owner.shopId, scope: 'sales.checkout', key: k } });
    expect(stored.resultId).toBe(first.body.invoice.id);
    expect(JSON.stringify(stored.responseJson)).not.toContain('unitCostMinor');
  });

  it('numbers stay gapless under parallel checkouts (number taken last)', async () => {
    const tickets = await Promise.all(Array.from({ length: 5 }, () => gbTicket(1500)));
    const res = await Promise.all(tickets.map((t) => sell(team.owner.agent, session, { ticketIds: [t.id] })));
    expect(res.map((r) => r.res.status)).toEqual(Array(5).fill(201));
    const all = await adminDb.invoice.findMany({ where: { shopId: team.owner.shopId }, orderBy: { number: 'asc' }, select: { number: true } });
    expect(all.map((i) => i.number)).toEqual(all.map((_, i) => i + 1));
  });

  it('a retail-only walk-in sale (POST /sales alias) has no bill-to; sessions must be open', async () => {
    const p0 = await product(2);
    const { body } = await sell(team.frontDesk.agent, session, { lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1 }] }, { expect: 201 });
    expect(body.invoice.billTo).toMatchObject({ walkIn: true, name: null });
    // Front desk can't discount.
    const disc = await team.frontDesk.agent.post('/api/sales/preview').send({ lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1, discount: { amountMinor: 100, reason: { code: 'GOODWILL' } } }] });
    expect(disc.status).toBe(403);
    // A closed session refuses money.
    const till = (await team.owner.agent.post('/api/registers').send({ name: `Closed till ${++seq}` }).expect(201)).body;
    const closed = (await team.owner.agent.post(`/api/registers/${till.id}/sessions`).set('Idempotency-Key', key()).send({ openingFloatMinor: 0 }).expect(201)).body;
    await team.owner.agent.post(`/api/register-sessions/${closed.id}/close`).set('Idempotency-Key', key()).send({ countedCashMinor: 0, leftInDrawerMinor: 0 }).expect(200);
    const r = await sell(team.owner.agent, closed.id, { lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1 }] });
    expect(r.res.status).toBe(409);
    expect(r.res.body.code).toBe('REGISTER_SESSION_CLOSED');
  });

  it('a balance due needs pos.allow_unpaid and a reason; the rest is taken later (PY3)', async () => {
    const t = await gbTicket(8000);
    const unpaid = { leaveBalance: { reason: 'PAY_NEXT_VISIT' } };
    const fd = await sell(team.frontDesk.agent, session, { ticketIds: [t.id] }, { pay: () => [{ method: 'CASH', amountMinor: 2000, tenderedMinor: 2000 }], extra: unpaid });
    expect(fd.res.status).toBe(403);
    const { body } = await sell(team.manager.agent, session, { ticketIds: [t.id] }, { pay: () => [{ method: 'CASH', amountMinor: 2000, tenderedMinor: 2000 }], extra: unpaid, expect: 201 });
    const inv = InvoiceDetail.parse(body.invoice);
    expect(inv).toMatchObject({ status: 'PARTIALLY_PAID', unpaidReason: 'PAY_NEXT_VISIT', actions: { takePayment: true } });
    expect((await auditOf(adminDb, team.owner.shopId, 'invoice.issued_unpaid')).some((e) => e.entityId === inv.id)).toBe(true);
    const list = (await team.owner.agent.get(`/api/invoices?status=balance_due&sessionId=${session}`).expect(200)).body;
    expect(list.items.map((i: { id: string }) => i.id)).toContain(inv.id);
    expect(list.owedTotalMinor).toBeGreaterThanOrEqual(inv.balanceDueMinor);
    const pay = await team.frontDesk.agent
      .post(`/api/invoices/${inv.id}/payments`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, tenders: [{ method: 'CASH', amountMinor: inv.balanceDueMinor, tenderedMinor: inv.balanceDueMinor + 500 }] });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body).toMatchObject({ changeMinor: 500, invoice: { status: 'PAID', balanceDueMinor: 0 } });
    expect((await auditOf(adminDb, team.owner.shopId, 'payment.recorded')).length).toBeGreaterThan(0);
    const again = await team.frontDesk.agent
      .post(`/api/invoices/${inv.id}/payments`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, tenders: [{ method: 'CARD', amountMinor: 100 }] });
    expect(again.body.code).toBe('PAYMENT_EXCEEDS_BALANCE');
    // Customer tab: mixed list + balance; the customer's ticket list payment filter.
    const docs = (await team.owner.agent.get(`/api/customers/${t.customer.id}/invoices`).expect(200)).body;
    expect(docs.items[0]).toMatchObject({ kind: 'INVOICE', id: inv.id });
    expect(docs.owedMinor).toBe(0);
    expect((await team.owner.agent.get(`/api/customers/${t.customer.id}`).expect(200)).body.balanceDueMinor).toBe(0);
    const paid = (await team.owner.agent.get(`/api/tickets?view=all&customerId=${t.customer.id}&payment=paid`).expect(200)).body;
    expect(paid.items.map((x: { id: string }) => x.id)).toEqual([t.id]);
    expect(paid.items[0].payment).toMatchObject({ state: 'PAID' });
  });
});

describe('product warranty days (WA1.1, E35, QA BUG-03)', () => {
  it('stores, returns and updates a product’s own warrantyDays; the invoice line snapshots it', async () => {
    const p0 = await product(5, { warrantyDays: 30 });
    expect(p0).toMatchObject({ warrantyDays: 30 });
    expect((await adminDb.product.findFirst({ where: { id: p0.id } }))!.warrantyDays).toBe(30);
    const got = (await team.owner.agent.get(`/api/products/${p0.id}`).expect(200)).body;
    expect(got.warrantyDays).toBe(30);
    const patched = await team.owner.agent.patch(`/api/products/${p0.id}`).send({ version: got.version, warrantyDays: 45 });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.warrantyDays).toBe(45);
    const sale = await sell(team.owner.agent, session, { lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1 }] }, { expect: 201 });
    expect(sale.body.invoice.lines[0]).toMatchObject({ warrantyDays: 45, warrantyEndsOn: expect.any(String) });
    // An untouched PATCH keeps it; null goes back to the shop default.
    const keep = await team.owner.agent.patch(`/api/products/${p0.id}`).send({ version: patched.body.version, name: `${p0.name} v2` }).expect(200);
    expect(keep.body.warrantyDays).toBe(45);
    const cleared = await team.owner.agent.patch(`/api/products/${p0.id}`).send({ version: keep.body.version, warrantyDays: null }).expect(200);
    expect(cleared.body.warrantyDays).toBeNull();
    // No product warranty → null in the DTO.
    expect(((await product(1)) as { warrantyDays?: number | null }).warrantyDays).toBeNull();
  });
});

describe('custom ticket line warranty (WA1.2, QA S5 O4)', () => {
  it('a custom line takes an optional warranty on add and edit; the invoice line snapshots it', async () => {
    const t = await checkInNew(team.owner.agent);
    const added = await addItem(team.owner.agent, t.id, {
      item: { kind: 'CUSTOM', description: 'Board repair', unitPrice: gbp(6000), taxClass: 'SERVICES', warrantyDays: 60 },
      quantity: 1,
    });
    const line = added.items.find((i) => i.description === 'Board repair')!;
    expect(line.warrantyDays).toBe(60);
    // A custom line without one has none.
    const plain = await addItem(team.owner.agent, t.id, { item: { kind: 'CUSTOM', description: 'Clean', unitPrice: gbp(1000), taxClass: 'SERVICES' }, quantity: 1 });
    const clean = plain.items.find((i) => i.description === 'Clean')!;
    expect(clean.warrantyDays).toBeNull();
    // Edit: 60 → 45 (front desk can: tickets.edit), timeline item_changed lists the field.
    const edited = await team.frontDesk.agent.patch(`/api/tickets/${t.id}/items/${line.id}`).send({ itemsVersion: plain.itemsVersion, warrantyDays: 45 });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.items.find((i: { id: string }) => i.id === line.id).warrantyDays).toBe(45);
    const ev = await adminDb.ticketEvent.findFirst({ where: { ticketId: t.id, type: 'item_changed' }, orderBy: { createdAt: 'desc' } });
    expect((ev!.data as { changes: { field: string }[] }).changes.map((c) => c.field)).toContain('warrantyDays');
    // Out of range → 400.
    expect((await team.owner.agent.patch(`/api/tickets/${t.id}/items/${line.id}`).send({ itemsVersion: edited.body.itemsVersion, warrantyDays: 731 })).status).toBe(400);
    await setStatus(team.owner.agent, t.id, 'Ready for pickup');
    const sale = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { expect: 201 });
    const inv = sale.body.invoice.lines;
    expect(inv.find((l) => l.description === 'Board repair')).toMatchObject({ warrantyDays: 45, warrantyEndsOn: expect.any(String) });
    expect(inv.find((l) => l.description === 'Clean')).toMatchObject({ warrantyDays: null, warrantyEndsOn: null });
  });

  it('only custom lines take warrantyDays on edit', async () => {
    const svcTicket = await checkInNew(team.owner.agent);
    const part = await product(2);
    const r = await addItem(team.owner.agent, svcTicket.id, { item: { kind: 'PART', productId: part.id }, quantity: 1 });
    const res = await team.owner.agent.patch(`/api/tickets/${svcTicket.id}/items/${r.items[0]!.id}`).send({ itemsVersion: r.itemsVersion, warrantyDays: 30 });
    expect(res.status).toBe(400);
  });
});

describe('deposits (PY4) and Cancel (E24, E28)', () => {
  it('takes a deposit (≤ quote), applies it at checkout and gives an excess back', async () => {
    const t = await gbTicket(5000, { ready: false });
    const dep = (amountMinor: number, k = key()) =>
      team.frontDesk.agent.post(`/api/tickets/${t.id}/deposits`).set('Idempotency-Key', k).send({ sessionId: session, tender: { method: 'CASH', amountMinor, tenderedMinor: amountMinor } });
    const quote = TicketDetail.parse((await team.owner.agent.get(`/api/tickets/${t.id}`).expect(200)).body).payment!.quoteTotalMinor!;
    const tooMuch = await dep(quote + 100);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body).toMatchObject({ code: 'DEPOSIT_EXCEEDS_QUOTE', details: { maxMinor: quote } });
    const ok = DepositResponse.parse((await dep(2000).expect(201)).body);
    expect(ok).toMatchObject({ depositNetMinor: 2000, ticketPaymentState: 'DEPOSIT' });
    expect((await auditOf(adminDb, team.owner.shopId, 'deposit.recorded')).some((e) => e.entityId === ok.payment.id)).toBe(true);
    // Techs see the deposit amount but not the tender.
    const techView = TicketDetail.parse((await team.tech.agent.get(`/api/tickets/${t.id}`).expect(200)).body);
    expect(techView.payment!.deposits[0]).toMatchObject({ amountMinor: 2000, method: null, label: null });
    expect((await setStatus(team.owner.agent, t.id, 'Ready for pickup')).status).toBe(200);
    const { body, preview: p } = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { expect: 201 });
    expect(p.totals).toMatchObject({ depositsAppliedMinor: 2000, amountToPayMinor: p.totals.totalMinor - 2000 });
    expect(body.invoice).toMatchObject({ status: 'PAID', depositsAppliedMinor: 2000 });
  });

  it('Cancel with a deposit → 409 TICKET_HAS_DEPOSIT, then gives it back in the same transaction', async () => {
    const t = await gbTicket(5000, { ready: false });
    await team.frontDesk.agent
      .post(`/api/tickets/${t.id}/deposits`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, tender: { method: 'CARD', amountMinor: 1500, cardLast4: '1111' } })
      .expect(201);
    const body = { reason: 'CUSTOMER_DECLINED', returnedConfirmed: true };
    const blocked = await team.frontDesk.agent.post(`/api/tickets/${t.id}/cancel`).send(body);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('TICKET_HAS_DEPOSIT');
    // Front desk can give it back by the same method; another method needs pos.refund.
    const cash = await team.frontDesk.agent
      .post(`/api/tickets/${t.id}/cancel`)
      .set('Idempotency-Key', key())
      .send({ ...body, depositRefund: { sessionId: session, tenders: [{ method: 'CASH', amountMinor: 1500 }] } });
    expect(cash.status).toBe(403);
    const ok = await team.frontDesk.agent
      .post(`/api/tickets/${t.id}/cancel`)
      .set('Idempotency-Key', key())
      .send({ ...body, depositRefund: { sessionId: session, tenders: [{ method: 'CARD', amountMinor: 1500, cardLast4: '1111' }] } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ status: { name: 'Cancelled' }, payment: { depositNetMinor: 0, refunds: [expect.objectContaining({ kind: 'DEPOSIT', totalMinor: 1500 })] } });
    expect((await auditOf(adminDb, team.owner.shopId, 'deposit.refunded')).length).toBeGreaterThan(0);
  });

  it('Cancel with a cash + card deposit: front desk gives back per method up to what each took (E24, QA BUG-01)', async () => {
    const t = await gbTicket(8000, { ready: false });
    for (const tender of [
      { method: 'CASH', amountMinor: 3000, tenderedMinor: 3000 },
      { method: 'CARD', amountMinor: 2000, cardLast4: '2222' },
    ]) {
      await team.frontDesk.agent.post(`/api/tickets/${t.id}/deposits`).set('Idempotency-Key', key()).send({ sessionId: session, tender }).expect(201);
    }
    const body = { reason: 'CUSTOMER_DECLINED', returnedConfirmed: true };
    const cancel = (agent: typeof team.frontDesk.agent, tenders: unknown[]) =>
      agent.post(`/api/tickets/${t.id}/cancel`).set('Idempotency-Key', key()).send({ ...body, depositRefund: { sessionId: session, tenders } });
    // All £50 as cash: the card £20 would leave the drawer as cash → 403 for front desk.
    expect((await cancel(team.frontDesk.agent, [{ method: 'CASH', amountMinor: 5000 }])).status).toBe(403);
    // Split but tilted to cash (£40 cash + £10 card) is still over the cash taken → 403.
    expect((await cancel(team.frontDesk.agent, [{ method: 'CASH', amountMinor: 4000 }, { method: 'CARD', amountMinor: 1000, cardLast4: '2222' }])).status).toBe(403);
    // Two cash rows that together exceed the cash deposit → 403.
    expect((await cancel(team.frontDesk.agent, [{ method: 'CASH', amountMinor: 2500 }, { method: 'CASH', amountMinor: 2500 }])).status).toBe(403);
    const before = await adminDb.payment.count({ where: { ticketId: t.id } });
    expect(before).toBe(2);
    // The original tenders are fine.
    const ok = await cancel(team.frontDesk.agent, [{ method: 'CASH', amountMinor: 3000 }, { method: 'CARD', amountMinor: 2000, cardLast4: '2222' }]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ payment: { depositNetMinor: 0 } });
  });

  it('Cancel with a cash + card deposit: a manager (pos.refund) may give it all back as cash', async () => {
    const t = await gbTicket(8000, { ready: false });
    for (const tender of [
      { method: 'CASH', amountMinor: 3000, tenderedMinor: 3000 },
      { method: 'CARD', amountMinor: 2000, cardLast4: '2222' },
    ]) {
      await team.frontDesk.agent.post(`/api/tickets/${t.id}/deposits`).set('Idempotency-Key', key()).send({ sessionId: session, tender }).expect(201);
    }
    const ok = await team.manager.agent
      .post(`/api/tickets/${t.id}/cancel`)
      .set('Idempotency-Key', key())
      .send({ reason: 'CUSTOMER_DECLINED', returnedConfirmed: true, depositRefund: { sessionId: session, tenders: [{ method: 'CASH', amountMinor: 5000 }] } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('a manager refunds part of a deposit (pos.refund); front desk cannot', async () => {
    const t = await gbTicket(5000, { ready: false });
    await team.frontDesk.agent
      .post(`/api/tickets/${t.id}/deposits`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, tender: { method: 'CASH', amountMinor: 3000, tenderedMinor: 3000 } })
      .expect(201);
    const body = { sessionId: session, tenders: [{ method: 'CASH', amountMinor: 1000 }] };
    await team.frontDesk.agent.post(`/api/tickets/${t.id}/deposits/refund`).set('Idempotency-Key', key()).send(body).expect(403);
    const r = RefundDetail.parse((await team.manager.agent.post(`/api/tickets/${t.id}/deposits/refund`).set('Idempotency-Key', key()).send(body).expect(201)).body);
    expect(r).toMatchObject({ kind: 'DEPOSIT', number: null, paidOutMinor: 1000, ticket: { id: t.id } });
    expect(r.payments.map((p) => [p.kind, p.amountMinor])).toEqual([['DEPOSIT_RETURN', -1000]]);
    const tooMuch = await team.manager.agent.post(`/api/tickets/${t.id}/deposits/refund`).set('Idempotency-Key', key()).send({ ...body, tenders: [{ method: 'CASH', amountMinor: 5000 }] });
    expect(tooMuch.body.code).toBe('REFUND_TENDER_MISMATCH');
  });
});

describe('Collect guard (E25, E26)', () => {
  it('money owed blocks Collect; pos.allow_unpaid issues an UNPAID invoice in the given session', async () => {
    const t = await gbTicket(6000);
    const blocked = await setStatus(team.owner.agent, t.id, 'Collected');
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ code: 'BALANCE_DUE', details: { balanceDueMinor: expect.any(Number) } });
    const unpaid = { unpaid: { reason: 'BUSINESS_ACCOUNT', sessionId: session } };
    expect((await setStatus(team.frontDesk.agent, t.id, 'Collected', unpaid, key())).status).toBe(403);
    expect((await setStatus(team.owner.agent, t.id, 'Collected', unpaid)).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const k = key();
    const ok = await setStatus(team.owner.agent, t.id, 'Collected', unpaid, k);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ status: { name: 'Collected' }, payment: { state: 'BALANCE_DUE', invoice: { status: 'UNPAID' } } });
    expect((await auditOf(adminDb, team.owner.shopId, 'ticket.collected_unpaid')).some((e) => e.entityId === t.id)).toBe(true);
    // Replay: same response, still one invoice.
    expect((await setStatus(team.owner.agent, t.id, 'Collected', unpaid, k)).status).toBe(200);
    expect(await adminDb.invoiceLine.count({ where: { ticketId: t.id } })).toBe(1);
    // A free ticket collects without an invoice.
    const free = await checkInNew(team.owner.agent);
    await setStatus(team.owner.agent, free.id, 'Ready for pickup');
    expect((await setStatus(team.owner.agent, free.id, 'Collected')).status).toBe(200);
  });

  it('deposits covering the whole price: BALANCE_DUE says so (not "has £0.00 to pay"), even with pos.allow_unpaid', async () => {
    const t = await gbTicket(5000);
    await team.frontDesk.agent
      .post(`/api/tickets/${t.id}/deposits`)
      .set('Idempotency-Key', key())
      .send({ sessionId: session, tender: { method: 'CASH', amountMinor: 5000, tenderedMinor: 5000 } })
      .expect(201);
    const blocked = await setStatus(team.owner.agent, t.id, 'Collected');
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ code: 'BALANCE_DUE', details: { balanceDueMinor: 0, coveredByDeposits: true } });
    expect(blocked.body.message).toMatch(/^T-\d+ is fully covered by deposits\. Check out to issue the invoice\.$/);
    const unpaid = await setStatus(team.owner.agent, t.id, 'Collected', { unpaid: { reason: 'BUSINESS_ACCOUNT', sessionId: session } }, key());
    expect(unpaid.body).toMatchObject({ code: 'BALANCE_DUE', details: { coveredByDeposits: true } });
  });
});

describe('isolation (UK → PK) and races', () => {
  it('a PK user sees nothing of the UK shop', async () => {
    const t = await gbTicket(2000);
    const { body } = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { expect: 201 });
    const a = pk.owner.agent;
    await a.get(`/api/invoices/${body.invoice.id}`).expect(404);
    await a.get(`/api/invoices/${body.invoice.id}/refundable`).expect(404);
    await a.post(`/api/invoices/${body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' }).expect(404);
    await a.get(`/api/customers/${t.customer.id}/invoices`).expect(404);
    expect((await a.get('/api/invoices').expect(200)).body.items).toEqual([]);
    const p = await a.post('/api/sales/preview').send({ ticketIds: [t.id] }).expect(200);
    expect(p.body.problems[0].code).toBe('NOT_FOUND');
    const pkSession = await openSession(adminDb, a, pk.owner.shopId);
    const steal = await a.post('/api/sales/checkout').set('Idempotency-Key', key()).send({ sessionId: session, ticketIds: [t.id], expectedTotalMinor: 0 });
    expect(steal.body.code).toBe('REGISTER_SESSION_REQUIRED');
    const steal2 = await a.post(`/api/tickets/${t.id}/deposits`).set('Idempotency-Key', key()).send({ sessionId: pkSession, tender: { method: 'CASH', amountMinor: 100, tenderedMinor: 100 } });
    expect(steal2.status).toBe(404);
    expect((await a.get(`/api/invoices/lookup?number=${body.invoice.numberDisplay}`)).status).toBe(404);
  });

  it('two checkouts of one ticket: one invoice, the other 409 TICKET_ALREADY_INVOICED', async () => {
    const t = await gbTicket(2500);
    const [a, b] = await Promise.all([sell(team.owner.agent, session, { ticketIds: [t.id] }), sell(team.manager.agent, session, { ticketIds: [t.id] })]);
    const statuses = [a.res.status, b.res.status].sort();
    expect(statuses).toEqual([201, 409]);
    expect([a, b].find((r) => r.res.status === 409)!.res.body.code).toBe('TICKET_ALREADY_INVOICED');
    expect(await adminDb.invoiceLine.count({ where: { ticketId: t.id } })).toBe(1);
  });

  it('"Prevent selling below zero": two sales of the last unit → one sale, one 409 INSUFFICIENT_STOCK', async () => {
    const s = (await team.owner.agent.get('/api/shop/inventory-settings').expect(200)).body;
    await team.owner.agent.patch('/api/shop/inventory-settings').send({ version: s.version, preventNegativeStock: true }).expect(200);
    try {
      const p0 = await product(1);
      const cart = { lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1 }] };
      const [a, b] = await Promise.all([sell(team.owner.agent, session, cart), sell(team.manager.agent, session, cart)]);
      expect([a.res.status, b.res.status].sort()).toEqual([201, 409]);
      expect([a, b].find((r) => r.res.status === 409)!.res.body.code).toBe('INSUFFICIENT_STOCK');
      expect(await onHand(p0.id)).toBe(0);
      await integrityEmpty(team.owner.shopId);
    } finally {
      const s2 = (await team.owner.agent.get('/api/shop/inventory-settings').expect(200)).body;
      await team.owner.agent.patch('/api/shop/inventory-settings').send({ version: s2.version, preventNegativeStock: false }).expect(200);
    }
  });
});

