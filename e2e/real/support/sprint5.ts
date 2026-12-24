import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { checkIn, ok, setStatus, type Json, type Shop2 } from './sprint2';
import { product, type Cur } from './sprint4';

/** Sprint 5 real-stack helpers (POS & money). Money writes always carry a fresh Idempotency-Key. */

export const key = () => ({ 'Idempotency-Key': randomUUID() });
export const bar = (page: Page) => page.getByRole('group', { name: 'Register' });

/** The shop's only register (fresh shops get "Main register"). */
export async function mainRegister(ctx: APIRequestContext): Promise<Json> {
  const list = await ok(ctx, 'GET', '/api/registers');
  return (list.items as Json[])[0]!;
}

/** Opens the register through the API (when a test is not about opening it); returns the session. */
export async function openRegisterApi(ctx: APIRequestContext, floatMinor = 10000): Promise<Json> {
  const reg = await mainRegister(ctx);
  if (reg.openSession) return reg.openSession;
  return ok(ctx, 'POST', `/api/registers/${reg.id}/sessions`, { openingFloatMinor: floatMinor }, key());
}

/** A tracked accessory with stock, for retail sales. */
export async function stockedItem(ctx: APIRequestContext, cur: Cur, name: string, priceMinor: number, stock = 5): Promise<Json> {
  return product(ctx, cur, { name, kind: 'ACCESSORY', price: { amountMinor: priceMinor, currency: cur }, openingStock: stock });
}

/** Checked-in ticket with one custom line, moved to Ready for pickup. */
export async function readyTicket(s: Shop2, cur: Cur, description: string, priceMinor: number): Promise<Json> {
  const ctx = s.owner.ctx;
  const t = await checkIn(ctx);
  const items = await ok(ctx, 'GET', `/api/tickets/${t.id}/items`);
  await ok(ctx, 'POST', `/api/tickets/${t.id}/items`, {
    itemsVersion: items.itemsVersion,
    item: { kind: 'CUSTOM', description, unitPrice: { amountMinor: priceMinor, currency: cur }, taxClass: 'SERVICES' },
    quantity: 1,
  });
  const r = await setStatus(ctx, t.id, s.statuses['Ready for pickup'].id);
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return ok(ctx, 'GET', `/api/tickets/${t.id}`);
}

/** Adds a POS item through the picker (waits for the box to be empty first, like the mocked tests). */
export async function addItem(page: Page, query: string) {
  const search = page.getByRole('combobox', { name: 'Scan or search products and services' });
  await expect(search).toHaveValue('');
  await search.fill(query);
  await page.getByRole('option', { name: new RegExp(query) }).first().click();
  await expect(page.getByRole('table', { name: 'Items in this sale' }).getByText(query, { exact: true })).toBeVisible();
}
