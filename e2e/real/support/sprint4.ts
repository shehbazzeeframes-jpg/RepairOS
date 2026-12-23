import { randomUUID } from 'node:crypto';
import { expect, request as pwRequest, type APIRequestContext, type Page } from '@playwright/test';
import { BASE, sql } from './stack';
import { call, freshShop, member, ok, type Json, type Shop2 } from './sprint2';
import { envVar } from './sprint3';

/** Sprint 4 real-stack helpers (inventory, purchasing). Everything goes through the web origin like Sprints 1–3. */

export function shot4(name: string): string {
  return new URL(`../../../docs/qa/sprint4/${name}.png`, import.meta.url).pathname;
}

export type Ctx = APIRequestContext;
export type Cur = 'USD' | 'GBP' | 'PKR';

export const money = (amountMinor: number, currency: Cur) => ({ amountMinor, currency });
export const idem = () => ({ 'Idempotency-Key': randomUUID() });

/** A fresh shop with one member per role (O/M/FD/T). */
export interface Shop4 extends Shop2 {
  currency: Cur;
  manager: Awaited<ReturnType<typeof member>>;
  fd: Awaited<ReturnType<typeof member>>;
  tech: Awaited<ReturnType<typeof member>>;
}

export async function shop4(country: 'US' | 'GB' | 'PK' = 'US', label = 'S4'): Promise<Shop4> {
  const s = await freshShop(country, label);
  const manager = await member(s, 'MANAGER');
  const fd = await member(s, 'FRONT_DESK');
  const tech = await member(s, 'TECHNICIAN');
  return { ...s, currency: country === 'US' ? 'USD' : country === 'GB' ? 'GBP' : 'PKR', manager, fd, tech };
}

let seq = 0;
export function uniq(prefix = 'QA'): string {
  seq += 1;
  return `${prefix} ${Date.now().toString(36).slice(-5)}${seq}`;
}

export async function product(ctx: Ctx, cur: Cur, body: Json): Promise<Json> {
  const r = await call(ctx, 'POST', '/api/products', { kind: 'PART', taxClass: 'GOODS', trackStock: true, price: money(1000, cur), ...body }, idem());
  expect(r.status, `create product: ${JSON.stringify(r.body)}`).toBe(201);
  return r.body;
}

export async function getProduct(ctx: Ctx, id: string): Promise<Json> {
  return ok(ctx, 'GET', `/api/products/${id}`);
}

export async function onHand(ctx: Ctx, id: string): Promise<number | null> {
  return (await getProduct(ctx, id)).stock.onHand as number | null;
}

/** SL2.1 on the real database: Σ movements of the product = stock level on-hand. Returns the on-hand. */
export function ledger(productId: string): { sum: number; level: number | null; count: number } {
  const row = sql(
    `select coalesce((select sum(quantity) from stock_movements where "productId"='${productId}'),0) || '|' || coalesce((select "onHand"::text from stock_levels where "productId"='${productId}'),'null') || '|' || (select count(*) from stock_movements where "productId"='${productId}')`,
  );
  const [sum, level, count] = row.split('|');
  return { sum: Number(sum), level: level === 'null' ? null : Number(level), count: Number(count) };
}

export function expectLedger(productId: string, expectedOnHand: number) {
  const l = ledger(productId);
  // No movement yet = no stock level row (created on the first movement, §2.2) = on-hand 0.
  expect(l.level ?? (l.count === 0 ? 0 : null), `stock level of ${productId}`).toBe(expectedOnHand);
  expect(l.sum, `Σ movements of ${productId} = on-hand`).toBe(expectedOnHand);
}

export async function supplier(ctx: Ctx, name = uniq('Supplier'), extra: Json = {}): Promise<Json> {
  const r = await call(ctx, 'POST', '/api/suppliers', { name, ...extra });
  expect(r.status, `create supplier: ${JSON.stringify(r.body)}`).toBe(201);
  return r.body;
}

export async function createPo(ctx: Ctx, supplierId: string, lines: Json[], extra: Json = {}): Promise<Json> {
  const r = await call(ctx, 'POST', '/api/purchase-orders', { supplierId, lines, ...extra });
  expect(r.status, `create PO: ${JSON.stringify(r.body)}`).toBe(201);
  return r.body;
}

export async function getPo(ctx: Ctx, id: string): Promise<Json> {
  return ok(ctx, 'GET', `/api/purchase-orders/${id}`);
}

export async function orderPo(ctx: Ctx, id: string): Promise<Json> {
  const po = await getPo(ctx, id);
  return ok(ctx, 'POST', `/api/purchase-orders/${id}/order`, { version: po.version });
}

/** Receive `qty` per product id (by line). Returns the raw call (status + body). */
export async function receive(ctx: Ctx, poId: string, qtyByProduct: Record<string, number>, extra: Json = {}, key = randomUUID()) {
  const po = await ok(ctx, 'GET', `/api/purchase-orders/${poId}`);
  const lines = (po.lines as Json[])
    .filter((l) => qtyByProduct[l.product.id] !== undefined)
    .map((l) => ({ lineId: l.id, quantity: qtyByProduct[l.product.id]!, ...(extra.unitCost?.[l.product.id] ? { unitCost: extra.unitCost[l.product.id] } : {}) }));
  const { unitCost: _u, ...rest } = extra;
  return call(ctx, 'POST', `/api/purchase-orders/${poId}/receipts`, { version: po.version, lines, ...rest }, { 'Idempotency-Key': key });
}

export async function adjust(ctx: Ctx, productId: string, body: Json) {
  return call(ctx, 'POST', `/api/products/${productId}/adjust`, body, idem());
}

export async function inventorySettings(ctx: Ctx): Promise<Json> {
  return ok(ctx, 'GET', '/api/shop/inventory-settings');
}

export async function patchInventorySettings(ctx: Ctx, body: Json): Promise<Json> {
  const v = (await inventorySettings(ctx)).version;
  return ok(ctx, 'PATCH', '/api/shop/inventory-settings', { version: v, ...body });
}

/** Keys that carry cost (C18): absent, not null, for callers without inventory.view_cost. */
const COST_KEY = /cost|margin|valueminor/i;
/** Count fields that only say how many products have no cost (contract: always present). */
const NOT_COST = new Set(['unknownCostCount', 'unknownCostLines']);

/** Paths of every cost-looking key in a JSON body (recursive). */
export function costKeys(body: unknown, path = '$'): string[] {
  if (Array.isArray(body)) return body.flatMap((v, i) => costKeys(v, `${path}[${i}]`));
  if (body && typeof body === 'object') {
    return Object.entries(body as Record<string, unknown>).flatMap(([k, v]) => [
      ...(COST_KEY.test(k) && !NOT_COST.has(k) ? [`${path}.${k}`] : []),
      ...costKeys(v, `${path}.${k}`),
    ]);
  }
  return [];
}

/** Money text in a page's visible text (D8: FD/T pages show no amounts). */
export function moneyIn(text: string): string[] {
  return text.match(/(?:[$£]|Rs\.?\s?)\s?\d[\d,]*(?:\.\d+)?/g) ?? [];
}

/** Visible text of the page's main content, without the toasts region. */
export async function mainText(page: Page): Promise<string> {
  return page.getByRole('main').first().innerText();
}

/** Runs the daily jobs like Vercel Cron does (GET /api/cron/daily with Authorization: Bearer CRON_SECRET). */
export async function runDailyCron(): Promise<Json> {
  const secret = envVar('CRON_SECRET');
  if (!secret) throw new Error('CRON_SECRET missing from .env (the cron route is a 404 without it)');
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  const res = await ctx.get('/api/cron/daily', { headers: { authorization: `Bearer ${secret}` } });
  const body = await res.json().catch(() => ({}));
  await ctx.dispose();
  expect(res.status(), `cron daily: ${JSON.stringify(body)}`).toBe(200);
  return body as Json;
}

export async function ticketItems(ctx: Ctx, ticketId: string): Promise<Json> {
  return ok(ctx, 'GET', `/api/tickets/${ticketId}/items`);
}

export async function addPart(ctx: Ctx, ticketId: string, productId: string, quantity = 1) {
  const v = (await ticketItems(ctx, ticketId)).itemsVersion;
  return call(ctx, 'POST', `/api/tickets/${ticketId}/items`, { itemsVersion: v, item: { kind: 'PART', productId }, quantity });
}

export async function patchItem(ctx: Ctx, ticketId: string, itemId: string, body: Json) {
  const v = (await ticketItems(ctx, ticketId)).itemsVersion;
  return call(ctx, 'PATCH', `/api/tickets/${ticketId}/items/${itemId}`, { itemsVersion: v, ...body });
}

export async function removeItem(ctx: Ctx, ticketId: string, itemId: string, body: Json = {}, query = '') {
  const v = (await ticketItems(ctx, ticketId)).itemsVersion;
  return call(ctx, 'DELETE', `/api/tickets/${ticketId}/items/${itemId}${query}`, { itemsVersion: v, ...body });
}

export { sql };
