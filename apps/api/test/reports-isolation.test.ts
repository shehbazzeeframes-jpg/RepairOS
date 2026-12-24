/**
 * Sprint 6 reports tenant isolation (§8.3.3, CLAUDE.md rule 2): a UK shop's reports never include a Pakistani shop's
 * rows, and filtering by the other shop's ids (register, staff, technician, category, supplier) returns an empty
 * report, never an error or a leak. Exports and the audit row stay in the caller's shop.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditOf, ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { type Books, closedSession, creditNote, invoice, openBooks } from './s6';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let uk: OwnerWithShop;
let pk: OwnerWithShop;
let ukBooks: Books;
let pkBooks: Books;
let pkCategoryId: string;
let pkSupplierId: string;

const D = '2026-11-05';
const RANGE = `from=${D}&to=${D}&preset=custom`;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  uk = await ownerWithShop(app, { country: 'GB', shopName: 'UK Reports', timezone: 'Europe/London' });
  pk = await ownerWithShop(app, { country: 'PK', shopName: 'PK Reports', timezone: 'Asia/Karachi' });
  ukBooks = await openBooks(adminDb, uk.shopId, uk.userId);
  pkBooks = await openBooks(adminDb, pk.shopId, pk.userId);
  await invoice(adminDb, ukBooks, { date: D, by: uk.userId, lines: [{ net: 1_000, tax: 200 }], pay: [{ method: 'CARD', amount: 1_200 }] });
  const pkInv = await invoice(adminDb, pkBooks, {
    date: D,
    by: pk.userId,
    billToName: 'Karachi Customer',
    unpaidReason: 'PAY_NEXT_VISIT',
    lines: [{ net: 50_000, tax: 9_000, cost: 20_000 }],
  });
  await creditNote(adminDb, pkBooks, { date: D, by: pk.userId, invoiceId: pkInv.id, lines: [{ invoiceLineId: pkInv.lineIds[0]!, quantity: 1, net: 1_000, tax: 180 }] });
  await closedSession(adminDb, pkBooks, { by: pk.userId, openedAt: new Date(`${D}T05:00:00Z`), closedAt: new Date(`${D}T10:00:00Z`), expected: 1_000, counted: 900 });
  await checkInNew(pk.agent);
  const cat = await pk.agent.post('/api/product-categories').send({ name: 'PK only' });
  pkCategoryId = cat.status === 201 ? (cat.body.id as string) : (await adminDb.productCategory.create({ data: { shopId: pk.shopId, name: 'PK only' } })).id;
  pkSupplierId = (await adminDb.supplier.create({ data: { shopId: pk.shopId, name: 'PK supplier', createdByUserId: pk.userId } })).id;
  const p = await pk.agent.post('/api/products').send({ name: 'PK part', sku: 'PK-1', price: { amountMinor: 100_000, currency: 'PKR' }, openingStock: 1, reorderPoint: 5 });
  expect(p.status).toBe(201);
}, 60_000);
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const body = async (o: OwnerWithShop, path: string) => {
  const res = await o.agent.get(path);
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${res.text}`);
  return res.body;
};

describe('reports: UK shop never sees PK rows', () => {
  it('own figures only, in the own currency and timezone', async () => {
    const sales = await body(uk, `/api/reports/sales?${RANGE}`);
    expect(sales.meta).toMatchObject({ currency: 'GBP', timezone: 'Europe/London', country: 'GB' });
    expect(sales.totals).toMatchObject({ invoices: 1, netSalesMinor: 1_000, refundCount: 0 });
    expect((await body(uk, `/api/reports/tax?${RANGE}`)).totals.taxMinor).toBe(200);
    expect((await body(uk, `/api/reports/payments?${RANGE}`)).totals.netMinor).toBe(1_200);
    expect((await body(uk, `/api/reports/refunds?${RANGE}`)).totals.count).toBe(0);
    expect((await body(uk, '/api/reports/owed')).rows).toEqual([]);
    expect((await body(uk, `/api/reports/registers?${RANGE}`)).totals.sessions).toBe(0);
    expect((await body(uk, `/api/reports/tickets?${RANGE}`)).openNow).toEqual([]);
    expect((await body(uk, '/api/reports/inventory-value')).rows).toEqual([]);
    expect((await body(uk, '/api/reports/low-stock')).groups).toEqual([]);
    expect((await body(uk, `/api/reports/items?${RANGE}`)).rows).toHaveLength(1);
    const staff = await body(uk, `/api/reports/staff?${RANGE}`);
    expect(staff.rows.map((r: { person: { userId: string } }) => r.person.userId)).toEqual([uk.userId]);
    // PK sees its own.
    expect((await body(pk, `/api/reports/sales?${RANGE}`)).totals).toMatchObject({ invoices: 1, netSalesMinor: 50_000, refundCount: 1 });
    expect((await body(pk, '/api/reports/owed')).rows).toHaveLength(1);
  });

  it("the other shop's filter ids return an empty report", async () => {
    expect((await body(uk, `/api/reports/sales?${RANGE}&registerId=${pkBooks.registerId}`)).totals.invoices).toBe(0);
    expect((await body(uk, `/api/reports/sales?${RANGE}&staffUserId=${pk.userId}`)).totals.invoices).toBe(0);
    expect((await body(uk, `/api/reports/payments?${RANGE}&registerId=${pkBooks.registerId}`)).totals.netMinor).toBe(0);
    expect((await body(uk, `/api/reports/staff?${RANGE}&staffUserId=${pk.userId}`)).rows).toEqual([]);
    expect((await body(uk, `/api/reports/refunds?${RANGE}&staffUserId=${pk.userId}`)).rows).toEqual([]);
    expect((await body(uk, `/api/reports/items?${RANGE}&categoryId=${pkCategoryId}`)).rows).toEqual([]);
    expect((await body(uk, `/api/reports/tickets?${RANGE}&technicianUserId=${pk.userId}`)).totals.checkedIn).toBe(0);
    expect((await body(uk, `/api/reports/technicians?${RANGE}&technicianUserId=${pk.userId}`)).rows).toEqual([]);
    expect((await body(uk, `/api/reports/registers?${RANGE}&registerId=${pkBooks.registerId}`)).rows).toEqual([]);
    expect((await body(uk, `/api/reports/inventory-value?categoryId=${pkCategoryId}`)).rows).toEqual([]);
    expect((await body(uk, `/api/reports/low-stock?supplierId=${pkSupplierId}`)).groups).toEqual([]);
  });

  it('exports and their audit rows stay in the caller shop', async () => {
    const res = await uk.agent.get(`/api/reports/owed/export.csv`).buffer(true).expect(200);
    expect(res.text).not.toContain('Karachi Customer');
    expect((await auditOf(adminDb, uk.shopId, 'report.exported')).length).toBe(1);
    expect((await auditOf(adminDb, pk.shopId, 'report.exported')).length).toBe(0);
  });
});
