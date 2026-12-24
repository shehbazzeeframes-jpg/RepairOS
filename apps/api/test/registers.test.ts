/**
 * Sprint 5 §1 Settings → Sales & registers and §2 register sessions (real Postgres, app role + RLS):
 *  - sales settings: read for `pos.sell`, edit for `settings.manage`, version, numbers only go up, payment methods
 *    (usedCount, switch off not delete), cash rounding per currency, whole rupees (PK);
 *  - registers: max 3 active, unique names, archive / restore rules;
 *  - sessions: open with a counted float (one open per register), pay in / out with `exceedsExpectedCash`, the blind
 *    close (operator view never carries expected cash), count attempts, note above the threshold, the stored Z-report
 *    = the sum of the session's rows, history (full vs `mine`), notes, the 18-hour flag;
 *  - Idempotency-Key on every money write (required, replay, reuse with another body);
 *  - the dashboard `sales` block; tenant isolation (UK → PK and UK → US probes); races (two opens, close vs pay-out).
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  CashMovementResponse,
  CloseCheckResponse,
  DashboardSummary,
  DrawerCheckResponse,
  Register,
  RegisterListResponse,
  RegisterSessionDto,
  RegisterSessionListResponse,
  SalesSettings,
  zReportSummary,
  type ZReportSummary,
} from '@repairos/contracts';
import {
  PrismaClient,
  nextInvoiceNumber,
  recomputeInvoiceBalance,
  sessionExpectedCash,
  tenantDb,
} from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDateOf } from '../src/common/time';
import { loadSessionRows } from '../src/registers/session-read';
import { whileLocked } from './concurrency';
import { addMember, auditOf, ownerWithShop, type Member, type OwnerWithShop } from './fixtures';
import { createTestApp, type Agent } from './helpers';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let us: OwnerWithShop;
let uk: OwnerWithShop;
let pk: OwnerWithShop;
let fd: Member;
let tech: Member;
let usMain: string;
let ukMain: string;
let pkMain: string;

const key = () => randomUUID();
const db = (shopId: string, userId: string) => tenantDb(appDb, { shopId, userId });

async function businessDate(shopId: string): Promise<Date> {
  const shop = await adminDb.shop.findUniqueOrThrow({
    where: { id: shopId },
    select: { timezone: true },
  });
  return new Date(`${localDateOf(new Date(), shop.timezone)}T00:00:00Z`);
}

interface Tender {
  method: 'CASH' | 'CARD' | 'OTHER';
  amountMinor: number;
  otherMethodId?: string;
  label?: string;
  by?: string;
}

/** A minimal invoice with tenders written straight to the tables (the checkout endpoint is the sales module's). */
async function sell(
  shopId: string,
  userId: string,
  sessionId: string,
  totalMinor: number,
  tenders: Tender[],
) {
  const session = await adminDb.registerSession.findUniqueOrThrow({ where: { id: sessionId } });
  const bd = await businessDate(shopId);
  return db(shopId, userId).tx(async (tx) => {
    const invoiceId = randomUUID();
    const { number, prefix } = await nextInvoiceNumber(tx, shopId);
    await tx.invoice.create({
      data: {
        id: invoiceId,
        shopId,
        number,
        numberDisplay: `${prefix}${String(number).padStart(5, '0')}`,
        currency: 'USD',
        pricesIncludeTax: false,
        grossSubtotalMinor: totalMinor,
        lineDiscountMinor: 0,
        subtotalMinor: totalMinor,
        taxTotalMinor: 0,
        totalMinor,
        sessionId,
        registerId: session.registerId,
        businessDate: bd,
        createdByUserId: userId,
      },
    });
    await tx.invoiceLine.create({
      data: {
        shopId,
        invoiceId,
        position: 0,
        kind: 'CUSTOM',
        description: 'Repair',
        quantity: 1,
        unitPriceMinor: totalMinor,
        taxClass: 'EXEMPT',
        rateMilliPct: 0,
        grossMinor: totalMinor,
        netMinor: totalMinor,
        taxMinor: 0,
        totalMinor,
      },
    });
    for (const t of tenders) {
      await tx.payment.create({
        data: {
          shopId,
          kind: 'SALE',
          invoiceId,
          method: t.method,
          otherMethodId: t.otherMethodId ?? null,
          methodLabel: t.label ?? (t.method === 'CASH' ? 'Cash' : 'Card'),
          amountMinor: t.amountMinor,
          tenderedMinor: t.method === 'CASH' ? t.amountMinor : null,
          changeMinor: t.method === 'CASH' ? 0 : null,
          sessionId,
          registerId: session.registerId,
          businessDate: bd,
          createdByUserId: t.by ?? userId,
        },
      });
    }
    await recomputeInvoiceBalance(tx, invoiceId);
    return invoiceId;
  });
}

function openOn(agent: Agent, registerId: string, floatMinor: number, k = key()) {
  return agent
    .post(`/api/registers/${registerId}/sessions`)
    .set('Idempotency-Key', k)
    .send({ openingFloatMinor: floatMinor });
}

async function mainRegister(shopId: string): Promise<string> {
  return (await adminDb.register.findFirstOrThrow({ where: { shopId, name: 'Main register' } })).id;
}

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  us = await ownerWithShop(app, { country: 'US', name: 'Olivia Owner', shopName: 'Reg US' });
  uk = await ownerWithShop(app, { country: 'GB', name: 'Uma Owner', shopName: 'Reg UK' });
  pk = await ownerWithShop(app, { country: 'PK', name: 'Parveen Owner', shopName: 'Reg PK' });
  fd = await addMember(app, adminDb, us.shopId, 'FRONT_DESK', 'Sara Desk');
  tech = await addMember(app, adminDb, us.shopId, 'TECHNICIAN', 'Tom Tech');
  usMain = await mainRegister(us.shopId);
  ukMain = await mainRegister(uk.shopId);
  pkMain = await mainRegister(pk.shopId);
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

// ---------------------------------------------------------------------------------------------------------------------

describe('Settings → Sales & registers (ST1)', () => {
  it('pos.sell reads the market defaults; technicians cannot', async () => {
    const s = SalesSettings.parse(
      (await fd.agent.get('/api/shop/sales-settings').expect(200)).body,
    );
    expect(s).toMatchObject({
      invoicePrefix: 'INV-',
      nextInvoiceNumber: 1,
      creditNotePrefix: 'CN-',
      cashRoundingUnitMinor: null,
      currency: 'USD',
      cashVarianceNoteThresholdMinor: 500,
    });
    expect(s.otherPaymentMethods.map((m) => [m.label, m.active, m.usedCount])).toEqual([
      ['Zelle', true, 0],
      ['Venmo', true, 0],
      ['Check', true, 0],
    ]);
    const pkS = SalesSettings.parse(
      (await pk.agent.get('/api/shop/sales-settings').expect(200)).body,
    );
    expect(pkS.otherPaymentMethods.map((m) => m.label)).toEqual([
      'JazzCash',
      'Easypaisa',
      'Bank transfer',
    ]);
    expect(pkS.cashVarianceNoteThresholdMinor).toBe(50_000);
    await tech.agent.get('/api/shop/sales-settings').expect(403);
    await fd.agent
      .patch('/api/shop/sales-settings')
      .send({ version: s.version, invoicePrefix: 'X-' })
      .expect(403);
  });

  it('owner edits numbers (only up), methods, rounding, float, threshold, policy, warranty, print; audited without free text', async () => {
    const s = SalesSettings.parse(
      (await us.agent.get('/api/shop/sales-settings').expect(200)).body,
    );
    const [zelle, venmo] = s.otherPaymentMethods;
    const res = await us.agent
      .patch('/api/shop/sales-settings')
      .send({
        version: s.version,
        invoicePrefix: 'SALE-',
        nextInvoiceNumber: 42,
        nextCreditNoteNumber: 7,
        cashRoundingUnitMinor: 5,
        defaultOpeningFloatMinor: 10_000,
        cashVarianceNoteThresholdMinor: 300,
        emailReceiptByDefault: false,
        afterCheckoutPrint: 'FULL_PAGE',
        refundPolicyText: 'Returns within 14 days with the receipt.',
        defaultProductWarrantyDays: 30,
        otherPaymentMethods: [
          { id: zelle!.id, label: 'Zelle QR', active: true },
          { id: venmo!.id, label: 'Venmo', active: false },
          { label: 'Cash App', active: true },
        ],
      })
      .expect(200);
    const after = SalesSettings.parse(res.body);
    expect(after).toMatchObject({
      invoicePrefix: 'SALE-',
      nextInvoiceNumber: 42,
      nextCreditNoteNumber: 7,
      cashRoundingUnitMinor: 5,
      version: s.version + 1,
    });
    expect(after.otherPaymentMethods.map((m) => [m.label, m.active])).toEqual([
      ['Zelle QR', true],
      ['Venmo', false],
      ['Cash App', true],
    ]);
    expect(after.otherPaymentMethods[0]!.id).toBe(zelle!.id);
    const [event] = await auditOf(adminDb, us.shopId, 'shop.sales_settings_updated');
    expect(event!.after).toMatchObject({
      changed: expect.arrayContaining([
        'invoicePrefix',
        'nextInvoiceNumber',
        'otherPaymentMethods',
        'refundPolicyText',
      ]),
      nextInvoiceNumber: 42,
    });
    expect(JSON.stringify(event)).not.toMatch(/Returns within|Zelle|Cash App|SALE-/);

    // stale version, lower numbers, rounding not for USD, duplicate / reserved labels
    await us.agent
      .patch('/api/shop/sales-settings')
      .send({ version: s.version, invoicePrefix: 'A-' })
      .expect(409);
    const low = await us.agent
      .patch('/api/shop/sales-settings')
      .send({ version: after.version, nextInvoiceNumber: 41 })
      .expect(400);
    expect(low.body).toMatchObject({ code: 'INVOICE_NUMBER_TOO_LOW', details: { min: 42 } });
    expect(low.body.message).toContain('42');
    expect(
      (
        await us.agent
          .patch('/api/shop/sales-settings')
          .send({ version: after.version, cashRoundingUnitMinor: 500 })
          .expect(400)
      ).body.code,
    ).toBe('VALIDATION_FAILED');
    const dup = await us.agent
      .patch('/api/shop/sales-settings')
      .send({
        version: after.version,
        otherPaymentMethods: [{ label: 'Venmo' }, { label: 'venmo' }],
      })
      .expect(409);
    expect(dup.body.code).toBe('PAYMENT_METHOD_DUPLICATE');
    expect(
      (
        await us.agent
          .patch('/api/shop/sales-settings')
          .send({ version: after.version, otherPaymentMethods: [{ label: 'Card' }] })
          .expect(409)
      ).body.code,
    ).toBe('PAYMENT_METHOD_DUPLICATE');
    expect(
      (
        await us.agent
          .patch('/api/shop/sales-settings')
          .send({ version: after.version, otherPaymentMethods: [{ id: 'nope', label: 'X' }] })
          .expect(400)
      ).body.code,
    ).toBe('VALIDATION_FAILED');
    // A no-op save changes nothing and writes no audit event.
    const n = (await auditOf(adminDb, us.shopId, 'shop.sales_settings_updated')).length;
    expect(
      (
        await us.agent
          .patch('/api/shop/sales-settings')
          .send({ version: after.version, nextInvoiceNumber: 42 })
          .expect(200)
      ).body.version,
    ).toBe(after.version);
    expect(await auditOf(adminDb, us.shopId, 'shop.sales_settings_updated')).toHaveLength(n);
  });

  it('PK: rounding Rs 5 / Rs 10 only, whole rupees', async () => {
    const s = SalesSettings.parse(
      (await pk.agent.get('/api/shop/sales-settings').expect(200)).body,
    );
    await pk.agent
      .patch('/api/shop/sales-settings')
      .send({ version: s.version, cashRoundingUnitMinor: 5 })
      .expect(400);
    await pk.agent
      .patch('/api/shop/sales-settings')
      .send({ version: s.version, defaultOpeningFloatMinor: 150_050 })
      .expect(400);
    const ok = SalesSettings.parse(
      (
        await pk.agent
          .patch('/api/shop/sales-settings')
          .send({
            version: s.version,
            cashRoundingUnitMinor: 1000,
            defaultOpeningFloatMinor: 500_000,
          })
          .expect(200)
      ).body,
    );
    expect(ok).toMatchObject({ cashRoundingUnitMinor: 1000, defaultOpeningFloatMinor: 500_000 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('Registers (ST2)', () => {
  it('Main register exists; add up to 3 active, unique names, rename, archive / restore', async () => {
    const list = RegisterListResponse.parse(
      (await fd.agent.get('/api/registers').expect(200)).body,
    );
    expect(list.items.map((r) => r.name)).toEqual(['Main register']);
    expect(list.items[0]!.openSession).toBeNull();
    await tech.agent.get('/api/registers').expect(403);
    await fd.agent.post('/api/registers').send({ name: 'Back office' }).expect(403);

    const back = Register.parse(
      (await us.agent.post('/api/registers').send({ name: 'Back office' }).expect(201)).body,
    );
    expect(
      (await us.agent.post('/api/registers').send({ name: 'back OFFICE' }).expect(409)).body.code,
    ).toBe('REGISTER_NAME_TAKEN');
    const bench = Register.parse(
      (await us.agent.post('/api/registers').send({ name: 'Bench' }).expect(201)).body,
    );
    expect(
      (await us.agent.post('/api/registers').send({ name: 'Fourth' }).expect(409)).body.code,
    ).toBe('REGISTER_LIMIT');
    expect(
      (
        await us.agent
          .patch(`/api/registers/${bench.id}`)
          .send({ name: 'Main register' })
          .expect(409)
      ).body.code,
    ).toBe('REGISTER_NAME_TAKEN');
    expect(
      Register.parse(
        (
          await us.agent
            .patch(`/api/registers/${bench.id}`)
            .send({ name: 'Repair bench' })
            .expect(200)
        ).body,
      ).name,
    ).toBe('Repair bench');

    const archived = Register.parse(
      (await us.agent.post(`/api/registers/${bench.id}/archive`).expect(200)).body,
    );
    expect(archived.archivedAt).not.toBeNull();
    await us.agent.post(`/api/registers/${bench.id}/archive`).expect(409);
    // An archived register can't be opened; its name is free again.
    expect((await openOn(us.agent, bench.id, 0)).body.code).toBe('REGISTER_ARCHIVED');
    const other = Register.parse(
      (await us.agent.post('/api/registers').send({ name: 'Repair bench' }).expect(201)).body,
    );
    expect((await us.agent.post(`/api/registers/${bench.id}/restore`).expect(409)).body.code).toBe(
      'REGISTER_LIMIT',
    );
    await us.agent.post(`/api/registers/${other.id}/archive`).expect(200);
    expect(
      Register.parse((await us.agent.post(`/api/registers/${bench.id}/restore`).expect(200)).body)
        .archivedAt,
    ).toBeNull();
    const all = RegisterListResponse.parse(
      (await us.agent.get('/api/registers?archived=all').expect(200)).body,
    );
    expect(all.items.map((r) => [r.name, !!r.archivedAt])).toEqual([
      ['Back office', false],
      ['Main register', false],
      ['Repair bench', false],
      ['Repair bench', true],
    ]);

    // A register with an open session can't be archived; the last active register neither.
    expect((await openOn(us.agent, back.id, 0)).status).toBe(201);
    expect((await us.agent.post(`/api/registers/${back.id}/archive`).expect(409)).body.code).toBe(
      'REGISTER_HAS_OPEN_SESSION',
    );
    const withOpen = RegisterListResponse.parse(
      (await fd.agent.get('/api/registers').expect(200)).body,
    ).items.find((r) => r.id === back.id)!;
    expect(withOpen.openSession).toMatchObject({
      number: 1,
      openedByName: 'Olivia',
      isStale: false,
    });
    expect((await uk.agent.post(`/api/registers/${ukMain}/archive`).expect(409)).body.message).toBe(
      'A shop needs one register.',
    );

    const actions = [
      'register.created',
      'register.updated',
      'register.archived',
      'register.restored',
    ];
    for (const a of actions) {
      const events = await auditOf(adminDb, us.shopId, a);
      expect(events.length, a).toBeGreaterThan(0);
      expect(JSON.stringify(events), a).not.toMatch(/Back office|bench/i);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('Register sessions (RG1–RG5)', () => {
  let sessionId: string;

  it('open: Idempotency-Key required, PKR whole rupees, denominations add up, one open session per register', async () => {
    expect(
      (
        await fd.agent
          .post(`/api/registers/${usMain}/sessions`)
          .send({ openingFloatMinor: 10_000 })
          .expect(400)
      ).body.code,
    ).toBe('IDEMPOTENCY_KEY_REQUIRED');
    await fd.agent
      .post(`/api/registers/${usMain}/sessions`)
      .set('Idempotency-Key', 'not-a-uuid')
      .send({ openingFloatMinor: 10_000 })
      .expect(400);
    await tech.agent
      .post(`/api/registers/${usMain}/sessions`)
      .set('Idempotency-Key', key())
      .send({ openingFloatMinor: 10_000 })
      .expect(403);
    await fd.agent
      .post(`/api/registers/${usMain}/sessions`)
      .set('Idempotency-Key', key())
      .send({ openingFloatMinor: 10_000, denominations: { '5000': 1, '2000': 2 } })
      .expect(400);
    await fd.agent
      .post(`/api/registers/${usMain}/sessions`)
      .set('Idempotency-Key', key())
      .send({ openingFloatMinor: 10_000, denominations: { '3000': 1 } })
      .expect(400);
    expect(
      (
        await pk.agent
          .post(`/api/registers/${pkMain}/sessions`)
          .set('Idempotency-Key', key())
          .send({ openingFloatMinor: 15_050 })
          .expect(400)
      ).body.code,
    ).toBe('VALIDATION_FAILED');

    const k = key();
    const body = { openingFloatMinor: 10_000, denominations: { '5000': 1, '2000': 2, '500': 2 } };
    const res = await fd.agent
      .post(`/api/registers/${usMain}/sessions`)
      .set('Idempotency-Key', k)
      .send(body)
      .expect(201);
    const s = RegisterSessionDto.parse(res.body);
    expect(s).toMatchObject({
      view: 'operator',
      number: 1,
      status: 'OPEN',
      openedByName: 'Sara',
      register: { id: usMain, name: 'Main register' },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/expectedCash|openingFloat/);
    sessionId = s.id;

    // replay → same session, no second audit event; same key + other body → 422; other key → 409 with who/when
    const replay = await fd.agent
      .post(`/api/registers/${usMain}/sessions`)
      .set('Idempotency-Key', k)
      .send(body)
      .expect(201);
    expect(replay.body.id).toBe(s.id);
    expect(
      (
        await fd.agent
          .post(`/api/registers/${usMain}/sessions`)
          .set('Idempotency-Key', k)
          .send({ openingFloatMinor: 1 })
          .expect(422)
      ).body.code,
    ).toBe('IDEMPOTENCY_KEY_REUSED');
    const again = await openOn(us.agent, usMain, 10_000);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({
      code: 'REGISTER_SESSION_OPEN',
      details: { sessionId: s.id, openedByName: 'Sara' },
    });
    expect(again.body.message).toMatch(/^Main register was opened by Sara at \d\d:\d\d\.$/);
    const opened = (await auditOf(adminDb, us.shopId, 'register_session.opened')).filter(
      (e) => e.entityId === s.id,
    );
    expect(opened).toHaveLength(1);
    expect(opened[0]!.after).toMatchObject({
      registerId: usMain,
      number: 1,
      openingFloatMinor: 10_000,
      openingVarianceMinor: null,
    });

    const full = RegisterSessionDto.parse(
      (await us.agent.get(`/api/register-sessions/${s.id}`).expect(200)).body,
    );
    expect(full).toMatchObject({
      view: 'full',
      openingFloatMinor: 10_000,
      expectedCashMinor: 10_000,
      openingDenominations: body.denominations,
    });
    await tech.agent.get(`/api/register-sessions/${s.id}`).expect(403);
  });

  it('pay in / pay out: reasons, notes, exceedsExpectedCash for everyone, expected cash only for reports.view', async () => {
    const zelle = SalesSettings.parse(
      (await us.agent.get('/api/shop/sales-settings').expect(200)).body,
    ).otherPaymentMethods[0]!;
    await sell(us.shopId, us.userId, sessionId, 2_500, [
      { method: 'CASH', amountMinor: 2_500, by: fd.userId },
    ]);
    await sell(us.shopId, us.userId, sessionId, 4_000, [{ method: 'CARD', amountMinor: 4_000 }]);
    await sell(us.shopId, us.userId, sessionId, 1_500, [
      {
        method: 'OTHER',
        amountMinor: 1_500,
        otherMethodId: zelle.id,
        label: zelle.label,
        by: fd.userId,
      },
    ]);

    const post = (agent: Agent, body: object, k = key()) =>
      agent
        .post(`/api/register-sessions/${sessionId}/cash-movements`)
        .set('Idempotency-Key', k)
        .send(body);
    await post(fd.agent, { kind: 'PAY_IN', amountMinor: 1_000, reason: 'BANK_DEPOSIT' }).expect(
      400,
    );
    await post(fd.agent, { kind: 'PAY_OUT', amountMinor: 1_000, reason: 'OTHER' }).expect(400);
    expect(
      (
        await fd.agent
          .post(`/api/register-sessions/${sessionId}/cash-movements`)
          .send({ kind: 'PAY_IN', amountMinor: 1, reason: 'FLOAT_TOP_UP' })
          .expect(400)
      ).body.code,
    ).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const pin = CashMovementResponse.parse(
      (
        await post(fd.agent, { kind: 'PAY_IN', amountMinor: 1_000, reason: 'FLOAT_TOP_UP' }).expect(
          201,
        )
      ).body,
    );
    expect(pin).toMatchObject({
      exceedsExpectedCash: false,
      movement: { kind: 'PAY_IN', amountMinor: 1_000, createdByName: 'Sara' },
    });
    expect(pin.expectedCashMinor).toBeUndefined();

    // Expected now 10,000 + 2,500 + 1,000 = 13,500. FD paying out more than that gets the warning, never the amount.
    const k = key();
    const big = {
      kind: 'PAY_OUT',
      amountMinor: 20_000,
      reason: 'OWNER_WITHDRAWAL',
      note: 'Owner took the bag',
    };
    const pout = CashMovementResponse.parse((await post(fd.agent, big, k).expect(201)).body);
    expect(pout.exceedsExpectedCash).toBe(true);
    expect(pout.expectedCashMinor).toBeUndefined();
    expect((await post(fd.agent, big, k).expect(201)).body.movement.id).toBe(pout.movement.id);
    expect((await post(fd.agent, { ...big, amountMinor: 1 }, k).expect(422)).body.code).toBe(
      'IDEMPOTENCY_KEY_REUSED',
    );
    expect(
      (await auditOf(adminDb, us.shopId, 'cash.paid_out')).filter(
        (e) => (e.after as { cashMovementId?: string }).cashMovementId === pout.movement.id,
      ),
    ).toHaveLength(1);
    // Undo the big pay-out so the drawer is sensible: a pay-in for the same amount.
    await post(us.agent, {
      kind: 'PAY_IN',
      amountMinor: 20_000,
      reason: 'OTHER',
      note: 'Bag returned',
    }).expect(201);

    const owner = CashMovementResponse.parse(
      (
        await post(us.agent, {
          kind: 'PAY_OUT',
          amountMinor: 500,
          reason: 'SHOP_EXPENSE',
          note: 'milk',
        }).expect(201)
      ).body,
    );
    expect(owner).toMatchObject({ exceedsExpectedCash: false, expectedCashMinor: 13_500 });
    const inEvent = (await auditOf(adminDb, us.shopId, 'cash.paid_in'))[0]!;
    expect(inEvent.entityId).toBe(sessionId);
    expect(JSON.stringify(inEvent)).not.toMatch(/Bag returned|milk/);

    // drawer-check: the read-only warning before a pay-out or cash refund (G5)
    expect(
      DrawerCheckResponse.parse(
        (
          await fd.agent
            .post(`/api/register-sessions/${sessionId}/drawer-check`)
            .send({ amountMinor: 13_001 })
            .expect(200)
        ).body,
      ),
    ).toEqual({
      exceedsExpectedCash: true,
    });
    expect(
      (
        await us.agent
          .post(`/api/register-sessions/${sessionId}/drawer-check`)
          .send({ amountMinor: 13_000 })
          .expect(200)
      ).body,
    ).toEqual({
      exceedsExpectedCash: false,
      expectedCashMinor: 13_000,
    });
  });

  it('operator view: my activity, never expected cash; full view: live X-report', async () => {
    const op = RegisterSessionDto.parse(
      (await fd.agent.get(`/api/register-sessions/${sessionId}`).expect(200)).body,
    );
    if (op.view !== 'operator') throw new Error('expected operator view');
    expect(op.myActivity.count).toBe(2);
    expect(op.myActivity.byMethod.map((m) => [m.method, m.label, m.netMinor])).toEqual([
      ['CASH', 'Cash', 2_500],
      ['OTHER', 'Zelle QR', 1_500],
    ]);
    expect(JSON.stringify(op)).not.toMatch(/expected|openingFloat/i);
    expect(op.zReport).toBeNull();

    const full = RegisterSessionDto.parse(
      (await us.agent.get(`/api/register-sessions/${sessionId}`).expect(200)).body,
    );
    if (full.view !== 'full') throw new Error('expected full view');
    expect(full.expectedCashMinor).toBe(13_000);
    expect(full.report.sales.invoices).toEqual({ count: 3, totalMinor: 8_000 });
    expect(full.report.tenders.map((t) => [t.method, t.netMinor])).toEqual([
      ['CASH', 2_500],
      ['CARD', 4_000],
      ['OTHER', 1_500],
    ]);
    expect(full.cashMovements).toHaveLength(4);
    expect(full.myActivity.count).toBe(1);
    // Zelle was used: it now reports usedCount 1 and can only be switched off.
    const s = SalesSettings.parse(
      (await us.agent.get('/api/shop/sales-settings').expect(200)).body,
    );
    expect(s.otherPaymentMethods[0]!.usedCount).toBe(1);
    const keep = s.otherPaymentMethods
      .slice(1)
      .map((m) => ({ id: m.id, label: m.label, active: m.active }));
    const inUse = await us.agent
      .patch('/api/shop/sales-settings')
      .send({ version: s.version, otherPaymentMethods: keep })
      .expect(409);
    expect(inUse.body).toMatchObject({
      code: 'PAYMENT_METHOD_IN_USE',
      message: 'Zelle QR was used on payments. Switch it off instead.',
    });
    const off = [{ id: s.otherPaymentMethods[0]!.id, label: 'Zelle QR', active: false }, ...keep];
    expect(
      SalesSettings.parse(
        (
          await us.agent
            .patch('/api/shop/sales-settings')
            .send({ version: s.version, otherPaymentMethods: off })
            .expect(200)
        ).body,
      ).otherPaymentMethods[0],
    ).toMatchObject({
      active: false,
      usedCount: 1,
    });
  });

  it('blind close: check records each attempt, note required above the threshold, Z-report = the rows, closer gets it', async () => {
    // Threshold is 300 (set above). Expected 13,000.
    const check = (counted: number) =>
      fd.agent
        .post(`/api/register-sessions/${sessionId}/close/check`)
        .send({ countedCashMinor: counted, cardTerminalTotalMinor: 4_100 });
    const c1 = CloseCheckResponse.parse((await check(12_000).expect(200)).body);
    expect(c1).toMatchObject({
      expectedCashMinor: 13_000,
      overShortMinor: -1_000,
      noteRequired: true,
      thresholdMinor: 300,
      attempts: 1,
      defaultLeftInDrawerMinor: 10_000,
    });
    expect(c1.card).toEqual({
      recordedMinor: 4_000,
      terminalTotalMinor: 4_100,
      differenceMinor: 100,
    });
    const c2 = CloseCheckResponse.parse((await check(12_900).expect(200)).body);
    expect(c2).toMatchObject({ overShortMinor: -100, noteRequired: false, attempts: 2 });

    const closeBody = {
      countedCashMinor: 12_000,
      cardTerminalTotalMinor: 4_100,
      leftInDrawerMinor: 10_000,
    };
    const close = (body: object, k = key()) =>
      fd.agent
        .post(`/api/register-sessions/${sessionId}/close`)
        .set('Idempotency-Key', k)
        .send(body);
    expect((await close(closeBody).expect(400)).body.code).toBe('CASH_VARIANCE_NOTE_REQUIRED');
    await close({ ...closeBody, leftInDrawerMinor: 12_001, note: 'Short' }).expect(400);
    const k = key();
    const closed = RegisterSessionDto.parse(
      (await close({ ...closeBody, note: 'Gave wrong change' }, k).expect(200)).body,
    );
    if (closed.view !== 'operator') throw new Error('expected operator view');
    expect(closed.status).toBe('CLOSED');
    expect(closed.closedByName).toBe('Sara');
    const z = closed.zReport!;
    expect(z.drawer).toMatchObject({
      openingFloatMinor: 10_000,
      expectedMinor: 13_000,
      countedMinor: 12_000,
      overShortMinor: -1_000,
      leftInDrawerMinor: 10_000,
      removedMinor: 2_000,
    });
    expect(z.card.differenceMinor).toBe(100);
    expect(z.drawer.payOuts.map((p) => p.reason)).toEqual(['OWNER_WITHDRAWAL', 'SHOP_EXPENSE']);

    // The stored Z-report equals the contracts computation over the session's own rows, and the SQL expected cash.
    const row = await adminDb.registerSession.findUniqueOrThrow({ where: { id: sessionId } });
    const recomputed = await db(us.shopId, us.userId).tx(async (tx) =>
      zReportSummary(
        (
          await loadSessionRows(tx, row, {
            countedCashMinor: 12_000,
            cardTerminalTotalMinor: 4_100,
            leftInDrawerMinor: 10_000,
          })
        ).input,
      ),
    );
    expect(row.zReport).toEqual(JSON.parse(JSON.stringify(recomputed)));
    expect(await db(us.shopId, us.userId).tx((tx) => sessionExpectedCash(tx, sessionId))).toBe(
      13_000,
    );
    expect(row).toMatchObject({
      expectedCashMinor: 13_000,
      overShortMinor: -1_000,
      closeNote: 'Gave wrong change',
      cardTerminalTotalMinor: 4_100,
    });
    expect((row.countAttempts as { countedMinor: number }[]).map((a) => a.countedMinor)).toEqual([
      12_000, 12_900, 12_000,
    ]);

    // Replay returns the closed session; a second close or any money write is refused.
    expect((await close({ ...closeBody, note: 'Gave wrong change' }, k).expect(200)).body.id).toBe(
      sessionId,
    );
    const again = await close({ ...closeBody, note: 'Gave wrong change' }).expect(409);
    expect(again.body).toMatchObject({
      code: 'REGISTER_SESSION_CLOSED',
      message: 'Main register was just closed. Open it again to continue.',
      details: { closedByName: 'Sara' },
    });
    await check(1).expect(409);
    await fd.agent
      .post(`/api/register-sessions/${sessionId}/cash-movements`)
      .set('Idempotency-Key', key())
      .send({ kind: 'PAY_IN', amountMinor: 1, reason: 'FLOAT_TOP_UP' })
      .expect(409);
    const ev = (await auditOf(adminDb, us.shopId, 'register_session.closed')).filter(
      (e) => e.entityId === sessionId,
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]!.after).toEqual({
      expectedCashMinor: 13_000,
      countedCashMinor: 12_000,
      overShortMinor: -1_000,
      countAttempts: 3,
    });

    // The full view of the closed session: stored report, threshold flag, attempts with names.
    const full = RegisterSessionDto.parse(
      (await us.agent.get(`/api/register-sessions/${sessionId}`).expect(200)).body,
    );
    if (full.view !== 'full') throw new Error('expected full view');
    expect(full.report).toEqual(z);
    expect(full).toMatchObject({
      varianceNeedsNote: true,
      cashVarianceNoteThresholdMinor: 300,
      countAttempts: [{ byName: 'Sara' }, { byName: 'Sara' }, { byName: 'Sara' }],
    });
  });

  it('the next open defaults from what was left; the variance is stored; numbers go 1..n', async () => {
    const s = RegisterSessionDto.parse((await openOn(us.agent, usMain, 9_000)).body);
    expect(s.number).toBe(2);
    if (s.view !== 'full') throw new Error('expected full view');
    expect(s.openingVarianceMinor).toBe(-1_000);
    const reg = RegisterListResponse.parse(
      (await fd.agent.get('/api/registers').expect(200)).body,
    ).items.find((r) => r.id === usMain)!;
    expect(reg.lastClosedSession).toMatchObject({
      id: sessionId,
      number: 1,
      closedByName: 'Sara',
      leftInDrawerMinor: 10_000,
    });
    expect(reg.openSession).toMatchObject({ id: s.id, number: 2 });
    // Close it cleanly for later tests.
    await us.agent
      .post(`/api/register-sessions/${s.id}/close`)
      .set('Idempotency-Key', key())
      .send({ countedCashMinor: 9_000, leftInDrawerMinor: 9_000 })
      .expect(200);
  });

  it('history: full for reports.view (filters, cursor), "sessions I closed" for front desk, notes are append-only', async () => {
    const all = RegisterSessionListResponse.parse(
      (await us.agent.get('/api/register-sessions').expect(200)).body,
    );
    expect(all.items.length).toBeGreaterThanOrEqual(3);
    const first = all.items.find((i) => i.id === sessionId)!;
    expect(first).toMatchObject({
      expectedCashMinor: 13_000,
      countedCashMinor: 12_000,
      overShortMinor: -1_000,
      beyondThreshold: true,
      closeNote: 'Gave wrong change',
      noteCount: 0,
    });
    const main = RegisterSessionListResponse.parse(
      (await us.agent.get(`/api/register-sessions?registerId=${usMain}`).expect(200)).body,
    );
    expect(main.items.map((i) => i.number)).toEqual([2, 1]);
    expect(main.nextCursor).toBeNull();
    await us.agent.get('/api/register-sessions?cursor=garbage').expect(400);
    // Keyset pages: 30 closed sessions on the UK register, newest first, no repeats.
    const z = (await adminDb.registerSession.findUniqueOrThrow({ where: { id: sessionId } }))
      .zReport!;
    await adminDb.registerSession.createMany({
      data: Array.from({ length: 30 }, (_, i) => ({
        shopId: uk.shopId,
        registerId: ukMain,
        number: 100 + i,
        status: 'CLOSED',
        openedByUserId: uk.userId,
        openedAt: new Date(Date.now() - (40 - i) * 3_600_000),
        openingFloatMinor: 0,
        businessDateOpened: new Date('2026-01-01T00:00:00Z'),
        closedByUserId: uk.userId,
        closedAt: new Date(Date.now() - (39 - i) * 3_600_000),
        expectedCashMinor: 0,
        countedCashMinor: 0,
        overShortMinor: 0,
        leftInDrawerMinor: 0,
        zReport: z,
      })),
    });
    const p1 = RegisterSessionListResponse.parse(
      (await uk.agent.get(`/api/register-sessions?registerId=${ukMain}`).expect(200)).body,
    );
    const p2 = RegisterSessionListResponse.parse(
      (
        await uk.agent
          .get(`/api/register-sessions?registerId=${ukMain}&cursor=${p1.nextCursor}`)
          .expect(200)
      ).body,
    );
    expect(p1.items).toHaveLength(25);
    expect([...p1.items, ...p2.items].map((i) => i.number)).toEqual(
      Array.from({ length: 30 }, (_, i) => 129 - i),
    );
    expect(p2.nextCursor).toBeNull();
    const jan = RegisterSessionListResponse.parse(
      (
        await uk.agent
          .get('/api/register-sessions?from=2026-01-01&to=2026-01-01&limit=50')
          .expect(200)
      ).body,
    );
    expect(jan.items).toHaveLength(30);
    const from = localDateOf(new Date(Date.now() + 3 * 86_400_000), 'UTC');
    expect(
      RegisterSessionListResponse.parse(
        (await us.agent.get(`/api/register-sessions?from=${from}`).expect(200)).body,
      ).items,
    ).toEqual([]);

    expect((await fd.agent.get('/api/register-sessions').expect(403)).body.code).toBe('FORBIDDEN');
    const mine = RegisterSessionListResponse.parse(
      (await fd.agent.get('/api/register-sessions?mine=true').expect(200)).body,
    );
    expect(mine.items.map((i) => i.id)).toEqual([sessionId]);
    expect(mine.items[0]!.expectedCashMinor).toBeUndefined();
    expect(mine.items[0]!.overShortMinor).toBeUndefined();
    await tech.agent.get('/api/register-sessions?mine=true').expect(403);

    await fd.agent
      .post(`/api/register-sessions/${sessionId}/notes`)
      .send({ body: 'Counted again later' })
      .expect(403);
    await us.agent
      .post(`/api/register-sessions/${sessionId}/notes`)
      .send({ body: 'no' })
      .expect(400);
    const noted = RegisterSessionDto.parse(
      (
        await us.agent
          .post(`/api/register-sessions/${sessionId}/notes`)
          .send({ body: 'Found $10 under the drawer' })
          .expect(201)
      ).body,
    );
    if (noted.view !== 'full') throw new Error('expected full view');
    expect(noted.notes.map((n) => [n.body, n.createdByName])).toEqual([
      ['Found $10 under the drawer', 'Olivia'],
    ]);
    const [ev] = await auditOf(adminDb, us.shopId, 'register_session.note_added');
    expect(ev!.after).toEqual({ noteId: noted.notes[0]!.id });
    expect(
      RegisterSessionListResponse.parse(
        (await us.agent.get('/api/register-sessions').expect(200)).body,
      ).items.find((i) => i.id === sessionId)!.noteCount,
    ).toBe(1);
  });

  it('a session open more than 18 hours is flagged (registers list and dashboard), never closed', async () => {
    const reg = Register.parse(
      (await uk.agent.post('/api/registers').send({ name: 'Till 2' }).expect(201)).body,
    );
    const s = RegisterSessionDto.parse((await openOn(uk.agent, reg.id, 0)).body);
    await adminDb.$executeRaw`ALTER TABLE "register_sessions" DISABLE TRIGGER "register_sessions_guard"`;
    try {
      await adminDb.registerSession.update({
        where: { id: s.id },
        data: { openedAt: new Date(Date.now() - 19 * 3_600_000) },
      });
    } finally {
      await adminDb.$executeRaw`ALTER TABLE "register_sessions" ENABLE TRIGGER "register_sessions_guard"`;
    }
    const items = RegisterListResponse.parse(
      (await uk.agent.get('/api/registers').expect(200)).body,
    ).items;
    expect(items.find((r) => r.id === reg.id)!.openSession!.isStale).toBe(true);
    const dash = DashboardSummary.parse((await uk.agent.get('/api/dashboard').expect(200)).body);
    expect(dash.sales!.registers.find((r) => r.id === reg.id)).toMatchObject({
      status: 'OPEN',
      isStale: true,
      openedByName: 'Uma',
    });
    expect(
      RegisterSessionDto.parse(
        (await uk.agent.get(`/api/register-sessions/${s.id}`).expect(200)).body,
      ).isStale,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('dashboard sales block (§10.1)', () => {
  it('pos.sell gets registers and balance due; reports.view also sales today (G14); technicians get nothing', async () => {
    const s = RegisterSessionDto.parse((await openOn(us.agent, usMain, 9_000)).body);
    await sell(us.shopId, us.userId, s.id, 5_000, [{ method: 'CASH', amountMinor: 2_000 }]); // 3,000 owed
    const before = DashboardSummary.parse(
      (await us.agent.get('/api/dashboard').expect(200)).body,
    ).sales!;
    expect(before.balanceDue).toEqual({ count: 1, totalMinor: 3_000 });
    expect(before.registers.find((r) => r.id === usMain)).toMatchObject({
      status: 'OPEN',
      openedByName: 'Olivia',
      isStale: false,
    });
    // invoices today: 2,500 + 4,000 + 1,500 + 5,000 (all non-void, this business date)
    expect(before.salesToday).toEqual({ netMinor: 13_000, count: 4, refundsMinor: 0 });
    expect(before.ready).toEqual({ paid: 0, toPay: 0 });

    const fdDash = DashboardSummary.parse((await fd.agent.get('/api/dashboard').expect(200)).body);
    expect(fdDash.sales).toBeDefined();
    expect(fdDash.sales!.salesToday).toBeUndefined();
    expect(
      DashboardSummary.parse((await tech.agent.get('/api/dashboard').expect(200)).body).sales,
    ).toBeUndefined();
    await us.agent
      .post(`/api/register-sessions/${s.id}/close`)
      .set('Idempotency-Key', key())
      .send({ countedCashMinor: 11_000, leftInDrawerMinor: 9_000 })
      .expect(200);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('tenant isolation (UK → PK, UK → US)', () => {
  it("another shop's registers and sessions are 404 everywhere; lists never show them", async () => {
    const pkSession = RegisterSessionDto.parse((await openOn(pk.agent, pkMain, 100_000)).body);
    const usSessionId = (
      await adminDb.registerSession.findFirstOrThrow({ where: { shopId: us.shopId } })
    ).id;
    for (const [registerId, sid] of [
      [pkMain, pkSession.id],
      [usMain, usSessionId],
    ] as const) {
      const a = uk.agent;
      await a.patch(`/api/registers/${registerId}`).send({ name: 'Mine now' }).expect(404);
      await a.post(`/api/registers/${registerId}/archive`).expect(404);
      await a.post(`/api/registers/${registerId}/restore`).expect(404);
      await openOn(a, registerId, 0).expect(404);
      await a.get(`/api/register-sessions/${sid}`).expect(404);
      await a
        .post(`/api/register-sessions/${sid}/cash-movements`)
        .set('Idempotency-Key', key())
        .send({ kind: 'PAY_IN', amountMinor: 100, reason: 'FLOAT_TOP_UP' })
        .expect(404);
      await a
        .post(`/api/register-sessions/${sid}/drawer-check`)
        .send({ amountMinor: 100 })
        .expect(404);
      await a
        .post(`/api/register-sessions/${sid}/close/check`)
        .send({ countedCashMinor: 0 })
        .expect(404);
      await a
        .post(`/api/register-sessions/${sid}/close`)
        .set('Idempotency-Key', key())
        .send({ countedCashMinor: 0, leftInDrawerMinor: 0 })
        .expect(404);
      await a.post(`/api/register-sessions/${sid}/notes`).send({ body: 'Hello there' }).expect(404);
      expect(
        RegisterSessionListResponse.parse(
          (await a.get(`/api/register-sessions?registerId=${registerId}`).expect(200)).body,
        ).items,
      ).toEqual([]);
    }
    const ukRegs = RegisterListResponse.parse(
      (await uk.agent.get('/api/registers?archived=all').expect(200)).body,
    ).items;
    expect(ukRegs.every((r) => r.id !== pkMain && r.id !== usMain)).toBe(true);
    const ukSessions = RegisterSessionListResponse.parse(
      (await uk.agent.get('/api/register-sessions').expect(200)).body,
    ).items;
    expect(ukSessions.some((s) => s.id === pkSession.id || s.id === usSessionId)).toBe(false);
    expect(
      SalesSettings.parse((await uk.agent.get('/api/shop/sales-settings').expect(200)).body)
        .currency,
    ).toBe('GBP');
    // Nothing was written to the PK session by the probes.
    expect(await adminDb.cashMovement.count({ where: { sessionId: pkSession.id } })).toBe(0);
    expect(
      (await adminDb.registerSession.findUniqueOrThrow({ where: { id: pkSession.id } }))
        .countAttempts,
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('races', () => {
  it('two opens of one register at once: one session, the other gets REGISTER_SESSION_OPEN', async () => {
    const reg = Register.parse(
      (await pk.agent.post('/api/registers').send({ name: 'Race till' }).expect(201)).body,
    );
    const [r1, r2] = await Promise.all([openOn(pk.agent, reg.id, 0), openOn(pk.agent, reg.id, 0)]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    expect([r1, r2].find((r) => r.status === 409)!.body.code).toBe('REGISTER_SESSION_OPEN');
    expect(
      await adminDb.registerSession.count({ where: { registerId: reg.id, status: 'OPEN' } }),
    ).toBe(1);
  });

  it('the same Idempotency-Key twice at once: one session, both answers equal, one audit event', async () => {
    const reg = Register.parse(
      (await pk.agent.post('/api/registers').send({ name: 'Key till' }).expect(201)).body,
    );
    const k = key();
    const [r1, r2] = await Promise.all([
      openOn(pk.agent, reg.id, 0, k),
      openOn(pk.agent, reg.id, 0, k),
    ]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(r1.body.id).toBe(r2.body.id);
    expect(
      (await auditOf(adminDb, pk.shopId, 'register_session.opened')).filter(
        (e) => e.entityId === r1.body.id,
      ),
    ).toHaveLength(1);
  });

  it('close vs pay-out: the pay-out is either in the Z-report or refused with REGISTER_SESSION_CLOSED', async () => {
    for (let i = 0; i < 4; i++) {
      const s = RegisterSessionDto.parse((await openOn(us.agent, usMain, 9_000)).body);
      const [pay, close] = await Promise.all([
        us.agent
          .post(`/api/register-sessions/${s.id}/cash-movements`)
          .set('Idempotency-Key', key())
          .send({ kind: 'PAY_OUT', amountMinor: 700, reason: 'BANK_DEPOSIT' }),
        us.agent
          .post(`/api/register-sessions/${s.id}/close`)
          .set('Idempotency-Key', key())
          .send({ countedCashMinor: 9_000, leftInDrawerMinor: 9_000, note: 'Race test' }),
      ]);
      expect(close.status).toBe(200);
      const row = await adminDb.registerSession.findUniqueOrThrow({ where: { id: s.id } });
      const z = row.zReport as unknown as ZReportSummary;
      if (pay.status === 201) {
        expect(z.drawer.payOuts).toEqual([{ amountMinor: 700, reason: 'BANK_DEPOSIT' }]);
        expect(row.expectedCashMinor).toBe(8_300);
      } else {
        expect(pay.status).toBe(409);
        expect(pay.body.code).toBe('REGISTER_SESSION_CLOSED');
        expect(z.drawer.payOuts).toEqual([]);
        expect(row.expectedCashMinor).toBe(9_000);
      }
      expect(await adminDb.cashMovement.count({ where: { sessionId: s.id } })).toBe(
        pay.status === 201 ? 1 : 0,
      );
    }
  });

  it('a money write in flight (session FOR SHARE) makes the close wait, and the close counts it', async () => {
    const s = RegisterSessionDto.parse((await openOn(us.agent, usMain, 9_000)).body);
    const bd = await businessDate(us.shopId);
    const close = await whileLocked(
      adminDb,
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "register_sessions" WHERE "id" = ${s.id} FOR SHARE`;
        await tx.cashMovement.create({
          data: {
            shopId: us.shopId,
            sessionId: s.id,
            kind: 'PAY_IN',
            amountMinor: 1_200,
            reason: 'CHANGE_FROM_BANK',
            createdByUserId: us.userId,
            businessDate: bd,
          },
        });
      },
      () =>
        us.agent
          .post(`/api/register-sessions/${s.id}/close`)
          .set('Idempotency-Key', key())
          .send({ countedCashMinor: 10_200, leftInDrawerMinor: 9_000 }),
    );
    expect(close.status).toBe(200);
    const row = await adminDb.registerSession.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.expectedCashMinor).toBe(10_200);
    expect((row.zReport as unknown as ZReportSummary).drawer.payIns).toEqual([
      { amountMinor: 1_200, reason: 'CHANGE_FROM_BANK' },
    ]);
  });
});
