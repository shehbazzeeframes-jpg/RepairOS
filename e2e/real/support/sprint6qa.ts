import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { sql } from './stack';
import { call, ok, type Json } from './sprint2';
import { custom, item, k, pl, sellOk, shop5, ticketWith, type Shop5 } from './sprint5qa';

/**
 * Sprint 6 QA helpers (reports, billing, dashboard, polish) on the real stack. Same rules as Sprints 1–5: everything
 * through the web origin, money writes with an Idempotency-Key, plain SQL as the owner role for reconciliation.
 */

export type Ctx = APIRequestContext;

export function shot6(name: string): string {
  return new URL(`../../../docs/qa/sprint6/${name}.png`, import.meta.url).pathname;
}

export const REPORT_KEYS = ['sales', 'payments', 'tax', 'items', 'staff', 'refunds', 'owed', 'tickets', 'technicians', 'inventory-value', 'low-stock', 'registers'] as const;
/** Reports without a date range (snapshots). */
export const SNAPSHOT_KEYS = new Set(['owed', 'inventory-value', 'low-stock']);

/** Shop-local date (YYYY-MM-DD) in `tz`, `offsetDays` from now. */
export function localDate(tz: string, offsetDays = 0, now = new Date()): string {
  const d = new Date(now.getTime() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function shopTz(shopId: string): string {
  return sql(`select timezone from shops where id='${shopId}'`);
}

/** Query string for a report: dated keys get from/to (default: today..today in the shop's zone). */
export function rq(key: string, q: Json = {}): string {
  const params = new URLSearchParams();
  for (const [k2, v] of Object.entries(q)) if (v !== undefined && v !== null) params.set(k2, String(v));
  const s = params.toString();
  return `/api/reports/${key}${s ? `?${s}` : ''}`;
}

export async function report(ctx: Ctx, key: string, q: Json = {}) {
  return call(ctx, 'GET', rq(key, q));
}

export async function reportOk(ctx: Ctx, key: string, q: Json = {}): Promise<Json> {
  const r = await report(ctx, key, q);
  expect(r.status, `report ${key}: ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
}

export async function csv(ctx: Ctx, key: string, q: Json = {}, path?: string) {
  const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([a, b]) => [a, String(b)]));
  const url = path ?? `/api/reports/${key}/export.csv${params.toString() ? `?${params}` : ''}`;
  const res = await ctx.get(url);
  const bytes = await res.body();
  return { status: res.status(), headers: res.headers(), bytes, text: bytes.toString('utf8') };
}

/** Parses an RFC 4180 CSV (handles quotes, doubled quotes, CRLF). Strips the BOM. */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\r' && s[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Plain-SQL sums for a shop and a business-date range (the reconciliation side of every money report). */
export function sqlMoney(shopId: string, from: string, to: string) {
  const one = (q: string) => Number(sql(q) || 0);
  const inv = `from invoices where "shopId"='${shopId}' and status <> 'VOID' and "businessDate" between '${from}' and '${to}'`;
  const cn = `from refunds where "shopId"='${shopId}' and kind = 'INVOICE' and "businessDate" between '${from}' and '${to}'`;
  return {
    invoices: one(`select count(*) ${inv}`),
    gross: one(`select coalesce(sum("grossSubtotalMinor"),0) ${inv}`),
    discounts: one(`select coalesce(sum("lineDiscountMinor" + "orderDiscountMinor"),0) ${inv}`),
    net: one(`select coalesce(sum("subtotalMinor"),0) ${inv}`),
    tax: one(`select coalesce(sum("taxTotalMinor"),0) ${inv}`),
    total: one(`select coalesce(sum("totalMinor"),0) ${inv}`),
    refundCount: one(`select count(*) ${cn}`),
    refundNet: one(`select coalesce(sum("netMinor"),0) ${cn}`),
    refundTax: one(`select coalesce(sum("taxMinor"),0) ${cn}`),
    refundTotal: one(`select coalesce(sum("totalMinor"),0) ${cn}`),
  };
}

/** Σ payments by kind for a shop (payments of voided invoices excluded, §2 counting rules). */
export function sqlPayments(shopId: string, from: string, to: string) {
  const rows = sql(`select p.kind || ':' || p.method || ':' || coalesce(sum(p."amountMinor"),0) || ':' || coalesce(sum(p."roundingMinor"),0)
    from payments p left join invoices i on i.id = p."invoiceId" and i."shopId" = p."shopId"
    where p."shopId"='${shopId}' and p."businessDate" between '${from}' and '${to}' and (i.id is null or i.status <> 'VOID')
    group by p.kind, p.method order by 1`);
  const out: Record<string, { amount: number; rounding: number }> = {};
  for (const line of rows.split('\n').filter(Boolean)) {
    const [kind, method, amount, rounding] = line.split(':');
    out[`${kind}:${method}`] = { amount: Number(amount), rounding: Number(rounding) };
  }
  return out;
}

export interface SalesFixture {
  s: Shop5;
  tz: string;
  today: string;
  cur: 'USD' | 'GBP' | 'PKR';
  /** Prices scaled per market (PKR ×100 so whole rupees). */
  unit: number;
  costed: Json;
  uncosted: Json;
  invoices: Json[];
  voided: Json;
  refunds: Json[];
  owedInvoice: Json;
}

/**
 * One shop per market with a known mix (every row of the §2 counting rules): cash, card and split sales by three
 * people, a line discount, a zero-total ("No charge") sale, a void, a refund with restock and one without, a deposit
 * taken on a ticket and applied at checkout, and a pay-later invoice with a balance due.
 */
export async function salesFixture(country: 'US' | 'GB' | 'PK', label = 'Recon'): Promise<SalesFixture> {
  const s = await shop5(country, label, 10000);
  const cur = s.currency;
  const unit = cur === 'PKR' ? 100 : 1; // PKR minor units are ×100 but amounts are whole rupees
  const tz = shopTz(s.shop.id);
  const today = localDate(tz);
  const o = s.owner.ctx;
  // US: a combined goods rate (labour stays untaxed: its own 0 % row in the tax summary).
  if (country === 'US') await ok(o, 'POST', '/api/shop/tax-rates', { name: 'NY combined', rateMilliPct: 8875, appliesTo: 'goods', isDefaultGoods: true });
  const costed = await item(o, cur, `Glass ${label}`, 1999 * unit + (cur === 'PKR' ? 0 : 0), 30, { cost: { amountMinor: 700 * unit, currency: cur } });
  const uncosted = await item(o, cur, `Cable ${label}`, 1250 * unit, 30);
  const invoices: Json[] = [];
  const pay = (amt: number) => [{ method: 'CASH', amountMinor: amt, tenderedMinor: amt }];

  // A: owner, 2 × costed, cash.
  invoices.push((await sellOk(o, s.sessionId, { lines: [pl(costed.id, 2)] })).invoice);
  // B: front desk, costed + a custom service, card.
  {
    const body = { lines: [pl(costed.id), custom('Diagnostics', 1500 * unit, 'SERVICES')] };
    const p = await ok(o, 'POST', '/api/sales/preview', { ticketIds: [], ...body });
    invoices.push((await sellOk(s.fd.ctx, s.sessionId, body, [{ method: 'CARD', amountMinor: p.totals.amountToPayMinor, cardLast4: '4242' }])).invoice);
  }
  // C: manager, costed with a 10 % line discount, cash.
  invoices.push((await sellOk(s.manager.ctx, s.sessionId, { lines: [pl(costed.id, 1, { discount: { percentBp: 1000, reason: { code: 'PRICE_MATCH' } } })] })).invoice);
  // D: zero-total custom line (No charge).
  invoices.push((await sellOk(o, s.sessionId, { lines: [custom('Free check', 0, 'SERVICES')] }, [])).invoice);
  // E: owner sells uncosted, then voids it (out of every sales total).
  const voided = (await sellOk(o, s.sessionId, { lines: [pl(uncosted.id)] })).invoice;
  const v = await call(o, 'POST', `/api/invoices/${voided.id}/void`, { reason: 'WRONG_ITEMS' }, k());
  expect(v.status, JSON.stringify(v.body)).toBeLessThan(300);
  // F: 3 × costed, refund 1 with restock and 1 without (both cash).
  const f = (await sellOk(o, s.sessionId, { lines: [pl(costed.id, 3)] })).invoice;
  invoices.push(f);
  const refunds: Json[] = [];
  for (const restock of [true, false]) {
    const r = await ok(o, 'GET', `/api/invoices/${f.id}/refundable`);
    const lines = [{ invoiceLineId: r.lines[0].invoiceLineId, quantity: 1, restock }];
    const dry = await call(o, 'POST', `/api/invoices/${f.id}/refunds`, { sessionId: s.sessionId, version: r.version, lines, reason: 'FAULTY', tenders: [] }, k());
    const amt = dry.body.details?.paidOutMinor as number;
    expect(amt, JSON.stringify(dry.body)).toBeGreaterThan(0);
    refunds.push(await ok(o, 'POST', `/api/invoices/${f.id}/refunds`, { sessionId: s.sessionId, version: r.version, lines, reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: amt }] }, k()));
  }
  // G: ticket with a repair line, a cash deposit, then checkout of the ticket (deposit applied).
  const t = await ticketWith(s, [{ description: 'Screen repair', priceMinor: 8000 * unit, taxClass: 'SERVICES' }]);
  await ok(s.fd.ctx, 'POST', `/api/tickets/${t.id}/deposits`, { sessionId: s.sessionId, tender: { method: 'CASH', amountMinor: 2000 * unit, tenderedMinor: 2000 * unit } }, k());
  invoices.push((await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] })).invoice);
  // H: manager, pay later (BUSINESS_ACCOUNT) for a named customer: pays 5.00, rest owed.
  const cust = await ok(o, 'POST', '/api/customers', { kind: 'PERSON', firstName: 'Owes', lastName: `Money${label}`, email: `owes.${Date.now()}@qa.test`, phones: [] });
  const owedInvoice = (await sellOk(s.manager.ctx, s.sessionId, { lines: [pl(uncosted.id, 2)], customerId: cust.id }, pay(500 * unit), { leaveBalance: { reason: 'BUSINESS_ACCOUNT' } })).invoice;
  invoices.push(owedInvoice);
  return { s, tz, today, cur, unit, costed, uncosted, invoices, voided, refunds, owedInvoice };
}

export function idem() {
  return { 'Idempotency-Key': randomUUID() };
}

/** The frame banner region text (billing banners live in a polite live region). */
export async function bannerText(page: Page): Promise<string> {
  return (await page.locator('main').first().innerText()).slice(0, 2000);
}
