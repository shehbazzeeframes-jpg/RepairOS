import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { RawSqlTx } from './tickets';

/**
 * Sprint 4 stock ledger (story §2.3, C2/C3/C13): the ONLY way stock changes.
 *
 * `applyStockMovements` runs inside the caller's transaction (`tenantDb(...).tx(fn)`'s `tx`, RLS context set) and:
 *  1. resolves the shop's primary location (the MVP stock location);
 *  2. locks the products `FOR NO KEY UPDATE` (lock level 4f, one statement, sorted by id) and checks they track stock;
 *  3. creates missing `stock_levels` rows (`ON CONFLICT DO NOTHING`) and locks them `FOR UPDATE` (level 4g, sorted);
 *  4. applies the moves in order (several moves of one product are allowed): on-hand, and the weighted average cost
 *     on receipts (RECEIVE_PO / MANUAL_RECEIVE / IMPORT with a cost);
 *  5. with `preventNegative`, refuses (InsufficientStockError, nothing written) when an outgoing move would take a
 *     product below 0;
 *  6. inserts the movements (append-only ledger), updates the levels, and writes the new average to
 *     `products.costMinor` (not `updatedAt`/`version`: a receipt is not a product edit).
 *
 * Because every writer locks the product row first, concurrent writers of one product serialise and the ledger always
 * equals on-hand (`stockIntegrityCheck`). Callers take their earlier-level locks (ticket, PO, count) before calling.
 */

/** stock_movements.kind (text + CHECK). Same values as contracts STOCK_MOVEMENT_KINDS. */
export const STOCK_MOVEMENT_KINDS_DB = [
  'RECEIVE_PO',
  'MANUAL_RECEIVE',
  'TICKET_USE',
  'TICKET_RETURN',
  'ADJUSTMENT',
  'COUNT',
  'IMPORT',
  'SALE',
  'SALE_RETURN',
  'TRANSFER_OUT',
  'TRANSFER_IN',
] as const;
export type StockMovementKindDb = (typeof STOCK_MOVEMENT_KINDS_DB)[number];

const IN_KINDS: ReadonlySet<StockMovementKindDb> = new Set(['RECEIVE_PO', 'MANUAL_RECEIVE', 'TICKET_RETURN', 'IMPORT', 'SALE_RETURN', 'TRANSFER_IN']);
const OUT_KINDS: ReadonlySet<StockMovementKindDb> = new Set(['TICKET_USE', 'SALE', 'TRANSFER_OUT']);
/** Receipts that move the weighted average (contracts COSTING_MOVEMENT_KINDS). */
const COSTING_KINDS: ReadonlySet<StockMovementKindDb> = new Set(['RECEIVE_PO', 'MANUAL_RECEIVE', 'IMPORT']);

export const MAX_STOCK_QUANTITY_DB = 99_999;

export interface StockMove {
  productId: string;
  kind: StockMovementKindDb;
  /** Signed, ≠ 0; the sign must match the kind (ADJUSTMENT / COUNT may be either). */
  quantity: number;
  /**
   * Receipts: the unit cost entered (null/undefined = no cost entered → the average is kept).
   * SALE_RETURN: the original sale line's cost (story SA1.6), recorded on the movement; null/undefined = the current
   * average. It never changes the average (not a costing kind).
   * Other kinds: ignored; the movement records the product's current average as its cost.
   */
  unitCostMinor?: number | null;
  /** ADJUSTMENT only (contracts AdjustmentReason). */
  reason?: string | null;
  note?: string | null;
  ticketId?: string | null;
  ticketItemId?: string | null;
  purchaseOrderId?: string | null;
  purchaseOrderLineId?: string | null;
  receiptId?: string | null;
  stockCountId?: string | null;
  importBatchId?: string | null;
  /**
   * Sprint 5 SALE / SALE_RETURN (both required for those kinds by `stock_movements_sale_check`). The invoice/credit note
   * FKs are DEFERRABLE INITIALLY DEFERRED: the checkout writes stock (4f/4g) before it takes the number (6c) and inserts
   * the invoice, using pre-generated ids.
   */
  invoiceId?: string | null;
  invoiceLineId?: string | null;
  refundId?: string | null;
}

export interface ApplyStockOptions {
  shopId: string;
  /** null = system. */
  userId: string | null;
  /** Default: the shop's primary location. */
  locationId?: string;
  /** Refuse outgoing moves that would take on-hand below 0 (Settings → Inventory "Prevent negative stock", AD1). */
  preventNegative?: boolean;
  /**
   * Allow moves on products whose tracking is off (their frozen on-hand changes). Used for lines that consumed stock
   * before tracking was switched off: removing, reducing, cancelling or reopening them keeps the ledger balanced
   * (story §3 edge cases, PD4.3). New consumption of an untracked product never passes this.
   */
  allowUntracked?: boolean;
}

export interface AppliedStockMovement {
  movementId: string;
  productId: string;
  kind: StockMovementKindDb;
  quantity: number;
  onHandBefore: number;
  onHandAfter: number;
  /** The cost recorded on the movement: the receipt's cost, or the average at the time for other kinds. */
  unitCostMinor: number | null;
  avgCostBeforeMinor: number | null;
  avgCostAfterMinor: number | null;
  createdAt: Date;
}

export class StockLocationMissingError extends Error {
  override name = 'StockLocationMissingError';
}
/** A product is missing (other shop, deleted id) or does not track stock: a caller bug, not a user error. */
export class StockProductError extends Error {
  override name = 'StockProductError';
  constructor(
    message: string,
    readonly productId: string,
    readonly reason: 'not_found' | 'not_tracked',
  ) {
    super(message);
  }
}
export class InvalidStockMoveError extends Error {
  override name = 'InvalidStockMoveError';
  constructor(
    message: string,
    /** `overflow`: the move is valid but on-hand would leave ±MAX_STOCK_QUANTITY_DB (a user error, API 400). */
    readonly reason: 'invalid' | 'overflow' = 'invalid',
    readonly productId: string | null = null,
  ) {
    super(message);
  }
}
/** `preventNegative` refused the moves; nothing was written. Map to 409 INSUFFICIENT_STOCK / ADJUSTMENT_BELOW_ZERO. */
export class InsufficientStockError extends Error {
  override name = 'InsufficientStockError';
  constructor(readonly shortParts: { productId: string; available: number; requested: number }[]) {
    super(`Not enough stock for ${shortParts.map((p) => p.productId).join(', ')}`);
  }
}

/** Weighted average (story §2.3.6; same rule as contracts `weightedAverageCost`, duplicated: db has no contracts dep). */
export function weightedAverageCostDb(onHandBefore: number, avgCostMinor: number | null, quantity: number, unitCostMinor: number | null): number | null {
  if (unitCostMinor === null) return avgCostMinor;
  if (avgCostMinor === null || onHandBefore <= 0) return unitCostMinor;
  const before = BigInt(onHandBefore);
  const qty = BigInt(quantity);
  const num = before * BigInt(avgCostMinor) + qty * BigInt(unitCostMinor);
  const den = before + qty;
  // Half-up on non-negative values.
  return Number((num * 2n + den) / (den * 2n));
}

function validate(moves: readonly StockMove[]): void {
  if (moves.length === 0) throw new InvalidStockMoveError('No stock moves');
  for (const m of moves) {
    if (!STOCK_MOVEMENT_KINDS_DB.includes(m.kind)) throw new InvalidStockMoveError(`Unknown movement kind ${String(m.kind)}`);
    if (!Number.isInteger(m.quantity) || m.quantity === 0 || Math.abs(m.quantity) > MAX_STOCK_QUANTITY_DB) {
      throw new InvalidStockMoveError(`Invalid quantity ${m.quantity} for ${m.productId}`);
    }
    if (IN_KINDS.has(m.kind) && m.quantity < 0) throw new InvalidStockMoveError(`${m.kind} must be positive`);
    if (OUT_KINDS.has(m.kind) && m.quantity > 0) throw new InvalidStockMoveError(`${m.kind} must be negative`);
    if ((m.kind === 'SALE' || m.kind === 'SALE_RETURN') && (!m.invoiceId || !m.invoiceLineId)) {
      throw new InvalidStockMoveError(`${m.kind} needs invoiceId and invoiceLineId`);
    }
    const cost = m.unitCostMinor;
    if (cost !== undefined && cost !== null && (!Number.isInteger(cost) || cost < 0 || cost > 100_000_000)) {
      throw new InvalidStockMoveError(`Invalid unit cost ${cost}`);
    }
  }
}

/** The shop's primary location id (the MVP's only stock location). */
export async function primaryLocationId(tx: RawSqlTx, shopId: string): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "locations" WHERE "shopId" = ${shopId} AND "isPrimary" ORDER BY "createdAt" LIMIT 1`;
  const id = rows[0]?.id;
  if (!id) throw new StockLocationMissingError(`Shop ${shopId} has no primary location`);
  return id;
}

export async function applyStockMovements(tx: RawSqlTx, opts: ApplyStockOptions, moves: readonly StockMove[]): Promise<AppliedStockMovement[]> {
  validate(moves);
  const { shopId } = opts;
  const locationId = opts.locationId ?? (await primaryLocationId(tx, shopId));
  const productIds = [...new Set(moves.map((m) => m.productId))].sort();

  // Level 4f: products, sorted, one statement.
  const products = await tx.$queryRaw<{ id: string; trackStock: boolean; costMinor: number | null }[]>`
    SELECT "id", "trackStock", "costMinor" FROM "products"
     WHERE "shopId" = ${shopId} AND "id" = ANY(${productIds}::text[])
     ORDER BY "id" COLLATE "C" FOR NO KEY UPDATE`;
  const productById = new Map(products.map((p) => [p.id, p]));
  for (const id of productIds) {
    const p = productById.get(id);
    if (!p) throw new StockProductError(`Product ${id} not found`, id, 'not_found');
    if (!p.trackStock && !opts.allowUntracked) throw new StockProductError(`Product ${id} does not track stock`, id, 'not_tracked');
  }

  // Level 4g: stock levels (created at 0 when missing), sorted, one statement.
  const levelIds = productIds.map(() => randomUUID());
  await tx.$executeRaw`
    INSERT INTO "stock_levels" ("id", "shopId", "productId", "locationId", "onHand", "updatedAt")
    SELECT v.id, ${shopId}, v."productId", ${locationId}, 0, now() AT TIME ZONE 'UTC'
      FROM unnest(${levelIds}::text[], ${productIds}::text[]) AS v(id, "productId")
     ORDER BY v."productId" COLLATE "C"
    ON CONFLICT ("shopId", "productId", "locationId") DO NOTHING`;
  const levels = await tx.$queryRaw<{ productId: string; onHand: number }[]>`
    SELECT "productId", "onHand" FROM "stock_levels"
     WHERE "shopId" = ${shopId} AND "locationId" = ${locationId} AND "productId" = ANY(${productIds}::text[])
     ORDER BY "productId" COLLATE "C" FOR UPDATE`;
  const onHand = new Map(levels.map((l) => [l.productId, Number(l.onHand)]));
  const avg = new Map(products.map((p) => [p.id, p.costMinor === null ? null : Number(p.costMinor)]));
  const startOnHand = new Map(onHand);

  // One clock for every row of the call (ms precision, sent as a UTC timestamp: no TIMESTAMP(3) rounding surprise).
  const createdAt = new Date();
  const applied: AppliedStockMovement[] = [];
  const shortIds = new Set<string>();
  for (const m of moves) {
    const before = onHand.get(m.productId) ?? 0;
    const after = before + m.quantity;
    if (Math.abs(after) > MAX_STOCK_QUANTITY_DB) throw new InvalidStockMoveError(`On-hand for ${m.productId} would be ${after}`, 'overflow', m.productId);
    if (opts.preventNegative && m.quantity < 0 && after < 0) shortIds.add(m.productId);
    const avgBefore = avg.get(m.productId) ?? null;
    let avgAfter = avgBefore;
    let unitCost: number | null;
    if (COSTING_KINDS.has(m.kind)) {
      unitCost = m.unitCostMinor ?? null;
      avgAfter = weightedAverageCostDb(before, avgBefore, m.quantity, unitCost);
    } else if (m.kind === 'SALE_RETURN') {
      unitCost = m.unitCostMinor ?? avgBefore;
    } else {
      unitCost = avgBefore;
    }
    onHand.set(m.productId, after);
    avg.set(m.productId, avgAfter);
    applied.push({
      movementId: randomUUID(),
      productId: m.productId,
      kind: m.kind,
      quantity: m.quantity,
      onHandBefore: before,
      onHandAfter: after,
      unitCostMinor: unitCost,
      avgCostBeforeMinor: avgBefore,
      avgCostAfterMinor: avgAfter,
      createdAt,
    });
  }
  if (shortIds.size > 0) {
    throw new InsufficientStockError(
      [...shortIds].sort().map((productId) => ({
        productId,
        available: startOnHand.get(productId) ?? 0,
        requested: moves.filter((m) => m.productId === productId && m.quantity < 0).reduce((n, m) => n - m.quantity, 0),
      })),
    );
  }

  const col = <T>(f: (m: StockMove, i: number) => T): T[] => moves.map(f);
  const str = (v: string | null | undefined): string | null => v ?? null;
  await tx.$executeRaw`
    INSERT INTO "stock_movements" ("id", "shopId", "locationId", "productId", "kind", "quantity", "onHandAfter",
      "unitCostMinor", "avgCostAfterMinor", "reason", "note", "ticketId", "ticketItemId", "purchaseOrderId",
      "purchaseOrderLineId", "receiptId", "stockCountId", "importBatchId", "invoiceId", "invoiceLineId", "refundId",
      "createdByUserId", "createdAt")
    SELECT v.id, ${shopId}, ${locationId}, v."productId", v.kind, v.quantity, v."onHandAfter", v."unitCostMinor",
           v."avgCostAfterMinor", v.reason, v.note, v."ticketId", v."ticketItemId", v."purchaseOrderId",
           v."purchaseOrderLineId", v."receiptId", v."stockCountId", v."importBatchId", v."invoiceId", v."invoiceLineId",
           v."refundId", ${opts.userId}, ${createdAt.toISOString()}::timestamp
      FROM unnest(
        ${applied.map((a) => a.movementId)}::text[], ${applied.map((a) => a.productId)}::text[],
        ${applied.map((a) => a.kind)}::text[], ${applied.map((a) => a.quantity)}::int[],
        ${applied.map((a) => a.onHandAfter)}::int[], ${applied.map((a) => a.unitCostMinor)}::int[],
        ${applied.map((a) => a.avgCostAfterMinor)}::int[], ${col((m) => str(m.reason))}::text[],
        ${col((m) => str(m.note))}::text[], ${col((m) => str(m.ticketId))}::text[], ${col((m) => str(m.ticketItemId))}::text[],
        ${col((m) => str(m.purchaseOrderId))}::text[], ${col((m) => str(m.purchaseOrderLineId))}::text[],
        ${col((m) => str(m.receiptId))}::text[], ${col((m) => str(m.stockCountId))}::text[],
        ${col((m) => str(m.importBatchId))}::text[], ${col((m) => str(m.invoiceId))}::text[],
        ${col((m) => str(m.invoiceLineId))}::text[], ${col((m) => str(m.refundId))}::text[]
      ) WITH ORDINALITY AS v(id, "productId", kind, quantity, "onHandAfter", "unitCostMinor", "avgCostAfterMinor", reason,
                              note, "ticketId", "ticketItemId", "purchaseOrderId", "purchaseOrderLineId", "receiptId",
                              "stockCountId", "importBatchId", "invoiceId", "invoiceLineId", "refundId", ord)
     ORDER BY v.ord`;

  await tx.$executeRaw`
    UPDATE "stock_levels" l SET "onHand" = v."onHand", "updatedAt" = now() AT TIME ZONE 'UTC'
      FROM unnest(${productIds}::text[], ${productIds.map((id) => onHand.get(id) ?? 0)}::int[]) AS v("productId", "onHand")
     WHERE l."shopId" = ${shopId} AND l."locationId" = ${locationId} AND l."productId" = v."productId"`;

  const costChanged = productIds.filter((id) => (avg.get(id) ?? null) !== (productById.get(id)!.costMinor === null ? null : Number(productById.get(id)!.costMinor)));
  if (costChanged.length > 0) {
    await tx.$executeRaw`
      UPDATE "products" p SET "costMinor" = v."costMinor"
        FROM unnest(${costChanged}::text[], ${costChanged.map((id) => avg.get(id) ?? null)}::int[]) AS v(id, "costMinor")
       WHERE p."shopId" = ${shopId} AND p."id" = v.id`;
  }
  return applied;
}

export interface StockIntegrityProblem {
  shopId: string;
  productId: string;
  locationId: string;
  onHand: number;
  ledger: number;
}

/**
 * SL2 integrity check: rows where Σ movements ≠ stock_levels.onHand (empty = healthy). `shopId` null checks every shop
 * through `app_stock_integrity_check_all()` (nightly job only: it refuses inside a tenant transaction, SEC-12). One
 * shop needs that shop's tenant transaction (`tx` with `app.shop_id`): without one, the function raises 42501 unless
 * the connection is a maintenance login (superuser / BYPASSRLS), and a different shop's id returns nothing (review S8).
 */
export async function stockIntegrityCheck(tx: RawSqlTx, shopId: string | null): Promise<StockIntegrityProblem[]> {
  const rows = await tx.$queryRaw<{ shopId: string; productId: string; locationId: string; onHand: number; ledger: bigint }[]>(
    shopId === null ? Prisma.sql`SELECT * FROM app_stock_integrity_check_all()` : Prisma.sql`SELECT * FROM app_stock_integrity_check(${shopId}::text)`,
  );
  return rows.map((r) => ({ ...r, onHand: Number(r.onHand), ledger: Number(r.ledger) }));
}

/** Creates the shop's ShopInventorySettings row if missing (idempotent; call in the shop-creation transaction). */
export async function ensureInventoryDefaults(tx: RawSqlTx, shopId: string): Promise<void> {
  await tx.$executeRaw`SELECT app_ensure_inventory_defaults(${shopId})`;
}

/**
 * Gapless PO numbers (C28): `UPDATE … RETURNING` on shop_inventory_settings (lock level 6b, last in the transaction).
 */
export async function nextPurchaseOrderNumber(tx: RawSqlTx, shopId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ number: number }[]>`
    UPDATE "shop_inventory_settings" SET "nextPoNumber" = "nextPoNumber" + 1, "updatedAt" = now() AT TIME ZONE 'UTC'
     WHERE "shopId" = ${shopId}
    RETURNING "nextPoNumber" - 1 AS "number"`;
  const n = rows[0]?.number;
  if (n === undefined) throw new Error(`No inventory settings for shop ${shopId} (run ensureInventoryDefaults)`);
  return Number(n);
}
