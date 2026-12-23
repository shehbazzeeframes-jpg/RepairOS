import { z } from 'zod';
import { localDateInZone, zonedParts } from './due-dates';
import type { CurrencyCode } from './markets';
import { WHOLE_UNIT_CURRENCIES } from './money';
import { roundHalfUpDiv } from './tax-engine';

/**
 * Sprint 4 pure inventory helpers (story "Conventions", §2.1 SL3, §2.3, §5, §9). No I/O; shared by API, worker and
 * web, unit-tested in `inventory-helpers.test.ts`.
 */

// ---------- Stock status (SL3, C7, C22) ----------

export const StockStatus = z.enum(['IN_STOCK', 'LOW', 'OUT', 'NEGATIVE', 'NOT_TRACKED']);
export type StockStatus = z.infer<typeof StockStatus>;

export const STOCK_STATUS_LABELS: Record<StockStatus, string> = {
  IN_STOCK: 'In stock',
  LOW: 'Low',
  OUT: 'Out',
  NEGATIVE: 'Negative',
  NOT_TRACKED: 'Not tracked',
};
/** The badge tooltip/second line for a negative product ("Owed to tickets"). */
export const NEGATIVE_STOCK_HINT = 'Owed to tickets';

export interface StockStatusInput {
  trackStock: boolean;
  onHand: number;
  /** null = never low (C22). */
  reorderPoint: number | null;
}

/**
 * Not tracked → NOT_TRACKED; onHand < 0 → NEGATIVE; onHand = 0 → OUT; reorderPoint set and onHand ≤ it → LOW;
 * otherwise IN_STOCK. "Out" wins over "Low" for the badge, but `isLowStock` is true for both when a reorder point ≥ 0
 * is set, and always for NEGATIVE (C22).
 */
export function stockStatus(p: StockStatusInput): StockStatus {
  if (!p.trackStock) return 'NOT_TRACKED';
  if (p.onHand < 0) return 'NEGATIVE';
  if (p.onHand === 0) return 'OUT';
  if (p.reorderPoint !== null && p.onHand <= p.reorderPoint) return 'LOW';
  return 'IN_STOCK';
}

/** C7 + C22: tracked and (negative, or a reorder point is set and onHand ≤ it). The Low filter and the digest use this. */
export function isLowStock(p: StockStatusInput): boolean {
  if (!p.trackStock) return false;
  if (p.onHand < 0) return true;
  return p.reorderPoint !== null && p.onHand <= p.reorderPoint;
}

/** The status-filter values of the product list (`?stock=`) and the statuses each matches. "low" includes negative (LS1.1). */
export const StockFilter = z.enum(['in', 'low', 'out', 'negative', 'untracked']);
export type StockFilter = z.infer<typeof StockFilter>;

export function matchesStockFilter(p: StockStatusInput, filter: StockFilter): boolean {
  switch (filter) {
    case 'low':
      return isLowStock(p);
    case 'negative':
      return stockStatus(p) === 'NEGATIVE';
    case 'out':
      return stockStatus(p) === 'OUT';
    case 'untracked':
      return !p.trackStock;
    case 'in':
      return stockStatus(p) === 'IN_STOCK';
  }
}

// ---------- Weighted average cost (§2.3, C4, C15) ----------

export interface AverageCostInput {
  /** On-hand before the receipt (may be negative). */
  onHandBefore: number;
  /** Current average cost in minor units; null = unknown. */
  avgCostMinor: number | null;
  /** Quantity received, > 0. */
  quantity: number;
  /** Unit cost of the receipt in minor units (excl. tax); null = "no cost entered" (keeps the average, AD2/§2.3.3). */
  unitCostMinor: number | null;
}

/**
 * New average cost after a receipt (RECEIVE_PO, MANUAL_RECEIVE, IMPORT opening stock):
 * - no cost entered → the average is unchanged (null stays null);
 * - onHandBefore ≤ 0 or the average is unknown → the receipt's unit cost;
 * - otherwise roundHalfUp((onHandBefore × avg + qty × unitCost) / (onHandBefore + qty)), computed in bigint so large
 *   quantities × costs never overflow.
 * The stored average keeps minor-unit precision (PKR may hold paisa, C15); display it with `displayAverageCost`.
 */
export function weightedAverageCost(r: AverageCostInput): number | null {
  if (!Number.isInteger(r.quantity) || r.quantity <= 0) throw new RangeError('weightedAverageCost: quantity must be a positive integer');
  if (r.unitCostMinor === null) return r.avgCostMinor;
  if (!Number.isInteger(r.unitCostMinor) || r.unitCostMinor < 0) throw new RangeError('weightedAverageCost: unitCostMinor must be a non-negative integer');
  if (r.avgCostMinor === null || r.onHandBefore <= 0) return r.unitCostMinor;
  const before = BigInt(r.onHandBefore);
  const qty = BigInt(r.quantity);
  return roundHalfUpDiv(before * BigInt(r.avgCostMinor) + qty * BigInt(r.unitCostMinor), before + qty);
}

/** C15: the average shown to people. PKR → whole rupees (half-up), other currencies unchanged. */
export function displayAverageCost(avgCostMinor: number, currency: CurrencyCode): number {
  if (!WHOLE_UNIT_CURRENCIES.includes(currency)) return avgCostMinor;
  return roundHalfUpDiv(BigInt(Math.max(avgCostMinor, 0)), 1n, 100);
}

/** Stock value of one product (PD1.4): max(onHand, 0) × average cost; null when the cost is unknown. bigint-safe. */
export function stockValueMinor(onHand: number, avgCostMinor: number | null): number | null {
  if (avgCostMinor === null) return null;
  return Number(BigInt(Math.max(onHand, 0)) * BigInt(avgCostMinor));
}

/** Value of a movement (|quantity| × unit cost, signed like the quantity); null when the cost is unknown. */
export function movementValueMinor(quantity: number, unitCostMinor: number | null): number | null {
  return unitCostMinor === null ? null : quantity * unitCostMinor;
}

// ---------- On order and reorder suggestion (§2.4, LS4) ----------

/** PO statuses whose open quantities count as "on order". */
export const ON_ORDER_PO_STATUSES = ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED'] as const;

export interface OnOrderLine {
  status: string;
  closedShort?: boolean;
  qtyOrdered: number;
  qtyReceived: number;
}

/** Σ max(qtyOrdered − qtyReceived, 0) over lines of open POs (over-received lines count 0; closed-short POs are RECEIVED). */
export function onOrder(lines: readonly OnOrderLine[]): number {
  let n = 0;
  for (const l of lines) {
    if (!(ON_ORDER_PO_STATUSES as readonly string[]).includes(l.status) || l.closedShort) continue;
    n += Math.max(l.qtyOrdered - l.qtyReceived, 0);
  }
  return n;
}

export interface ReorderInput {
  onHand: number;
  onOrder: number;
  reorderPoint: number | null;
  reorderQty: number | null;
}

/**
 * LS4.1: `needed = (reorderPoint ?? −1) − (onHand + onOrder) + 1`, quantity = `max(reorderQty ?? 0, needed, 1)`.
 * `covered` (needed ≤ 0): open POs already bring it above the reorder point; the row starts unticked
 * ("Covered by open POs").
 */
export function suggestReorderQty(p: ReorderInput): { quantity: number; needed: number; covered: boolean } {
  const needed = (p.reorderPoint ?? -1) - (p.onHand + p.onOrder) + 1;
  return { quantity: Math.max(p.reorderQty ?? 0, needed, 1), needed, covered: needed <= 0 };
}

// ---------- SKU suggestion (PD3) ----------

export const DEFAULT_SKU_PREFIX_PART = 'P-';
export const DEFAULT_SKU_PREFIX_ACCESSORY = 'A-';
export const SKU_NUMBER_PAD = 5;
/** Safety bound for `suggestSku` (a shop never has this many consecutive taken SKUs). */
export const SKU_SUGGESTION_MAX_PROBES = 10_000;

/** `{prefix}{n}` with n zero-padded to 5 ("P-00042"); longer numbers are not truncated. */
export function formatSku(prefix: string, n: number): string {
  return `${prefix}${String(n).padStart(SKU_NUMBER_PAD, '0')}`;
}

/**
 * First free `{prefix}{n}` from `next` on (PD3.1: the counter skips taken values). `isTaken` is case-insensitive on
 * the caller's side (e.g. a Set of lower-cased SKUs). Returns the SKU and the counter value to store after saving it
 * (`number + 1`).
 */
export function suggestSku(prefix: string, next: number, isTaken: (skuLower: string) => boolean): { sku: string; number: number; nextNumber: number } {
  let n = Math.max(1, Math.floor(next));
  for (let i = 0; i < SKU_SUGGESTION_MAX_PROBES; i++, n++) {
    const sku = formatSku(prefix, n);
    if (!isTaken(sku.toLowerCase())) return { sku, number: n, nextNumber: n + 1 };
  }
  throw new RangeError('suggestSku: no free SKU found');
}

// ---------- Barcodes (BC1, BC2, C25) ----------

/** 1–48 printable ASCII characters after trimming (Code 128-safe, BC1). */
export const BARCODE_PATTERN = /^[\x20-\x7E]{1,48}$/;

/**
 * Normalises a scanned or typed code for lookup (C25): drops control characters (CR/LF/Tab suffixes), trims, and
 * strips a leading AIM symbology identifier (`]` + letter + digit, e.g. `]C1`, `]E0`). Returns '' for nothing left.
 */
export function normaliseBarcode(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let s = raw.replace(/[\x00-\x1F\x7F]/g, '').trim();
  if (/^\][A-Za-z][0-9A-Za-z]/.test(s)) s = s.slice(3).trim();
  return s;
}

/**
 * Codes to try for a lookup, in order (C25): the normalised code, then, for an all-digit 12-digit code (UPC-A) the
 * EAN-13 with a leading `0`, and for an all-digit 13-digit code starting with `0` the UPC-A without it.
 */
export function barcodeVariants(raw: string): string[] {
  const code = normaliseBarcode(raw);
  if (!code) return [];
  const out = [code];
  if (/^\d{12}$/.test(code)) out.push(`0${code}`);
  else if (/^0\d{12}$/.test(code)) out.push(code.slice(1));
  return out;
}

/** CSV/Excel hints (§10 edge cases): scientific notation is an error, 11/12-digit numbers may have lost a leading zero. */
export function barcodeSpreadsheetProblem(raw: string): { level: 'error' | 'warning'; message: string } | null {
  const s = raw.trim();
  if (/^\d+(\.\d+)?[eE]\+\d+$/.test(s)) return { level: 'error', message: 'barcode looks like a number Excel shortened – format the column as text' };
  if (/^\d{11,12}$/.test(s)) return { level: 'warning', message: 'barcode may have lost a leading zero' };
  return null;
}

// ---------- Code 128 width (LB1.5) ----------

/**
 * Modules of a Code 128 symbol for `value` incl. start, check, stop and 10-module quiet zones, using code set C for
 * runs of ≥ 4 digits (even part) and B otherwise. An estimate of what bwip-js renders (it optimises the same way);
 * used to warn before printing.
 */
export function code128Modules(value: string): number {
  let symbols = 0;
  let i = 0;
  let set: 'B' | 'C' | null = null;
  while (i < value.length) {
    let run = 0;
    while (i + run < value.length && /\d/.test(value[i + run]!)) run++;
    if (run >= 4 || (set === null && run >= 2 && run === value.length)) {
      const even = run - (run % 2);
      if (set !== 'C') symbols += set === null ? 0 : 1; // start code counted below, else a code-C switch
      set = 'C';
      symbols += even / 2;
      i += even;
      continue;
    }
    if (set !== 'B' && set !== null) symbols += 1; // switch to B
    set = 'B';
    symbols += 1;
    i += 1;
  }
  // start + check symbols (11 modules each), stop (13), quiet zones 2 × 10
  return (symbols + 2) * 11 + 13 + 20;
}

/** Printable width (mm) of each label size (label width minus 2 × 2 mm margin). Same keys as print `LabelSize`. */
export const LABEL_PRINTABLE_WIDTH_MM: Record<'57x32' | '51x25', number> = { '57x32': 53, '51x25': 46.8 };
/** Minimum module (narrow bar) width that scanners read reliably. */
export const MIN_BARCODE_MODULE_MM = 0.25;

/** LB1.5: false when the barcode cannot fit the label at 0.25 mm per module ("Barcode too long for this label size"). */
export function barcodeFitsLabel(value: string, size: '57x32' | '51x25'): boolean {
  return code128Modules(value) * MIN_BARCODE_MODULE_MM <= LABEL_PRINTABLE_WIDTH_MM[size];
}

// ---------- Low-stock digest (LS3, C31, C32) ----------

/**
 * Deterministic 64-bit FNV-1a hash (16 hex chars) of the low list: `productId:onHand` sorted by productId. Stored in
 * `shop_inventory_settings.lastDigestHash`; same list ⇒ same hash in any runtime (no crypto dependency).
 */
export function lowStockDigestHash(rows: readonly { productId: string; onHand: number }[]): string {
  const text = [...rows]
    .sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0))
    .map((r) => `${r.productId}:${r.onHand}`)
    .join('\n');
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= BigInt(byte);
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, '0');
}

export const DIGEST_LOCAL_HOUR = 8;
export const DIGEST_CATCHUP_MIN_HOURS = 20;
export const DIGEST_RESEND_UNCHANGED_DAYS = 7;

export interface DigestState {
  now: Date;
  timezone: string;
  lastDigestLocalDate: string | null;
  lastDigestAt: Date | null;
  lastDigestHash: string | null;
  /** `lowStockDigestHash` of the current low list. */
  currentHash: string;
  /** Number of low/negative products now. */
  lowCount: number;
  /** `hourly`: the worker job (sends at the first run ≥ 08:00 shop time). `catchup`: the daily cron (C31, ≥ 20 h old). */
  mode: 'hourly' | 'catchup';
}

export type DigestDecision =
  | { send: true; localDate: string }
  | { send: false; reason: 'nothing_low' | 'already_sent_today' | 'too_early' | 'too_recent' | 'unchanged' };

/**
 * Whether to send the low-stock digest now (LS3.2–3.3). Idempotent per shop-local date: once `lastDigestLocalDate`
 * equals today's local date nothing is sent, whichever scheduler runs. The noise rule skips an unchanged list unless
 * the last digest is ≥ 7 days old. A skipped "unchanged" day is not recorded, so the list is re-checked next run.
 */
export function digestDecision(s: DigestState): DigestDecision {
  if (s.lowCount === 0) return { send: false, reason: 'nothing_low' };
  const localDate = localDateInZone(s.now, s.timezone);
  if (s.lastDigestLocalDate === localDate) return { send: false, reason: 'already_sent_today' };
  if (s.mode === 'hourly') {
    const hour = Number(zonedParts(s.now, s.timezone).time.slice(0, 2));
    if (hour < DIGEST_LOCAL_HOUR) return { send: false, reason: 'too_early' };
  } else if (s.lastDigestAt && s.now.getTime() - s.lastDigestAt.getTime() < DIGEST_CATCHUP_MIN_HOURS * 3_600_000) {
    return { send: false, reason: 'too_recent' };
  }
  if (
    s.lastDigestHash === s.currentHash &&
    s.lastDigestAt &&
    s.now.getTime() - s.lastDigestAt.getTime() < DIGEST_RESEND_UNCHANGED_DAYS * 86_400_000
  ) {
    return { send: false, reason: 'unchanged' };
  }
  return { send: true, localDate };
}

// ---------- Ticket margin hint (TP4) ----------

export interface MarginLine {
  /** Line net (excl. tax) in minor units. */
  netMinor: number;
  quantity: number;
  /** Snapshot cost per unit; null = unknown; undefined = not a part line (services/custom lines carry no cost). */
  unitCostMinor?: number | null;
  isPart: boolean;
}

/**
 * TP4.1: parts cost = Σ unitCost × qty over part lines with a known cost; margin = Σ net of ALL lines − parts cost;
 * margin % in basis points of Σ net (null when Σ net is 0). `unknownCostLines` counts part lines without a cost.
 */
export function ticketMargin(lines: readonly MarginLine[]): { partsCostMinor: number; marginMinor: number; marginBp: number | null; unknownCostLines: number } {
  let net = 0;
  let cost = 0;
  let unknown = 0;
  for (const l of lines) {
    net += l.netMinor;
    if (!l.isPart) continue;
    if (l.unitCostMinor === null || l.unitCostMinor === undefined) unknown++;
    else cost += l.unitCostMinor * l.quantity;
  }
  const margin = net - cost;
  return { partsCostMinor: cost, marginMinor: margin, marginBp: net === 0 ? null : Math.round((margin * 10_000) / net), unknownCostLines: unknown };
}
