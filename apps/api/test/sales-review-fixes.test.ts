/**
 * Sprint 5 backend review fixes (real Postgres, app role + RLS):
 *  1. a 0-price line can be refunded for restocking only (credit note of 0, numbered);
 *  2. restock is decided by the SALE the line made, so a product made untracked since still takes its return;
 *  3. SALE_RETURN (refund and void) carries the sale line's cost, not today's average (and leaves the average alone);
 *  4. replays re-render for the replaying actor (deposit / payment / refund / void / cash movement / collect-unpaid);
 *  5. invoice payment vs customer erase: the payment waits at the customer (level 3), no lock cycle, no retry;
 *  6. a void only un-collects tickets this invoice collected, with the status history event;
 *  8. a close whose stored expected cash differs from the session's cash is refused by the database;
 *  9. "paid this year" on the customer tab ignores voided sales of later years.
 */
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { InvoiceDetail, RefundableResponse, RefundDetail, type TicketDetail } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../src/auth/auth-context';
import { InvoicesService } from '../src/sales/invoices.service';
import { whileLockedThen } from './concurrency';
import { createTestApp } from './helpers';
import { statuses } from './s2';
import { createPart, type ShopTeam, shopTeam } from './s3a';
import { key, openSession, sell, setStatus, ticketWithLine } from './s5';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let session: string;
let seq = 0;
let warn: ReturnType<typeof vi.spyOn> | undefined;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  team = await shopTeam(app, adminDb, 'US', 'S5 Review Fixes');
  session = await openSession(adminDb, team.owner.agent, team.owner.shopId, 50_000);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});
afterEach(() => warn?.mockRestore());

const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });
const product = (opts: { price?: number; cost?: number; opening?: number } = {}) =>
  createPart(team.owner.agent, { name: `Review item ${++seq}`, sku: `REV-${seq}`, kind: 'ACCESSORY', price: usd(opts.price ?? 2500), cost: usd(opts.cost ?? 1000), openingStock: opts.opening ?? 5 });
const onHand = async (productId: string) => (await adminDb.stockLevel.findFirst({ where: { productId } }))?.onHand ?? 0;
const refundable = async (invoiceId: string) => RefundableResponse.parse((await team.owner.agent.get(`/api/invoices/${invoiceId}/refundable`).expect(200)).body);
const returns = (invoiceId: string) => adminDb.stockMovement.findMany({ where: { invoiceId, kind: 'SALE_RETURN' } });
const refund = (invoiceId: string, version: number, lines: unknown[], tenders: unknown[] = []) =>
  team.owner.agent.post(`/api/invoices/${invoiceId}/refunds`).set('Idempotency-Key', key()).send({ sessionId: session, version, lines, reason: 'FAULTY', tenders });

describe('refund restock (items 1–3)', () => {
  it('a 0-price line refunds for restocking only: a numbered credit note of 0, stock back', async () => {
    const free = await product({ price: 0, cost: 400 });
    const paid = await product();
    const { body } = await sell(team.owner.agent, session, { lines: [{ kind: 'PRODUCT', productId: free.id, quantity: 1 }, { kind: 'PRODUCT', productId: paid.id, quantity: 1 }] }, {
      pay: (due) => [{ method: 'CARD', amountMinor: due }],
      expect: 201,
    });
    const r0 = await refundable(body.invoice.id);
    const line = r0.lines.find((l) => l.totalMinor === 0)!;
    expect(line).toMatchObject({ isTracked: true, restockDefault: true });
    expect(await onHand(free.id)).toBe(4);
    const res = await refund(body.invoice.id, r0.version, [{ invoiceLineId: line.invoiceLineId, quantity: 1, restock: true }]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const cn = RefundDetail.parse(res.body);
    expect(cn).toMatchObject({ kind: 'INVOICE', totalMinor: 0, paidOutMinor: 0, numberDisplay: expect.stringMatching(/^CN-\d{5}$/) });
    expect(cn.lines[0]).toMatchObject({ quantity: 1, restockedQuantity: 1, totalMinor: 0 });
    expect(await onHand(free.id)).toBe(5);
    // Nothing to credit and nothing to restock is still refused.
    const r1 = await refundable(body.invoice.id);
    const paidLine = r1.lines.find((l) => l.totalMinor > 0)!;
    const none = await refund(body.invoice.id, r1.version, [{ invoiceLineId: paidLine.invoiceLineId, amountMinor: 0, restock: false }]);
    expect(none.status).toBe(400);
  });

  it('a product untracked since the sale still takes its return; amount-only refunds never restock', async () => {
    const p0 = await product();
    const { body } = await sell(team.owner.agent, session, { lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 2 }] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    await adminDb.product.update({ where: { id: p0.id }, data: { trackStock: false } });
    const r0 = await refundable(body.invoice.id);
    expect(r0.lines[0]).toMatchObject({ isTracked: true });
    const lineId = r0.lines[0]!.invoiceLineId;
    const amountOnly = await refund(body.invoice.id, r0.version, [{ invoiceLineId: lineId, amountMinor: 500, restock: true }], [{ method: 'CARD', amountMinor: 500 }]);
    expect(amountOnly.status).toBe(400);
    expect(amountOnly.body.code).toBe('VALIDATION_FAILED');
    const one = body.invoice.lines[0]!.totalMinor / 2;
    const res = await refund(body.invoice.id, r0.version, [{ invoiceLineId: lineId, quantity: 1, restock: true }], [{ method: 'CARD', amountMinor: one }]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await returns(body.invoice.id)).map((m) => m.quantity)).toEqual([1]);
    expect(await onHand(p0.id)).toBe(4);
    // The last unit goes back too; then the line has nothing left to restock.
    const r1 = await refundable(body.invoice.id);
    const last = await refund(body.invoice.id, r1.version, [{ invoiceLineId: lineId, quantity: 1, restock: true }], [{ method: 'CARD', amountMinor: one }]);
    expect(last.status, JSON.stringify(last.body)).toBe(201);
    expect(await onHand(p0.id)).toBe(5);
    const r2 = await refundable(body.invoice.id);
    expect(r2.lines[0]).toMatchObject({ remainingQty: 0, isTracked: false });
  });

  it('SALE_RETURN carries the sale line cost (refund and void), and the average is unchanged', async () => {
    const p0 = await product({ cost: 1000, opening: 4 });
    const { body } = await sell(team.owner.agent, session, { lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 2 }] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    expect(body.invoice.lines[0]!.unitCostMinor).toBe(1000);
    // The average moves after the sale: 2 on hand at 1000 + 2 received at 2000 → 1500.
    await team.manager.agent.post(`/api/products/${p0.id}/receive`).send({ quantity: 2, unitCost: usd(2000) }).expect(200);
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: p0.id } })).costMinor).toBe(1500);
    const r0 = await refundable(body.invoice.id);
    const one = body.invoice.lines[0]!.totalMinor / 2;
    const res = await refund(body.invoice.id, r0.version, [{ invoiceLineId: r0.lines[0]!.invoiceLineId, quantity: 1, restock: true }], [{ method: 'CARD', amountMinor: one }]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await returns(body.invoice.id)).map((m) => m.unitCostMinor)).toEqual([1000]);
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: p0.id } })).costMinor).toBe(1500);

    // Void of another sale after the average moved.
    const p1 = await product({ cost: 800, opening: 2 });
    const sale = await sell(team.owner.agent, session, { lines: [{ kind: 'PRODUCT', productId: p1.id, quantity: 1 }] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    await team.manager.agent.post(`/api/products/${p1.id}/receive`).send({ quantity: 1, unitCost: usd(2000) }).expect(200);
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: p1.id } })).costMinor).toBe(1400);
    await team.owner.agent.post(`/api/invoices/${sale.body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' }).expect(200);
    expect((await returns(sale.body.invoice.id)).map((m) => m.unitCostMinor)).toEqual([800]);
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: p1.id } })).costMinor).toBe(1400);
  });
});

describe('replays re-render for the replaying actor (item 4)', () => {
  it('invoice payment (front desk) and refund (manager) keys replay re-rendered; no cost fields for front desk', async () => {
    const p0 = await product({ cost: 900 });
    const t = await ticketWithLine(team.owner.agent, 6000);
    const sold = await sell(team.owner.agent, session, { ticketIds: [t.id], lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1 }] }, {
      pay: () => [{ method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 }],
      extra: { leaveBalance: { reason: 'PAY_NEXT_VISIT' } },
      expect: 201,
    });
    const id = sold.body.invoice.id;
    const noCost = (inv: Record<string, unknown>) => {
      for (const l of inv.lines as Record<string, unknown>[]) expect(l.unitCostMinor ?? null).toBeNull();
      expect(JSON.stringify(inv)).not.toContain('"marginMinor":');
    };
    // Payment: the owner pays with key K, front desk replays K.
    const kPay = key();
    const payBody = { sessionId: session, tenders: [{ method: 'CARD', amountMinor: 500 }] };
    const first = await team.owner.agent.post(`/api/invoices/${id}/payments`).set('Idempotency-Key', kPay).send(payBody);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.invoice.lines.some((l: { unitCostMinor?: number }) => l.unitCostMinor === 900)).toBe(true);
    const replay = await team.frontDesk.agent.post(`/api/invoices/${id}/payments`).set('Idempotency-Key', kPay).send(payBody);
    expect(replay.status).toBe(201);
    expect(replay.body.payments.map((p: { id: string }) => p.id)).toEqual(first.body.payments.map((p: { id: string }) => p.id));
    noCost(replay.body.invoice);
    expect(await adminDb.payment.count({ where: { invoiceId: id, kind: 'SALE' } })).toBe(2);

    // Refund: owner, replayed by a manager (pos.refund) — the credit note is the same; facts survive.
    const r0 = await refundable(id);
    const kRefund = key();
    const refundBody = { sessionId: session, version: r0.version, lines: [{ invoiceLineId: r0.lines[0]!.invoiceLineId, amountMinor: 500, restock: false }], reason: 'PRICE_ADJUSTMENT', tenders: [] };
    const cn = await team.owner.agent.post(`/api/invoices/${id}/refunds`).set('Idempotency-Key', kRefund).send(refundBody);
    expect(cn.status, JSON.stringify(cn.body)).toBe(201);
    const cnReplay = await team.manager.agent.post(`/api/invoices/${id}/refunds`).set('Idempotency-Key', kRefund).send(refundBody);
    expect(cnReplay.body).toMatchObject({ id: cn.body.id, emailQueued: false, exceedsExpectedCash: false });

    // Stored keys hold the result id and neutral facts only.
    const keys = await adminDb.salesIdempotencyKey.findMany({ where: { shopId: team.owner.shopId, key: { in: [kPay, kRefund] } } });
    for (const k of keys) {
      expect(k.resultId).not.toBeNull();
      expect(JSON.stringify(k.responseJson)).not.toContain('unitCostMinor');
    }
  });

  it('void and collect-unpaid keys replayed by front desk carry no cost fields', async () => {
    const p0 = await product({ cost: 700 });
    const sold = await sell(team.owner.agent, session, { lines: [{ kind: 'PRODUCT', productId: p0.id, quantity: 1 }] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    const kVoid = key();
    const v = await team.owner.agent.post(`/api/invoices/${sold.body.invoice.id}/void`).set('Idempotency-Key', kVoid).send({ reason: 'WRONG_ITEMS' });
    expect(v.status).toBe(200);
    expect(v.body.lines[0].unitCostMinor).toBe(700);
    const vr = await team.frontDesk.agent.post(`/api/invoices/${sold.body.invoice.id}/void`).set('Idempotency-Key', kVoid).send({ reason: 'WRONG_ITEMS' });
    expect(vr.status).toBe(200);
    expect(InvoiceDetail.parse(vr.body).status).toBe('VOID');
    expect(vr.body.lines[0].unitCostMinor ?? null).toBeNull();

    // Collect-unpaid (ticket.collect_unpaid): the ticket detail is re-rendered for the replaying actor.
    const t = await ticketWithLine(team.owner.agent, 3000);
    const kCollect = key();
    const st = await statuses(team.owner.agent);
    const body = { statusId: st.Collected!.id, unpaid: { reason: 'BUSINESS_ACCOUNT', sessionId: session } };
    const c1 = await team.owner.agent.post(`/api/tickets/${t.id}/status`).set('Idempotency-Key', kCollect).send(body);
    expect(c1.status, JSON.stringify(c1.body)).toBe(200);
    const c2 = await team.frontDesk.agent.post(`/api/tickets/${t.id}/status`).set('Idempotency-Key', kCollect).send(body);
    expect(c2.status, JSON.stringify(c2.body)).toBe(200);
    expect((c2.body as TicketDetail).id).toBe(t.id);
    const stored = await adminDb.salesIdempotencyKey.findFirstOrThrow({ where: { shopId: team.owner.shopId, key: kCollect } });
    expect(stored.responseJson).toEqual({ status: 200, body: {} });
  });

  it('a cash movement replayed by front desk hides expected cash (re-rendered, not the stored body)', async () => {
    const k = key();
    const body = { kind: 'PAY_IN', amountMinor: 500, reason: 'FLOAT_TOP_UP' };
    const first = await team.owner.agent.post(`/api/register-sessions/${session}/cash-movements`).set('Idempotency-Key', k).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(typeof first.body.expectedCashMinor).toBe('number');
    const replay = await team.frontDesk.agent.post(`/api/register-sessions/${session}/cash-movements`).set('Idempotency-Key', k).send(body);
    expect(replay.status).toBe(201);
    expect(replay.body.movement.id).toBe(first.body.movement.id);
    expect(replay.body.expectedCashMinor).toBeUndefined();
  });
});

describe('invoice payment vs customer erase (item 5)', () => {
  it('a payment that starts while an erase holds the customer waits at level 3, then succeeds (no lock cycle, no retry)', async () => {
    warn = vi.spyOn(Logger.prototype, 'warn');
    const t = await ticketWithLine(team.owner.agent, 4000);
    const sold = await sell(team.owner.agent, session, { ticketIds: [t.id] }, {
      pay: () => [{ method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 }],
      extra: { leaveBalance: { reason: 'PAY_NEXT_VISIT' }, collect: { ticketIds: [t.id] } },
      expect: 201,
    });
    const inv = sold.body.invoice;
    // The owner transaction runs what eraseCustomer does: the customer FOR UPDATE first, then (once the payment is
    // waiting) the erase proper, which rewrites the customer's tickets and unlinks the invoices. Before the fix the
    // payment held the ticket and invoice and waited for the customer through its FK → lock cycle → retry.
    const res = await whileLockedThen(
      adminDb,
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.shop_id', ${team.owner.shopId}, true)`;
        await tx.$queryRaw`SELECT id FROM customers WHERE id = ${t.customer.id} FOR UPDATE`;
      },
      () => team.owner.agent.post(`/api/invoices/${inv.id}/payments`).set('Idempotency-Key', key()).send({ sessionId: session, tenders: [{ method: 'CARD', amountMinor: inv.balanceDueMinor }] }),
      async (tx) => {
        await tx.$queryRaw`SELECT app_erase_customer(${t.customer.id})`;
        await tx.$queryRaw`SELECT app_erase_customer_sales(${t.customer.id})`;
      },
      { waitMs: 600, holdMs: 1500 },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const retries = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('Transaction retry'));
    expect(retries).toEqual([]);
    // The payment went in after the erase: unlinked like the rest.
    const pays = await adminDb.payment.findMany({ where: { invoiceId: inv.id } });
    expect(pays.every((p) => p.customerId === null)).toBe(true);
  });
});

describe('void un-collects only what this invoice collected (item 6)', () => {
  it('collected at checkout → back to Ready with a status_changed event; collected later → stays Collected', async () => {
    const st = await statuses(team.owner.agent);
    const a = await ticketWithLine(team.owner.agent, 2000);
    const s1 = await sell(team.owner.agent, session, { ticketIds: [a.id] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], extra: { collect: { ticketIds: [a.id] } }, expect: 201 });
    await team.owner.agent.post(`/api/invoices/${s1.body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' }).expect(200);
    const ta = (await team.owner.agent.get(`/api/tickets/${a.id}`).expect(200)).body as TicketDetail;
    expect(ta.status.name).toBe('Ready for pickup');
    const events = await adminDb.ticketEvent.findMany({ where: { ticketId: a.id, type: 'status_changed' }, orderBy: { createdAt: 'asc' } });
    expect(events.at(-1)!.data).toMatchObject({ fromStatusId: st.Collected!.id, toStatusId: st['Ready for pickup']!.id });

    // Paid in full at the till, collected afterwards from the ticket: the void leaves the collection alone.
    const b = await ticketWithLine(team.owner.agent, 2000);
    const s2 = await sell(team.owner.agent, session, { ticketIds: [b.id] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    const collect = await setStatus(team.owner.agent, b.id, 'Collected');
    expect(collect.status, JSON.stringify(collect.body)).toBe(200);
    await team.owner.agent.post(`/api/invoices/${s2.body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' }).expect(200);
    const tb = (await team.owner.agent.get(`/api/tickets/${b.id}`).expect(200)).body as TicketDetail;
    expect(tb.status.name).toBe('Collected');
  });
});

describe('register close and customer tab (items 8, 9)', () => {
  it('the database refuses a close whose expected cash is not the session cash', async () => {
    const reg = (await team.owner.agent.post('/api/registers').send({ name: `Review till ${++seq}` }).expect(201)).body;
    const s = (await team.owner.agent.post(`/api/registers/${reg.id}/sessions`).set('Idempotency-Key', key()).send({ openingFloatMinor: 2000 }).expect(201)).body.id as string;
    const close = (expectedCashMinor: number) =>
      adminDb.registerSession.update({
        where: { id: s },
        data: { status: 'CLOSED', closedAt: new Date(), closedByUserId: team.owner.userId, expectedCashMinor, countedCashMinor: 2000, overShortMinor: 2000 - expectedCashMinor, leftInDrawerMinor: 0, zReport: {} },
      });
    await expect(close(2500)).rejects.toThrow(/REGISTER_EXPECTED_CASH_MISMATCH/);
    await close(2000);
  });

  it('"paid this year" ignores voided sales of later years', async () => {
    const t = await ticketWithLine(team.owner.agent, 3000);
    const sold = await sell(team.owner.agent, session, { ticketIds: [t.id] }, { pay: (due) => [{ method: 'CARD', amountMinor: due }], expect: 201 });
    await team.owner.agent.post(`/api/invoices/${sold.body.invoice.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' }).expect(200);
    const actor: Actor = { userId: team.owner.userId, shopId: team.owner.shopId, role: 'OWNER', name: 'Owner', email: 'owner@example.test' };
    const lastYear = new Date(Date.now() - 366 * 86_400_000);
    const docs = await app.get(InvoicesService).customerDocuments(actor, t.customer.id, undefined, 25, lastYear);
    expect(docs.paidThisYearMinor).toBe(0);
  });
});
