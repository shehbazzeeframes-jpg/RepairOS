/**
 * Sprint 6 reports performance (§8.1, §8.2): one shop seeded with a year of volume (20,000 invoices with 2 lines each,
 * payments, 1,000 credit notes, voids, 6,000 tickets with status history, 2,000 stocked products), then every JSON
 * report timed over HTTP. p95 targets: 31-day range (and snapshots) < 300 ms, 366-day range < 1,000 ms. The 31-day
 * plans are EXPLAIN-checked: no sequential scan of the big tables (the period comes from an index).
 * Timings are printed (PERF lines) for the hand-off report.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { addCalendarDays, percentileCont, type ReportKey } from '@repairos/contracts';
import { Prisma, PrismaClient, reportTx } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { loadReportShop, type ReportDb } from '../src/reports/report-db';
import { REPORT_RUNNERS } from '../src/reports/report-runners';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { type Books, openBooks } from './s6';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let o: OwnerWithShop;
let books: Books;

const END = '2026-11-30';
const START = addCalendarDays(END, -365);
const MONTH_FROM = addCalendarDays(END, -30);
const INVOICES = 20_000;
const TICKETS = 6_000;
const PRODUCTS = 2_000;
const RUNS = 10;
const BIG_TABLES = ['invoices', 'invoice_lines', 'payments', 'refunds', 'refund_lines', 'tickets', 'ticket_events', 'stock_movements'];

/** A comparison on a period column (date or timestamp) in a scan filter. */
const PERIOD_COLUMN = /"(businessDate|createdAt|firstReadyAt|closedAt|issuedAt)" (>=|<|>|<=|BETWEEN)/;

const KEYS: ReportKey[] = ['sales', 'payments', 'tax', 'items', 'staff', 'refunds', 'owed', 'tickets', 'technicians', 'inventory-value', 'low-stock', 'registers'];
const SNAPSHOT = new Set<ReportKey>(['owed', 'inventory-value', 'low-stock']);

async function seed(): Promise<void> {
  const shop = o.shopId;
  const t = await checkInNew(o.agent);
  const ticket = await adminDb.ticket.findUniqueOrThrow({ where: { id: t.id } });
  const statuses = await adminDb.ticketStatus.findMany({ where: { shopId: shop } });
  const by = (pred: (s: (typeof statuses)[number]) => boolean) => statuses.find(pred)!;
  const open = by((s) => s.category === 'OPEN');
  const ready = by((s) => s.category === 'READY');
  const collected = by((s) => s.systemRole === 'COLLECTED');
  const cancelled = by((s) => s.systemRole === 'CANCELLED');
  const location = await adminDb.location.findFirstOrThrow({ where: { shopId: shop, isPrimary: true } });
  const days = Prisma.raw('366');
  const nInv = Prisma.raw(String(INVOICES));
  const nProd = Prisma.raw(String(PRODUCTS));
  const lastProd = Prisma.raw(String(PRODUCTS - 1));
  const nMov = Prisma.raw(String(PRODUCTS * 5 - 1));
  const nTk = Prisma.raw(String(TICKETS));
  await adminDb.$transaction(
    async (tx) => {
      // Invoices: g-th invoice on day g % 366; every 50th voided; every 10th unpaid; 2 lines (part + service).
      await tx.$executeRaw`
        INSERT INTO invoices (id, "shopId", number, "numberDisplay", "billToName", currency, "pricesIncludeTax", "grossSubtotalMinor", "lineDiscountMinor",
                              "subtotalMinor", "taxTotalMinor", "totalMinor", "sessionId", "registerId", "businessDate", "issuedAt", "createdByUserId",
                              "unpaidReason", "voidedAt", "voidedByUserId", "voidReason")
        SELECT 'pinv-' || g, ${shop}, 1000 + g, 'P-' || g, 'Customer ' || (g % 500), 'USD', false, 11000 + (g % 7) * 100, 500,
               10500 + (g % 7) * 100, 800, 11300 + (g % 7) * 100, ${books.sessionId}, ${books.registerId},
               ${START}::date + (g % ${days}), (${START}::date + (g % ${days}))::timestamp + interval '10 hours' + (g % 480) * interval '1 minute', ${o.userId},
               CASE WHEN g % 10 = 0 THEN 'PAY_NEXT_VISIT' END,
               CASE WHEN g % 50 = 1 THEN (${START}::date + (g % ${days}))::timestamp + interval '20 hours' END,
               CASE WHEN g % 50 = 1 THEN ${o.userId} END, CASE WHEN g % 50 = 1 THEN 'WRONG_ITEMS' END
          FROM generate_series(1, ${nInv}) g`;
      // Products with stock at the primary location; a third below their reorder point.
      await tx.$executeRaw`
        INSERT INTO products (id, "shopId", name, sku, "priceMinor", "costMinor", "trackStock", "reorderPoint", "reorderQty", "searchText", "updatedAt")
        SELECT 'pprod-' || g, ${shop}, 'Part ' || g, 'PERF-' || g, 6000, CASE WHEN g % 13 <> 0 THEN 2500 END, true, 5, CASE WHEN g % 2 = 0 THEN 10 END, 'part ' || g, now()
          FROM generate_series(0, ${lastProd}) g`;
      await tx.$executeRaw`
        INSERT INTO stock_levels (id, "shopId", "productId", "locationId", "onHand", "updatedAt")
        SELECT 'plvl-' || g, ${shop}, 'pprod-' || g, ${location.id}, CASE WHEN g % 3 = 0 THEN 2 ELSE 20 END, now()
          FROM generate_series(0, ${lastProd}) g`;
      await tx.$executeRaw`
        INSERT INTO stock_movements (id, "shopId", "locationId", "productId", kind, quantity, "onHandAfter", "avgCostAfterMinor", "createdAt")
        SELECT 'pmv-' || g, ${shop}, ${location.id}, 'pprod-' || (g % ${nProd}), CASE WHEN g < ${nProd} THEN 'IMPORT' ELSE 'MANUAL_RECEIVE' END, 1,
               CASE WHEN (g % ${nProd}) % 3 = 0 THEN 2 ELSE 20 END, 2500,
               ${START}::timestamp + (g % ${days}) * interval '1 day' + interval '9 hours'
          FROM generate_series(0, ${nMov}) g`;
      await tx.$executeRaw`
        INSERT INTO invoice_lines (id, "shopId", "invoiceId", position, kind, "productId", description, quantity, "unitPriceMinor", "lineDiscountMinor", "discountMinor",
                                   "lineDiscountReason", "taxClass", "taxRateName", "rateMilliPct", "grossMinor", "netMinor", "taxMinor", "totalMinor", "unitCostMinor",
                                   "ticketId", "technicianUserId", "createdAt")
        SELECT 'pl-' || g || '-' || k, ${shop}, 'pinv-' || g, k, CASE WHEN k = 0 THEN 'PART' ELSE 'SERVICE' END,
               CASE WHEN k = 0 THEN 'pprod-' || (g % ${nProd}) END,
               CASE WHEN k = 0 THEN 'Part ' || (g % ${nProd}) ELSE 'Labour' END, 1,
               CASE WHEN k = 0 THEN 6000 + (g % 7) * 100 ELSE 5000 END, CASE WHEN k = 0 THEN 500 ELSE 0 END, CASE WHEN k = 0 THEN 500 ELSE 0 END,
               CASE WHEN k = 0 THEN 'GOODWILL' END, CASE WHEN k = 0 THEN 'GOODS' ELSE 'SERVICES' END::"TaxClass", CASE WHEN k = 0 THEN 'Sales tax' END,
               CASE WHEN k = 0 THEN 8000 ELSE 0 END, CASE WHEN k = 0 THEN 6000 + (g % 7) * 100 ELSE 5000 END,
               CASE WHEN k = 0 THEN 5500 + (g % 7) * 100 ELSE 5000 END, CASE WHEN k = 0 THEN 800 ELSE 0 END,
               CASE WHEN k = 0 THEN 6300 + (g % 7) * 100 ELSE 5000 END, CASE WHEN k = 0 AND g % 13 <> 0 THEN 2500 END,
               CASE WHEN g % 4 = 0 THEN ${ticket.id} END, CASE WHEN g % 4 = 0 THEN ${o.userId} END,
               (${START}::date + (g % ${days}))::timestamp + interval '10 hours'
          FROM generate_series(1, ${nInv}) g, generate_series(0, 1) k`;
      // One payment per paid invoice, card / cash alternating.
      await tx.$executeRaw`
        INSERT INTO payments (id, "shopId", kind, "invoiceId", method, "methodLabel", "amountMinor", "tenderedMinor", "changeMinor", "sessionId", "registerId", "businessDate", "createdByUserId", "createdAt")
        SELECT 'ppay-' || g, ${shop}, 'SALE', 'pinv-' || g, CASE WHEN g % 2 = 0 THEN 'CARD' ELSE 'CASH' END, CASE WHEN g % 2 = 0 THEN 'Card' ELSE 'Cash' END,
               11300 + (g % 7) * 100, CASE WHEN g % 2 = 1 THEN 11300 + (g % 7) * 100 END, CASE WHEN g % 2 = 1 THEN 0 END,
               ${books.sessionId}, ${books.registerId}, ${START}::date + (g % ${days}), ${o.userId}, (${START}::date + (g % ${days}))::timestamp + interval '10 hours'
          FROM generate_series(1, ${nInv}) g WHERE g % 10 <> 0`;
      // Credit notes on every 20th invoice (paid ones), 3 days later (part line, restocked), card back.
      await tx.$executeRaw`
        INSERT INTO refunds (id, "shopId", kind, number, "numberDisplay", "invoiceId", reason, "netMinor", "taxMinor", "totalMinor", "paidOutMinor", "sessionId", "registerId", "businessDate", "createdByUserId", "createdAt")
        SELECT 'pcn-' || g, ${shop}, 'INVOICE', 1000 + g, 'PCN-' || g, 'pinv-' || g, 'FAULTY', 5500 + (g % 7) * 100, 800, 6300 + (g % 7) * 100, 6300 + (g % 7) * 100,
               ${books.sessionId}, ${books.registerId}, LEAST(${END}::date, ${START}::date + (g % ${days}) + 3), ${o.userId}, (${START}::date + (g % ${days}) + 3)::timestamp + interval '12 hours'
          FROM generate_series(1, ${nInv}) g WHERE g % 20 = 5`;
      await tx.$executeRaw`
        INSERT INTO refund_lines (id, "shopId", "refundId", "invoiceLineId", quantity, "netMinor", "taxMinor", "totalMinor", "taxRateName", "rateMilliPct", "restockedQuantity")
        SELECT 'pcnl-' || g, ${shop}, 'pcn-' || g, 'pl-' || g || '-0', 1, 5500 + (g % 7) * 100, 800, 6300 + (g % 7) * 100, 'Sales tax', 8000, 1
          FROM generate_series(1, ${nInv}) g WHERE g % 20 = 5`;
      await tx.$executeRaw`
        INSERT INTO payments (id, "shopId", kind, "invoiceId", "refundId", method, "methodLabel", "amountMinor", "sessionId", "registerId", "businessDate", "createdByUserId", "createdAt")
        SELECT 'pref-' || g, ${shop}, 'REFUND', 'pinv-' || g, 'pcn-' || g, 'CARD', 'Card', -(6300 + (g % 7) * 100), ${books.sessionId}, ${books.registerId},
               LEAST(${END}::date, ${START}::date + (g % ${days}) + 3), ${o.userId}, (${START}::date + (g % ${days}) + 3)::timestamp + interval '12 hours'
          FROM generate_series(1, ${nInv}) g WHERE g % 20 = 5`;
      await tx.$executeRaw`UPDATE invoices SET status = status WHERE "shopId" = ${shop}`;
      // Tickets: created through the year; 5/6 reach Ready after (g % 72) + 1 hours; half of those collected 1 day later;
      // every 30th cancelled. Two status changes each.
      await tx.$executeRaw`
        INSERT INTO tickets (id, "shopId", number, "statusId", "statusCategory", "statusChangedAt", "customerId", "deviceId", currency, "dueAt", "createdAt", "updatedAt",
                             "firstReadyAt", "firstReadyAssigneeUserId", "assigneeUserId", "closedAt", "cancelReason")
        SELECT 'ptk-' || g, ${shop}, 100000 + g,
               CASE WHEN g % 30 = 0 THEN ${cancelled.id} WHEN g % 6 = 0 THEN ${open.id} WHEN g % 2 = 0 THEN ${collected.id} ELSE ${ready.id} END,
               CASE WHEN g % 30 = 0 THEN 'CLOSED' WHEN g % 6 = 0 THEN 'OPEN' WHEN g % 2 = 0 THEN 'CLOSED' ELSE 'READY' END,
               ${START}::timestamp + (g % ${days}) * interval '1 day' + interval '30 hours',
               ${ticket.customerId}, ${ticket.deviceId}, 'USD', ${START}::timestamp + (g % ${days}) * interval '1 day' + interval '3 days',
               ${START}::timestamp + (g % ${days}) * interval '1 day' + interval '9 hours', now(),
               CASE WHEN g % 6 <> 0 AND g % 30 <> 0 THEN ${START}::timestamp + (g % ${days}) * interval '1 day' + interval '9 hours' + ((g % 72) + 1) * interval '1 hour' END,
               CASE WHEN g % 6 <> 0 AND g % 30 <> 0 THEN ${o.userId} END, ${o.userId},
               CASE WHEN g % 30 = 0 OR (g % 6 <> 0 AND g % 2 = 0) THEN ${START}::timestamp + (g % ${days}) * interval '1 day' + interval '4 days' END,
               CASE WHEN g % 30 = 0 THEN 'CUSTOMER_DECLINED'::"CancelReason" END
          FROM generate_series(1, ${nTk}) g`;
      await tx.$executeRaw`
        INSERT INTO ticket_events (id, "shopId", "ticketId", type, data, "createdAt")
        SELECT 'pev-' || g || '-' || k, ${shop}, 'ptk-' || g, 'status_changed',
               jsonb_build_object('fromStatusId', ${open.id}::text, 'toStatusId', ${ready.id}::text, 'notifyPending', false),
               ${START}::timestamp + (g % ${days}) * interval '1 day' + interval '9 hours' + k * interval '20 hours'
          FROM generate_series(1, ${nTk}) g, generate_series(1, 2) k`;
    },
    { timeout: 300_000 },
  );
  for (const table of BIG_TABLES.concat(['products', 'stock_levels'])) await adminDb.$executeRawUnsafe(`ANALYZE "${table}"`);
}

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  o = await ownerWithShop(app, { shopName: 'Perf Shop', timezone: 'America/New_York' });
  books = await openBooks(adminDb, o.shopId, o.userId, START);
  await seed();
}, 600_000);
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const p95 = (xs: number[]) => percentileCont(xs, 0.95)!;

async function time(path: string): Promise<number[]> {
  await o.agent.get(path).expect(200); // warm-up
  const out: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    await o.agent.get(path).expect(200);
    out.push(performance.now() - t0);
  }
  return out;
}

describe('reports performance (20,000 invoices)', () => {
  it('the dataset is there', async () => {
    const res = (await o.agent.get(`/api/reports/sales?from=${START}&to=${END}&preset=custom&groupBy=month`).expect(200)).body;
    expect(res.totals.invoices).toBe(INVOICES - INVOICES / 50);
    expect(res.totals.refundCount).toBe(INVOICES / 20);
  });

  it('31-day range and snapshots: p95 < 300 ms', async () => {
    for (const key of KEYS) {
      const path = SNAPSHOT.has(key) ? `/api/reports/${key}` : `/api/reports/${key}?from=${MONTH_FROM}&to=${END}&preset=custom`;
      const ms = await time(path);
      console.log(`PERF 31d ${key} p95=${p95(ms).toFixed(1)}ms median=${percentileCont(ms, 0.5)!.toFixed(1)}ms`);
      expect(p95(ms), key).toBeLessThan(300);
    }
  }, 300_000);

  it('366-day range: p95 < 1,000 ms', async () => {
    for (const key of KEYS.filter((k) => !SNAPSHOT.has(k))) {
      const groupBy = ['sales', 'tickets'].includes(key) ? '&groupBy=month' : '';
      const ms = await time(`/api/reports/${key}?from=${START}&to=${END}&preset=custom${groupBy}`);
      console.log(`PERF 366d ${key} p95=${p95(ms).toFixed(1)}ms median=${percentileCont(ms, 0.5)!.toFixed(1)}ms`);
      expect(p95(ms), key).toBeLessThan(1_000);
    }
  }, 300_000);

  it('31-day plans use an index for the period (no sequential scan of the big tables)', async () => {
    const prisma = app.get(PrismaService);
    const seqScans: string[] = [];
    const joinScans: string[] = [];
    const walk = (node: Record<string, unknown>, key: string) => {
      // The PERIOD must come from an index: a sequential scan that filters a big table by its period column fails.
      // (A hash join may still read a child table such as invoice_lines whole; the planner picks that at this size.)
      const filter = String(node['Filter'] ?? '');
      if (node['Node Type'] === 'Seq Scan' && BIG_TABLES.includes(node['Relation Name'] as string)) {
        const line = `${key}: ${node['Relation Name']} rows=${node['Plan Rows']} filter=${filter.slice(0, 160)}`;
        if (PERIOD_COLUMN.test(filter)) seqScans.push(line);
        else joinScans.push(line);
      }
      for (const child of (node['Plans'] as Record<string, unknown>[] | undefined) ?? []) walk(child, key);
    };
    await reportTx(prisma.forShop({ shopId: o.shopId, userId: o.userId }), async (tx) => {
      const shop = await loadReportShop({ rows: (sql: Prisma.Sql) => tx.$queryRaw(sql), statements: 0 } as ReportDb, o.shopId);
      for (const key of KEYS) {
        const db: ReportDb = {
          statements: 0,
          async rows<T>(sql: Prisma.Sql): Promise<T[]> {
            const plan = await tx.$queryRaw<{ 'QUERY PLAN': { Plan: Record<string, unknown> }[] }[]>(Prisma.sql`EXPLAIN (FORMAT JSON) ${sql}`);
            walk(plan[0]!['QUERY PLAN'][0]!.Plan, key);
            return tx.$queryRaw<T[]>(sql);
          },
        };
        const query = { from: MONTH_FROM, to: END, preset: 'custom', groupBy: 'day', by: 'item', sort: 'net', includeArchived: true, notSoldDays: 90 };
        await REPORT_RUNNERS[key].json(db, shop, query, { viewCost: true, now: new Date(`${END}T18:00:00Z`) });
      }
    }, { statementTimeoutMs: 30_000, transactionTimeoutMs: 120_000 });
    console.log(`PERF explain join-side seq scans (allowed):\n  ${joinScans.join('\n  ')}`);
    expect(seqScans).toEqual([]);
  }, 120_000);

  it('the 366-day invoice-line export streams every line and ends with the Total row', async () => {
    const t0 = performance.now();
    const res = await o.agent.get(`/api/reports/sales/invoice-lines.csv?from=${START}&to=${END}&preset=custom`).buffer(true).expect(200);
    const ms = performance.now() - t0;
    const lines = (res.text as string).split('\r\n');
    const expected = (INVOICES - INVOICES / 50) * 2 + INVOICES / 20;
    console.log(`PERF export invoice-lines 366d rows=${lines.length - 3} ${ms.toFixed(0)}ms`);
    expect(lines.length).toBe(expected + 3);
    expect(lines.at(-2)!.startsWith('Total,')).toBe(true);
  }, 120_000);
});
