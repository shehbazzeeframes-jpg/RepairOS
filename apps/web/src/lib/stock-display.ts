/**
 * Pure display helpers for Sprint 4 stock (spec sprint4 §0.3): on-hand text with a true minus sign, the badge for a
 * stock status, picker descriptions and movement quantities. Unit-tested in stock-display.test.ts.
 */
import {
  NEGATIVE_STOCK_HINT,
  PURCHASE_ORDER_STATUS_LABELS,
  type ProductStock,
  type PurchaseOrderStatus,
  type StockStatus,
} from '@repairos/contracts';

/** U+2212 MINUS SIGN, never a hyphen (spec §0.2). */
export const MINUS = '\u2212';

/** "3", "0", "−1"; "—" when untracked (onHand null). */
export function onHandText(onHand: number | null | undefined): string {
  if (onHand === null || onHand === undefined) return '—';
  return onHand < 0 ? `${MINUS}${-onHand}` : String(onHand);
}

/** Signed quantity: "+5" / "−1". */
export function signedQty(n: number): string {
  if (n > 0) return `+${n}`;
  if (n < 0) return `${MINUS}${-n}`;
  return '0';
}

export type BadgeVariant = 'warning' | 'error' | 'neutral' | 'info' | 'success';
export type StockBadgeKind = 'low' | 'out' | 'negative' | 'untracked';

/** The badge for a status; null for In stock (D3: no badge, just the number). */
export function stockBadge(status: StockStatus): { kind: StockBadgeKind; variant: BadgeVariant; label: string } | null {
  switch (status) {
    case 'IN_STOCK':
      return null;
    case 'LOW':
      return { kind: 'low', variant: 'warning', label: 'Low' };
    case 'OUT':
      return { kind: 'out', variant: 'error', label: 'Out' };
    case 'NEGATIVE':
      return { kind: 'negative', variant: 'error', label: NEGATIVE_STOCK_HINT };
    case 'NOT_TRACKED':
      return { kind: 'untracked', variant: 'neutral', label: 'Not tracked' };
  }
}

/** Picker / search description stock part: "3 in stock", "Out of stock", "−1 in stock", "Not tracked". */
export function stockPhrase(stock: Pick<ProductStock, 'status' | 'onHand' | 'trackStock'>): string {
  if (!stock.trackStock || stock.onHand === null) return 'Not tracked';
  if (stock.onHand === 0) return 'Out of stock';
  return `${onHandText(stock.onHand)} in stock`;
}

export const PO_STATUS_VARIANT: Record<PurchaseOrderStatus, BadgeVariant> = {
  DRAFT: 'neutral',
  ORDERED: 'info',
  PARTIALLY_RECEIVED: 'warning',
  RECEIVED: 'success',
  CANCELLED: 'neutral',
};

export function poStatusLabel(status: PurchaseOrderStatus): string {
  return PURCHASE_ORDER_STATUS_LABELS[status];
}

/** "8 of 14" (wide) / "8/14" (1024). */
export function receivedText(received: number, ordered: number, isNarrow = false): string {
  return isNarrow ? `${received}/${ordered}` : `${received} of ${ordered}`;
}

/** Plural helper: plural(2, 'product') → "2 products". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
}

/** A scan-shaped query (no spaces, ≥ 6 characters) gets "No product with barcode or SKU {q}" (spec §3.3). */
export function isScanShaped(q: string): boolean {
  return q.length >= 6 && !/\s/.test(q);
}

/** Adjust preview (§6.1): on hand after for Add/Remove; the change for Set count. Display only. */
export function adjustPreview(mode: 'ADD' | 'REMOVE' | 'SET', onHand: number, qty: number | null): { after: number | null; change: number | null } {
  if (qty === null || !Number.isFinite(qty)) return { after: null, change: null };
  if (mode === 'ADD') return { after: onHand + qty, change: qty };
  if (mode === 'REMOVE') return { after: onHand - qty, change: -qty };
  return { after: qty, change: qty - onHand };
}
