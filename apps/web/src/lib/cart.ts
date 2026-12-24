/**
 * The POS cart (spec sprint5 §0.2 E2, §5). Lives in sessionStorage under `cartStorageKey(shopId, registerId)` so it
 * survives a refresh in the same tab; a new tab starts empty (G16). One "aside" cart per register (D7, §5.5 split)
 * under the same key + `.aside`. Pure reducers, unit-tested. `labels` carries the display name of each retail line
 * until the server preview answers (the preview is the truth for amounts).
 */
import {
  MAX_SALE_LINES,
  MAX_TICKETS_PER_SALE,
  StoredCart,
  cartStorageKey,
  type CartLineInput,
  type OrderDiscountInput,
  type SalesPreviewInput,
} from '@repairos/contracts';
import { z } from 'zod';

export const CartState = StoredCart.extend({ labels: z.array(z.string()).default([]) });
export type CartState = z.input<typeof StoredCart> & { labels: string[] };

export function emptyCart(now = new Date()): CartState {
  return { ticketIds: [], lines: [], labels: [], customerId: null, buyerTaxId: null, note: null, updatedAt: now.toISOString() };
}

const touch = (c: CartState, patch: Partial<CartState>): CartState => ({ ...c, ...patch, updatedAt: new Date().toISOString() });

export const isCartEmpty = (c: CartState) => c.lines.length === 0 && c.ticketIds.length === 0;
export const isCartFull = (c: CartState) => c.lines.length >= MAX_SALE_LINES;
export const itemCount = (c: CartState) => c.lines.reduce((n, l) => n + l.quantity, 0);

/** +1 on an existing plain line of the same product/service (no override, no discount), else a new line of 1. */
function addCatalogue(c: CartState, line: Extract<CartLineInput, { kind: 'PRODUCT' | 'SERVICE' }>, label: string): CartState {
  const same = c.lines.findIndex(
    (l) =>
      l.kind === line.kind &&
      (l.kind === 'PRODUCT' ? l.productId === (line as { productId?: string }).productId : (l as { serviceId?: string }).serviceId === (line as { serviceId?: string }).serviceId) &&
      !('priceOverride' in l && l.priceOverride) &&
      !l.discount,
  );
  if (same >= 0) return setQuantity(c, same, Math.min(999, (c.lines[same]!.quantity ?? 1) + 1));
  if (isCartFull(c)) return c;
  return touch(c, { lines: [...c.lines, line], labels: [...c.labels, label] });
}

export const addProduct = (c: CartState, productId: string, label: string) => addCatalogue(c, { kind: 'PRODUCT', productId, quantity: 1 }, label);
export const addService = (c: CartState, serviceId: string, label: string) => addCatalogue(c, { kind: 'SERVICE', serviceId, quantity: 1 }, label);

export function addCustom(c: CartState, line: Extract<CartLineInput, { kind: 'CUSTOM' }>): CartState {
  if (isCartFull(c)) return c;
  return touch(c, { lines: [...c.lines, line], labels: [...c.labels, line.description] });
}

export function setQuantity(c: CartState, index: number, quantity: number): CartState {
  const q = Math.max(1, Math.min(999, Math.round(quantity)));
  return touch(c, { lines: c.lines.map((l, i) => (i === index ? { ...l, quantity: q } : l)) });
}

export function replaceLine(c: CartState, index: number, line: CartLineInput): CartState {
  return touch(c, { lines: c.lines.map((l, i) => (i === index ? line : l)) });
}

export function removeLine(c: CartState, index: number): CartState {
  return touch(c, { lines: c.lines.filter((_, i) => i !== index), labels: c.labels.filter((_, i) => i !== index) });
}

export type AddTicketResult = { ok: true; cart: CartState } | { ok: false; reason: 'duplicate' | 'full' };
export function addTicket(c: CartState, ticketId: string): AddTicketResult {
  if (c.ticketIds.includes(ticketId)) return { ok: false, reason: 'duplicate' };
  if (c.ticketIds.length >= MAX_TICKETS_PER_SALE) return { ok: false, reason: 'full' };
  return { ok: true, cart: touch(c, { ticketIds: [...c.ticketIds, ticketId] }) };
}

export const removeTicket = (c: CartState, ticketId: string) => touch(c, { ticketIds: c.ticketIds.filter((t) => t !== ticketId) });
export const setOrderDiscount = (c: CartState, d: OrderDiscountInput | undefined) => touch(c, { orderDiscount: d });
export const setCustomer = (c: CartState, customerId: string | null) => touch(c, { customerId });
export const setBusiness = (c: CartState, buyerTaxId: string | null, note: string | null) => touch(c, { buyerTaxId, note });

/** §5.5: keeps the tickets here, moves retail lines to the aside cart. */
export function splitRetail(c: CartState): { kept: CartState; aside: CartState } {
  const aside = { ...emptyCart(), lines: c.lines, labels: c.labels, customerId: c.customerId };
  return { kept: touch(c, { lines: [], labels: [], orderDiscount: undefined }), aside };
}

/** `POST /api/sales/preview` body. */
export function previewInput(c: CartState): SalesPreviewInput {
  return {
    ticketIds: c.ticketIds,
    lines: c.lines,
    ...(c.orderDiscount ? { orderDiscount: c.orderDiscount } : {}),
    customerId: c.customerId ?? null,
  };
}

/** Stable hash of what the preview depends on (query key). */
export function cartHash(c: CartState): string {
  return JSON.stringify(previewInput(c));
}

// ---------- storage ----------

export const asideKey = (shopId: string, registerId: string) => `${cartStorageKey(shopId, registerId)}.aside`;

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function readCartAt(key: string): CartState | null {
  const raw = storage()?.getItem(key);
  if (!raw) return null;
  try {
    const parsed = CartState.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    // Keep the stored (input) shape: defaults are applied by the API.
    const c = JSON.parse(raw) as CartState;
    c.labels = parsed.data.labels;
    // Labels are display only; keep them aligned with lines.
    return { ...c, labels: c.lines.map((l, i) => c.labels[i] ?? (l.kind === 'CUSTOM' ? l.description : 'Item')) };
  } catch {
    return null;
  }
}

export function writeCartAt(key: string, c: CartState | null): void {
  const s = storage();
  if (!s) return;
  if (!c || isCartEmpty(c)) s.removeItem(key);
  else s.setItem(key, JSON.stringify(c));
}

export const readCart = (shopId: string, registerId: string) => readCartAt(cartStorageKey(shopId, registerId));
export const writeCart = (shopId: string, registerId: string, c: CartState | null) => writeCartAt(cartStorageKey(shopId, registerId), c);
