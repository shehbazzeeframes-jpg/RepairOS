import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';
import { sql } from './stack';
import { call, checkIn, ok, setStatus, type Json } from './sprint2';
import { product, shop4, type Cur, type Shop4 } from './sprint4';
import { mainRegister } from './sprint5';

/**
 * Sprint 5 QA helpers (POS & money, real stack). Everything goes through the web origin like Sprints 1–4. Money writes
 * always carry an Idempotency-Key; tests that are about idempotency pass their own.
 */

export type Ctx = APIRequestContext;
export const k = () => ({ 'Idempotency-Key': randomUUID() });

export function shot5(name: string): string {
  return new URL(`../../../docs/qa/sprint5/${name}.png`, import.meta.url).pathname;
}

export interface Shop5 extends Shop4 {
  sessionId: string;
  registerId: string;
}

/** A fresh shop with O/M/FD/T and an open register session (float `floatMinor`). */
export async function shop5(country: 'US' | 'GB' | 'PK', label = 'S5', floatMinor = 0): Promise<Shop5> {
  const s = await shop4(country, label);
  const reg = await mainRegister(s.owner.ctx);
  const session = await ok(s.owner.ctx, 'POST', `/api/registers/${reg.id}/sessions`, { openingFloatMinor: floatMinor }, k());
  return { ...s, sessionId: session.id as string, registerId: reg.id as string };
}

/** Re-opens the register when a test closed it. */
export async function reopen(s: Shop5, floatMinor = 0): Promise<string> {
  const reg = await mainRegister(s.owner.ctx);
  if (reg.openSession) {
    s.sessionId = reg.openSession.id;
    return s.sessionId;
  }
  const session = await ok(s.owner.ctx, 'POST', `/api/registers/${s.registerId}/sessions`, { openingFloatMinor: floatMinor }, k());
  s.sessionId = session.id as string;
  return s.sessionId;
}

export interface Cart {
  ticketIds?: string[];
  lines?: Json[];
  orderDiscount?: Json;
  customerId?: string | null;
}

export async function preview(ctx: Ctx, cart: Cart): Promise<Json> {
  return ok(ctx, 'POST', '/api/sales/preview', { ticketIds: [], lines: [], ...cart });
}

/** Builds the checkout body from a fresh preview (expected total, items versions) and the given tenders. */
export async function checkoutBody(ctx: Ctx, sessionId: string, cart: Cart, tenders: Json[] | 'exact-cash', extra: Json = {}): Promise<Json> {
  const p = await preview(ctx, cart);
  const due = p.totals.amountToPayMinor as number;
  const t = tenders === 'exact-cash' ? (due > 0 ? [{ method: 'CASH', amountMinor: due, tenderedMinor: due }] : []) : tenders;
  return {
    sessionId,
    ticketIds: [],
    lines: [],
    ...cart,
    expectedTotalMinor: p.expectedTotalMinor,
    ticketItemsVersions: p.ticketItemsVersions,
    tenders: t,
    email: { send: false, to: null },
    ...extra,
  };
}

/** Preview + checkout; returns the raw response (never throws on non-2xx). */
export async function sell(ctx: Ctx, sessionId: string, cart: Cart, tenders: Json[] | 'exact-cash' = 'exact-cash', extra: Json = {}, headers = k()) {
  const body = await checkoutBody(ctx, sessionId, cart, tenders, extra);
  return call(ctx, 'POST', '/api/sales/checkout', body, headers);
}

/** Preview + checkout expecting 201; returns the CheckoutResponse. */
export async function sellOk(ctx: Ctx, sessionId: string, cart: Cart, tenders: Json[] | 'exact-cash' = 'exact-cash', extra: Json = {}): Promise<Json> {
  const r = await sell(ctx, sessionId, cart, tenders, extra);
  expect(r.status, `checkout: ${JSON.stringify(r.body)}`).toBe(201);
  return r.body;
}

export const pl = (productId: string, quantity = 1, extra: Json = {}) => ({ kind: 'PRODUCT', productId, quantity, ...extra });
export const custom = (description: string, unitPriceMinor: number, taxClass = 'GOODS', extra: Json = {}) => ({ kind: 'CUSTOM', description, unitPriceMinor, quantity: 1, taxClass, ...extra });

export async function item(ctx: Ctx, cur: Cur, name: string, priceMinor: number, stock = 10, extra: Json = {}): Promise<Json> {
  return product(ctx, cur, { name, kind: 'ACCESSORY', price: { amountMinor: priceMinor, currency: cur }, openingStock: stock, ...extra });
}

/** A checked-in ticket with the given custom lines, moved to Ready for pickup (or left open with `ready: false`). */
export async function ticketWith(s: Shop4, lines: { description: string; priceMinor: number; taxClass?: string; quantity?: number }[], opts: { ready?: boolean; customerId?: string } = {}): Promise<Json> {
  const ctx = s.owner.ctx;
  const t = await checkIn(ctx, opts.customerId ? { customerId: opts.customerId } : {});
  for (const l of lines) {
    const items = await ok(ctx, 'GET', `/api/tickets/${t.id}/items`);
    await ok(ctx, 'POST', `/api/tickets/${t.id}/items`, {
      itemsVersion: items.itemsVersion,
      item: { kind: 'CUSTOM', description: l.description, unitPrice: { amountMinor: l.priceMinor, currency: s.currency }, taxClass: l.taxClass ?? 'SERVICES' },
      quantity: l.quantity ?? 1,
    });
  }
  if (opts.ready !== false) {
    const r = await setStatus(ctx, t.id, s.statuses['Ready for pickup'].id);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  }
  return ok(ctx, 'GET', `/api/tickets/${t.id}`);
}

export async function invoice(ctx: Ctx, id: string): Promise<Json> {
  return ok(ctx, 'GET', `/api/invoices/${id}`);
}

export async function session(ctx: Ctx, id: string): Promise<Json> {
  return ok(ctx, 'GET', `/api/register-sessions/${id}`);
}

/** Invoice numbers of a shop, ascending (SQL, owner role). */
export function invoiceNumbers(shopId: string): number[] {
  const out = sql(`select coalesce(string_agg(number::text, ',' order by number), '') from invoices where "shopId"='${shopId}'`);
  return out ? out.split(',').map(Number) : [];
}

export function creditNoteNumbers(shopId: string): number[] {
  const out = sql(`select coalesce(string_agg(number::text, ',' order by number), '') from refunds where "shopId"='${shopId}' and number is not null`);
  return out ? out.split(',').map(Number) : [];
}

/** Every key path in a JSON body whose name matches `re` (to prove a field is absent for a role). */
export function keysMatching(body: unknown, re: RegExp, path = '$'): string[] {
  if (Array.isArray(body)) return body.flatMap((v, i) => keysMatching(v, re, `${path}[${i}]`));
  if (body && typeof body === 'object') {
    return Object.entries(body as Json).flatMap(([key, v]) => [...(re.test(key) ? [`${path}.${key}`] : []), ...keysMatching(v, re, `${path}.${key}`)]);
  }
  return [];
}

/** Σ cash effect of the session's payments (amount + rounding) and cash movements, straight from the tables. */
export function drawerFromRecords(sessionId: string): number {
  const v = sql(`select coalesce((select sum("amountMinor" + "roundingMinor") from payments where "sessionId"='${sessionId}' and method='CASH'),0)
    + coalesce((select sum(case when kind='PAY_IN' then "amountMinor" else -"amountMinor" end) from cash_movements where "sessionId"='${sessionId}'),0)
    + (select "openingFloatMinor" from register_sessions where id='${sessionId}')`);
  return Number(v);
}
