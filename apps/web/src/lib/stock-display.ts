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
  type TicketItemStock,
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

/** Quote line item cell: "From stock" (CONSUMED) / "Returned to stock" (RETURNED); nothing for untracked lines (§9.2). */
export function lineStockText(stock: Pick<TicketItemStock, 'state'> | undefined): string | null {
  if (stock?.state === 'CONSUMED') return 'From stock';
  if (stock?.state === 'RETURNED') return 'Returned to stock';
  return null;
}

/**
 * Quote line unit cell for cost roles: "Cost $42.00" / "Cost unknown" on product lines (§9.2, TP4.1). The API leaves
 * `unitCostMinor` out without `inventory.view_cost`, so `undefined` means "show nothing" and `null` means unknown.
 */
export function lineCostText(
  line: { productId?: string | null; unitCostMinor?: number | null },
  money: (minor: number) => string,
): string | null {
  if (!line.productId || line.unitCostMinor === undefined) return null;
  return line.unitCostMinor === null ? 'Cost unknown' : `Cost ${money(line.unitCostMinor)}`;
}

/**
 * Reopen dialog (TP3.3, §9.6): "2 parts go back out of stock: iPhone 13 screen × 1, Battery × 1." for the part lines
 * the cancel returned to stock; null when none were. Reopening re-deducts each line's last return (C23), which is the
 * line quantity unless part of it had been written off before.
 */
export function reopenStockText(
  lines: readonly { description: string; quantity: number; productId?: string | null; stock?: Pick<TicketItemStock, 'state'> }[],
): string | null {
  const back = lines.filter((l) => l.productId && l.stock?.state === 'RETURNED');
  if (back.length === 0) return null;
  return `${plural(back.length, 'part')} ${back.length === 1 ? 'goes' : 'go'} back out of stock: ${back.map((l) => `${l.description} × ${l.quantity}`).join(', ')}.`;
}
