/**
 * Sprint 6 reports API (story §1, §7, §8; screens contract asks 9–11, G4, G5, G14): permissions, cost keys absent
 * without `inventory.view_cost`, range / key errors, CSV format (BOM, CRLF, RFC 4180 quoting, formula escaping,
 * Total row, file name), the 30/hour export limit (429 + Retry-After), the 100,000-row cap (422 EXPORT_TOO_LARGE), the
 * truncation marker, timeouts (503 REPORT_TIMEOUT), the `report.exported` audit row, read-only shops, and the
 * repairs / stock reports on API-created data.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  CSV_BOM,
  CSV_TRUNCATION_MARKER,
  EXPORT_MAX_ROWS,
  EXPORT_RATE_LIMIT,
  REPORT_CSV_COLUMNS,
  REPORT_RESPONSE_SCHEMAS,
  type ReportKey,
  reportToday,
  visibleCsvColumns,
} from '@repairos/contracts';
import { PrismaClient, ReportTimeoutError, reportTx } from '@repairos/db';
import type { Response } from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RateLimitStore } from '../src/common/rate-limit-store';
import { PrismaService } from '../src/prisma/prisma.service';
import { loadReportShop, reportDb } from '../src/reports/report-db';
import { REPORT_RUNNERS, type Runner } from '../src/reports/report-runners';
import { EXPORT_RATE_LIMIT_NAME } from '../src/reports/reports.service';
import { addMember, auditOf, ownerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { shopTeam, type ShopTeam } from './s3a';
import { setStatus } from './s5';
import { type Books, creditNote, depositRefund, invoice, openBooks, voidInvoice } from './s6';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let books: Books;

const D1 = '2026-11-02';
const D2 = '2026-11-03';
const RANGE = `from=${D1}&to=${D2}&preset=custom`;
const KEYS: ReportKey[] = ['sales', 'payments', 'tax', 'items', 'staff', 'refunds', 'owed', 'tickets', 'technicians', 'inventory-value', 'low-stock', 'registers'];
const DATED = new Set<ReportKey>(['sales', 'payments', 'tax', 'items', 'staff', 'refunds', 'tickets', 'technicians', 'registers']);
const q = (key: ReportKey) => (DATED.has(key) ? `?${RANGE}` : '');

/** Swaps a runner method for one test (restored in afterEach). */
const saved: { key: ReportKey; runner: Runner }[] = [];
function stub(key: ReportKey, patch: Partial<Runner>) {
  saved.push({ key, runner: { ...REPORT_RUNNERS[key] } });
  Object.assign(REPORT_RUNNERS[key], patch);
}
afterEach(() => {
  for (const s of saved.splice(0)) Object.assign(REPORT_RUNNERS[s.key], s.runner);
});

const csvLines = (res: Response) => (res.text as string).split('\r\n');

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  team = await shopTeam(app, adminDb, 'US', 'Reports API');
  books = await openBooks(adminDb, team.owner.shopId, team.owner.userId);
  const a = await invoice(adminDb, books, {
    date: D1,
    by: team.owner.userId,
    billToName: 'Smith, "Jo"',
    lines: [{ kind: 'PART', net: 10_000, tax: 800, cost: 4_000, description: 'Screen' }],
    pay: [{ method: 'CARD', amount: 10_800 }],
  });
  await creditNote(adminDb, books, {
    date: D2,
    by: team.manager.userId,
    invoiceId: a.id,
    billToName: '=HYPERLINK("http://evil")',
    note: '  =cmd|calc',
    lines: [{ invoiceLineId: a.lineIds[0]!, quantity: 1, net: 1_000, tax: 80 }],
    paidOut: [{ method: 'CARD', amount: 1_080 }],
  });
  const b = await invoice(adminDb, books, { date: D2, by: team.frontDesk.userId, lines: [{ net: 500, tax: 40 }], pay: [{ method: 'CASH', amount: 540 }] });
  await voidInvoice(adminDb, b.id, { by: team.manager.userId, at: new Date(`${D2}T18:00:00Z`) });
  const t = await checkInNew(team.owner.agent);
  await depositRefund(adminDb, books, { date: D2, by: team.frontDesk.userId, ticketId: t.id, amount: 300 }).catch(() => undefined);
}, 60_000);
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

describe('permissions and errors', () => {
  it('owner and manager read every report; the body matches its contract', async () => {
    for (const key of KEYS) {
      for (const who of [team.owner, team.manager]) {
        const res = await who.agent.get(`/api/reports/${key}${q(key)}`);
        expect(res.status, `${key} ${res.text}`).toBe(200);
        const parsed = REPORT_RESPONSE_SCHEMAS[key].safeParse(res.body);
        expect(parsed.success, `${key}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues.slice(0, 3))}`).toBe(true);
        expect(res.body.meta.key).toBe(key);
      }
    }
  });

  it('front desk and technician: 403 on reports and exports', async () => {
    for (const who of [team.frontDesk, team.tech]) {
      await who.agent.get(`/api/reports/sales?${RANGE}`).expect(403);
      await who.agent.get(`/api/reports/sales/export.csv?${RANGE}`).expect(403);
      await who.agent.get(`/api/reports/sales/invoice-lines.csv?${RANGE}`).expect(403);
    }
  });

  it('unknown key 404, bad range 400, invalid query 400', async () => {
    expect((await team.owner.agent.get(`/api/reports/profit?${RANGE}`).expect(404)).body.code).toBe('REPORT_NOT_FOUND');
    expect((await team.owner.agent.get(`/api/reports/profit/export.csv?${RANGE}`).expect(404)).body.code).toBe('REPORT_NOT_FOUND');
    expect((await team.owner.agent.get('/api/reports/sales?from=2025-01-01&to=2026-06-01').expect(400)).body.code).toBe('REPORT_RANGE_TOO_LONG');
    expect((await team.owner.agent.get('/api/reports/sales?from=2026-06-02&to=2026-06-01').expect(400)).body.code).toBe('INVALID_DATE_RANGE');
    expect((await team.owner.agent.get('/api/reports/sales?from=2026-06-02&to=2026-06-01').expect(400)).body.code).toBe('INVALID_DATE_RANGE');
    expect((await team.owner.agent.get('/api/reports/sales?from=nope&to=2026-06-01').expect(400)).body.code).toBe('VALIDATION_FAILED');
    expect((await team.owner.agent.get('/api/reports/sales').expect(400)).body.code).toBe('VALIDATION_FAILED');
    // 366 days is allowed.
    await team.owner.agent.get('/api/reports/sales?from=2025-11-03&to=2026-11-03&groupBy=month').expect(200);
  });

  it('without inventory.view_cost the cost keys are absent (not null) and the CSV drops the columns', async () => {
    const prisma = app.get(PrismaService);
    const now = new Date();
    await reportTx(prisma.forShop({ shopId: team.owner.shopId, userId: team.owner.userId }), async (tx) => {
      const db = reportDb(tx);
      const shop = await loadReportShop(db, team.owner.shopId);
      const query = { from: D1, to: D2, preset: 'custom', groupBy: 'day', by: 'item', sort: 'net', includeArchived: true, notSoldDays: 90 };
      for (const key of ['sales', 'items', 'technicians', 'inventory-value', 'low-stock'] as const) {
        const { body } = await REPORT_RUNNERS[key].json(db, shop, query, { viewCost: false, now });
        const text = JSON.stringify(body);
        for (const k of ['cogsMinor', 'grossProfitMinor', 'marginBp', 'costUnknown', 'partsCostMinor', 'warrantyCostMinor', 'avgCostMinor', 'valueAtCostMinor', 'lastCostMinor', 'orderValueMinor']) {
          expect(text.includes(`"${k}"`), `${key}.${k}`).toBe(false);
        }
      }
    });
    const cols = visibleCsvColumns(REPORT_CSV_COLUMNS.sales, false).map((c) => c.header);
    expect(cols.some((h) => /cost|profit|margin/i.test(h))).toBe(false);
    const owner = await team.owner.agent.get(`/api/reports/sales?${RANGE}`).expect(200);
    expect(owner.body.totals.cogsMinor).toBe(4_000);
    expect(owner.body.meta.includesCost).toBe(true);
  });

  it('a timeout answers 503 REPORT_TIMEOUT', async () => {
    stub('payments', {
      json: async () => {
        throw new ReportTimeoutError(10_000);
      },
    });
    expect((await team.owner.agent.get(`/api/reports/payments?${RANGE}`).expect(503)).body.code).toBe('REPORT_TIMEOUT');
  });

  it('foreign or unknown filter ids return an empty report, not an error', async () => {
    const res = await team.owner.agent.get(`/api/reports/sales?${RANGE}&staffUserId=00000000-0000-4000-8000-000000000000`).expect(200);
    expect(res.body.totals.invoices).toBe(0);
  });
});

describe('CSV exports', () => {
  it('sales: BOM, CRLF, headers with Currency, one row per day, Total row last, file name, no-store', async () => {
    const res = await team.owner.agent.get(`/api/reports/sales/export.csv?${RANGE}`).buffer(true).expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv; charset=utf-8/);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="repairos-sales-${D1}_${D2}.csv"`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text.startsWith(CSV_BOM)).toBe(true);
    const lines = csvLines(res);
    expect(lines.at(-1)).toBe('');
    expect(lines[0]).toContain('Currency');
    expect(lines).toHaveLength(1 + 2 + 1 + 1);
    expect(lines.at(-2)!.startsWith('Total,')).toBe(true);
    expect(lines.at(-2)).toContain('USD');
  });

  it('refunds: RFC 4180 quoting and formula escaping, Total row, audit row with row count', async () => {
    const before = (await auditOf(adminDb, team.owner.shopId, 'report.exported')).length;
    const res = await team.manager.agent.get(`/api/reports/refunds/export.csv?${RANGE}`).buffer(true).expect(200);
    const text = res.text as string;
    expect(text).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(text).toContain(`'  =cmd|calc`);
    expect(text).not.toMatch(/(^|,)=HYPERLINK/m);
    const lines = csvLines(res);
    expect(lines.at(-2)!.startsWith('Total,')).toBe(true);
    const events = await auditOf(adminDb, team.owner.shopId, 'report.exported');
    expect(events.length).toBe(before + 1);
    const e = events.at(-1)!;
    expect(e.actorUserId).toBe(team.manager.userId);
    expect(e.after).toMatchObject({ report: 'refunds', from: D1, to: D2 });
    expect((e.after as { rowCount: number }).rowCount).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(e.after)).not.toContain('HYPERLINK');
  });

  it('every report exports and ends with the Total row', async () => {
    const fresh = await addMember(app, adminDb, team.owner.shopId, 'MANAGER', 'Export All');
    for (const key of KEYS) {
      const res = await fresh.agent.get(`/api/reports/${key}/export.csv${q(key)}`).buffer(true);
      expect(res.status, `${key} ${res.text}`).toBe(200);
      const lines = csvLines(res);
      expect(lines.at(-2)!.startsWith('Total,'), `${key}: ${lines.at(-2)}`).toBe(true);
      expect(res.headers['content-disposition']).toMatch(new RegExp(`repairos-${key}-\\d{4}-\\d{2}-\\d{2}_\\d{4}-\\d{2}-\\d{2}\\.csv`));
    }
    const lines = await fresh.agent.get(`/api/reports/sales/invoice-lines.csv?${RANGE}`).buffer(true).expect(200);
    const l = csvLines(lines);
    expect(l.length).toBe(1 + 2 + 1 + 1); // header, invoice line + credit-note line, Total, ''
    expect(lines.headers['content-disposition']).toContain('repairos-sales-invoice-lines-');
  });

  it('30 exports per user per hour, then 429 with Retry-After', async () => {
    const m = await addMember(app, adminDb, team.owner.shopId, 'MANAGER', 'Rate Limited');
    const store = app.get(RateLimitStore);
    for (let i = 0; i < EXPORT_RATE_LIMIT.max; i++) await store.hit(EXPORT_RATE_LIMIT_NAME, m.userId, EXPORT_RATE_LIMIT.max, EXPORT_RATE_LIMIT.windowSeconds);
    const res = await m.agent.get(`/api/reports/sales/export.csv?${RANGE}`).expect(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // The JSON report is not limited.
    await m.agent.get(`/api/reports/sales?${RANGE}`).expect(200);
  });

  it('more than 100,000 rows: 422 EXPORT_TOO_LARGE before any byte is sent', async () => {
    const orig = REPORT_RUNNERS.items.csv;
    stub('items', {
      csv: async (...args) => ({ ...(await orig(...args)), rowCount: EXPORT_MAX_ROWS + 1 }),
    });
    const res = await team.owner.agent.get(`/api/reports/items/export.csv?${RANGE}`).expect(422);
    expect(res.body).toMatchObject({ code: 'EXPORT_TOO_LARGE', details: { limit: EXPORT_MAX_ROWS } });
  });

  it('review fix 9: an export refused as too large does not use up the hourly export limit', async () => {
    const m = await addMember(app, adminDb, team.owner.shopId, 'MANAGER', 'Too Large Limit');
    const store = app.get(RateLimitStore);
    // One export left this hour.
    for (let i = 0; i < EXPORT_RATE_LIMIT.max - 1; i++) await store.hit(EXPORT_RATE_LIMIT_NAME, m.userId, EXPORT_RATE_LIMIT.max, EXPORT_RATE_LIMIT.windowSeconds);
    const orig = REPORT_RUNNERS.items.csv;
    stub('items', {
      csv: async (...args) => ({ ...(await orig(...args)), rowCount: EXPORT_MAX_ROWS + 1 }),
    });
    await m.agent.get(`/api/reports/items/export.csv?${RANGE}`).expect(422);
    await m.agent.get(`/api/reports/items/export.csv?${RANGE}`).expect(422);
    // The last real export still goes through.
    await m.agent.get(`/api/reports/sales/export.csv?${RANGE}`).buffer(true).expect(200);
    await m.agent.get(`/api/reports/sales/export.csv?${RANGE}`).expect(429);
  });

  it('a failure after the headers ends the file with the truncation marker (G4)', async () => {
    const orig = REPORT_RUNNERS.sales.csv;
    stub('sales', {
      csv: async (...args) => {
        const plan = await orig(...args);
        return {
          ...plan,
          rows: async (emit) => {
            await emit([{ bucket: D1 }]);
            throw new Error('boom');
          },
        };
      },
    });
    const res = await team.owner.agent.get(`/api/reports/sales/export.csv?${RANGE}`).buffer(true).expect(200);
    const lines = csvLines(res);
    expect(lines.at(-2)).toBe(CSV_TRUNCATION_MARKER);
    expect(lines.some((l) => l.startsWith('Total,'))).toBe(false);
  });
});

describe('read-only shop (F20)', () => {
  it('can still read and export reports', async () => {
    const o = await ownerWithShop(app, { shopName: 'Reports read-only' });
    await adminDb.shopBilling.update({ where: { shopId: o.shopId }, data: { trialEndsAt: new Date(Date.now() - 60_000) } });
    await o.agent.patch('/api/shop').send({ name: 'Nope' }).expect(402);
    await o.agent.get(`/api/reports/sales?${RANGE}`).expect(200);
    await o.agent.get(`/api/reports/sales/export.csv?${RANGE}`).expect(200);
    expect((await auditOf(adminDb, o.shopId, 'report.exported')).length).toBe(1);
  });
});

describe('repairs and stock reports on API data', () => {
  it('tickets and technicians: checked in, completed, turnaround, open now', async () => {
    const o = await ownerWithShop(app, { shopName: 'Reports repairs', timezone: 'America/New_York' });
    const t1 = await checkInNew(o.agent);
    const t2 = await checkInNew(o.agent);
    await checkInNew(o.agent);
    expect((await setStatus(o.agent, t1.id, 'Ready for pickup')).status).toBe(200);
    expect((await setStatus(o.agent, t2.id, 'Ready for pickup')).status).toBe(200);
    // t1 took 26 h, t2 10 h (move check-in back; firstReadyAt is set once by the trigger).
    const ready = await adminDb.ticket.findMany({ where: { id: { in: [t1.id, t2.id] } } });
    for (const t of ready) {
      const hours = t.id === t1.id ? 26 : 10;
      await adminDb.$executeRaw`UPDATE tickets SET "createdAt" = ${new Date(t.firstReadyAt!.getTime() - hours * 3_600_000)} WHERE id = ${t.id}`;
    }
    const today = reportToday(new Date(), 'America/New_York');
    const from = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const body = (await o.agent.get(`/api/reports/tickets?from=${from}&to=${today}&preset=custom`).expect(200)).body;
    expect(body.totals.completed).toBe(2);
    expect(body.turnaround).toMatchObject({ count: 2 });
    expect(body.turnaround.medianHours).toBeCloseTo(18, 1);
    expect(body.openNow.reduce((s: number, r: { count: number }) => s + r.count, 0)).toBe(3);
    expect(body.byDeviceType).toEqual([expect.objectContaining({ deviceType: 'PHONE', completed: 2 })]);
    expect(body.byBrand).toEqual([expect.objectContaining({ brand: 'Apple', completed: 2 })]);
    expect(body.timeInStatus.length).toBeGreaterThan(0);
    const tech = (await o.agent.get(`/api/reports/technicians?from=${from}&to=${today}&preset=custom`).expect(200)).body;
    expect(tech.totals).toMatchObject({ completed: 2, openNow: 3 });
    expect(tech.rows.some((r: { unassigned: boolean }) => r.unassigned)).toBe(true);
  });

  it('inventory value and low stock from products with stock', async () => {
    const o = await ownerWithShop(app, { shopName: 'Reports stock' });
    const mk = async (body: Record<string, unknown>) => {
      const res = await o.agent.post('/api/products').send({ price: { amountMinor: 2_000, currency: 'USD' }, ...body });
      if (res.status !== 201) throw new Error(`${res.status} ${res.text}`);
      return res.body as { id: string };
    };
    const a = await mk({ name: 'Battery A', sku: 'BAT-A', cost: { amountMinor: 700, currency: 'USD' }, openingStock: 4, reorderPoint: 5, reorderQty: 10 });
    await mk({ name: 'Cable B', sku: 'CAB-B', openingStock: 3 });
    const inv = (await o.agent.get('/api/reports/inventory-value').expect(200)).body;
    expect(inv.totals).toMatchObject({ products: 2, units: 7, valueAtCostMinor: 2_800, valueAtPriceMinor: 14_000 });
    expect(inv.costUnknown).toEqual({ products: 1 });
    expect(inv.rows.find((r: { productId: string }) => r.productId === a.id)).toMatchObject({ onHand: 4, avgCostMinor: 700, valueAtCostMinor: 2_800 });
    const asOf = (await o.agent.get(`/api/reports/inventory-value?asOf=${reportToday(new Date(), 'America/New_York')}`).expect(200)).body;
    expect(asOf.totals.units).toBe(7);
    expect(asOf.priceIsToday).toBe(true);
    const low = (await o.agent.get('/api/reports/low-stock').expect(200)).body;
    expect(low.totals).toMatchObject({ products: 1, suggestedUnits: 10, orderValueMinor: 7_000 });
    expect(low.groups[0]).toMatchObject({ supplierId: null, rows: [expect.objectContaining({ productId: a.id, onHand: 4, reorderPoint: 5, suggestedOrder: 10 })] });
  });
});
