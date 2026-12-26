/**
 * §4.1 Inventory value (IR1, F15), §4.2 Low stock (IR2) and §5 Register sessions and variance (CR1).
 *
 * Inventory value (current): tracked products with stock at the primary location; value at cost = on hand ×
 * average cost (`costMinor`), value at price = on hand × today's price. Negative on-hand products are listed apart
 * and add 0; unknown cost adds 0 to value at cost and is counted; archived products are included (marked) unless
 * excluded. As of a date: the last ledger movement at or before the end of that shop-local day gives `onHandAfter`
 * and `avgCostAfterMinor` (products with no movement by then are left out); price is today's price.
 *
 * Low stock (Sprint 7 BF4 / G35: the Sprint 4 rule everywhere, contracts `isLowStock` + `suggestReorderQty`): active
 * tracked products that are negative, or have a reorder point and on hand ≤ it; negative products without a reorder
 * point form the "Below zero" group (`belowZero`, last). On order = open PO lines (the Sprint 4 `poCoverageByProduct`
 * rule: DRAFT / ORDERED / PARTIALLY_RECEIVED). Suggested = `suggestReorderQty` (max(reorder qty, needed, 1) with
 * needed = (reorder point ?? −1) − (on hand + on order) + 1), mirrored in SQL; rows already covered by open POs
 * (needed ≤ 0) are `covered` with suggestion 0. Last cost = the latest purchase receipt's unit cost, else the average
 * cost.
 *
 * Registers: sessions CLOSED in the period (shop-local date of `closedAt`), the stored close columns (E13), never
 * recomputed; open sessions listed apart.
 */
import {
  addCalendarDays,
  type InventoryValueReportResponse,
  type InventoryValueRow,
  type LocalRange,
  localRangeToUtc,
  type LowStockReportRow,
  type RegisterSessionReportRow,
  type RegistersReportResponse,
  zonedTimeToUtc,
} from '@repairos/contracts';
import { Prisma } from '@repairos/db';
import { andEq, localDateOf, num, type ReportDb, type ReportShop, utc } from './report-db';

const PRIMARY_LOCATION = (shopId: string) =>
  Prisma.sql`(SELECT loc."id" FROM "locations" loc WHERE loc."shopId" = ${shopId} AND loc."isPrimary" ORDER BY loc."createdAt" LIMIT 1)`;

export interface InventoryOptions {
  categoryId?: string;
  includeArchived: boolean;
  asOf?: string;
  notSoldDays?: number;
  viewCost: boolean;
}

interface InvSql {
  productId: string;
  sku: string | null;
  name: string;
  categoryId: string | null;
  categoryName: string | null;
  archived: boolean;
  onHand: number;
  cost: number | null;
  price: number;
  lastSoldAt: Date | null;
}

export async function inventoryValue(db: ReportDb, shop: ReportShop, o: InventoryOptions, now = new Date()): Promise<Omit<InventoryValueReportResponse, 'meta'>> {
  const filters = Prisma.sql`${andEq(Prisma.sql`p."categoryId"`, o.categoryId)}${o.includeArchived ? Prisma.empty : Prisma.sql` AND p."archivedAt" IS NULL`}`;
  const end = o.asOf ? zonedTimeToUtc(addCalendarDays(o.asOf, 1), '00:00', shop.timezone) : null;
  const notSoldBefore = !o.asOf && o.notSoldDays ? new Date(now.getTime() - o.notSoldDays * 86_400_000) : null;
  // One statement: per product on hand + cost (current level, or the ledger as of the date), last sale.
  const base = end
    ? Prisma.sql`
      SELECT p."id" AS "productId", p."sku", p."name", p."categoryId", c."name" AS "categoryName", p."archivedAt" IS NOT NULL AS "archived",
             mv."onHandAfter" AS "onHand", mv."avgCostAfterMinor" AS "cost", p."priceMinor" AS "price",
             (SELECT max(s."createdAt") FROM "stock_movements" s WHERE s."shopId" = p."shopId" AND s."productId" = p."id" AND s."kind" = 'SALE' AND s."createdAt" < ${utc(end)}) AS "lastSoldAt"
        FROM "products" p
        LEFT JOIN "product_categories" c ON c."shopId" = p."shopId" AND c."id" = p."categoryId"
        JOIN LATERAL (
          SELECT m."onHandAfter", m."avgCostAfterMinor" FROM "stock_movements" m
           WHERE m."shopId" = p."shopId" AND m."productId" = p."id" AND m."locationId" = ${PRIMARY_LOCATION(shop.id)} AND m."createdAt" < ${utc(end)}
           ORDER BY m."createdAt" DESC, m."seq" DESC LIMIT 1) mv ON true
       WHERE p."shopId" = ${shop.id} AND p."trackStock"${filters}`
    : Prisma.sql`
      SELECT p."id" AS "productId", p."sku", p."name", p."categoryId", c."name" AS "categoryName", p."archivedAt" IS NOT NULL AS "archived",
             coalesce(l."onHand", 0) AS "onHand", p."costMinor" AS "cost", p."priceMinor" AS "price",
             (SELECT max(s."createdAt") FROM "stock_movements" s WHERE s."shopId" = p."shopId" AND s."productId" = p."id" AND s."kind" = 'SALE') AS "lastSoldAt"
        FROM "products" p
        LEFT JOIN "product_categories" c ON c."shopId" = p."shopId" AND c."id" = p."categoryId"
        LEFT JOIN "stock_levels" l ON l."shopId" = p."shopId" AND l."productId" = p."id" AND l."locationId" = ${PRIMARY_LOCATION(shop.id)}
       WHERE p."shopId" = ${shop.id} AND p."trackStock"${filters}`;
  const where = notSoldBefore ? Prisma.sql`WHERE b."onHand" <> 0 AND (b."lastSoldAt" IS NULL OR b."lastSoldAt" < ${utc(notSoldBefore)})` : Prisma.sql`WHERE b."onHand" <> 0`;
  const rows = await db.rows<InvSql>(Prisma.sql`SELECT b.* FROM (${base}) b ${where} ORDER BY lower(coalesce(b."categoryName", '~')), lower(b."name"), b."productId"`);
  // Totals per category and overall in SQL (GROUPING SETS); negative stock and unknown cost add 0.
  const agg = await db.rows<{ isTotal: number; categoryId: string | null; categoryName: string | null; products: bigint; units: bigint | null; cost: bigint | null; price: bigint | null; unknown: bigint }>(Prisma.sql`
    SELECT GROUPING(b."categoryId")::int AS "isTotal", b."categoryId", min(b."categoryName") AS "categoryName",
           count(*) FILTER (WHERE b."onHand" > 0)::bigint AS "products",
           coalesce(sum(b."onHand") FILTER (WHERE b."onHand" > 0), 0)::bigint AS "units",
           coalesce(sum(b."onHand"::bigint * b."cost") FILTER (WHERE b."onHand" > 0 AND b."cost" IS NOT NULL), 0)::bigint AS "cost",
           coalesce(sum(b."onHand"::bigint * b."price") FILTER (WHERE b."onHand" > 0), 0)::bigint AS "price",
           count(*) FILTER (WHERE b."onHand" > 0 AND b."cost" IS NULL)::bigint AS "unknown"
      FROM (SELECT b.* FROM (${base}) b ${where}) b
     GROUP BY GROUPING SETS ((b."categoryId"), ())`);
  const toRow = (r: InvSql): InventoryValueRow => {
    const pos = r.onHand > 0;
    return {
      productId: r.productId,
      sku: r.sku,
      name: r.name,
      categoryId: r.categoryId,
      categoryName: r.categoryName,
      archived: r.archived,
      onHand: num(r.onHand),
      ...(o.viewCost ? { avgCostMinor: r.cost === null ? null : num(r.cost), valueAtCostMinor: pos && r.cost !== null ? num(r.onHand) * num(r.cost) : pos ? null : 0 } : {}),
      valueAtPriceMinor: pos ? num(r.onHand) * num(r.price) : 0,
      lastSoldAt: r.lastSoldAt ? r.lastSoldAt.toISOString() : null,
    };
  };
  const totals = agg.find((a) => a.isTotal);
  const t = (a: (typeof agg)[number] | undefined) => ({
    products: num(a?.products),
    units: num(a?.units),
    ...(o.viewCost ? { valueAtCostMinor: num(a?.cost) } : {}),
    valueAtPriceMinor: num(a?.price),
  });
  return {
    totals: t(totals),
    byCategory: agg
      .filter((a) => !a.isTotal && num(a.products) > 0)
      .map((a) => ({ ...t(a), categoryId: a.categoryId, categoryName: a.categoryName ?? 'No category' }))
      .sort((a, b) => Number(a.categoryId === null) - Number(b.categoryId === null) || a.categoryName.localeCompare(b.categoryName)),
    rows: rows.filter((r) => r.onHand > 0).map(toRow),
    negative: rows.filter((r) => r.onHand < 0).map(toRow),
    ...(o.viewCost ? { costUnknown: { products: num(totals?.unknown) } } : {}),
    priceIsToday: o.asOf !== undefined,
  };
}

// ---------- Low stock ----------

interface LowSql {
  productId: string;
  sku: string | null;
  name: string;
  categoryName: string | null;
  onHand: number;
  reorderPoint: number | null;
  onOrder: bigint;
  suggested: bigint;
  covered: boolean;
  belowZero: boolean;
  supplierSku: string | null;
  supplierId: string | null;
  supplierName: string | null;
  lastCost: number | null;
  totalProducts: bigint;
  totalSuggested: bigint;
  totalValue: bigint | null;
}

type LowStockGroup = { supplierId: string | null; supplierName: string | null; belowZero?: true; rows: LowStockReportRow[] };

export async function lowStock(
  db: ReportDb,
  shop: ReportShop,
  o: { supplierId?: string; categoryId?: string; viewCost: boolean },
): Promise<{
  totals: { products: number; suggestedUnits: number; orderValueMinor?: number };
  groups: LowStockGroup[];
}> {
  const rows = await db.rows<LowSql>(Prisma.sql`
    WITH low AS (
      SELECT p."id", p."sku", p."name", c."name" AS cat, coalesce(l."onHand", 0) AS oh, p."reorderPoint" AS rp, p."reorderQty" AS rq,
             p."supplierSku", p."preferredSupplierId" AS sid, sup."name" AS sname,
             coalesce((SELECT sum(GREATEST(pl."qtyOrdered" - pl."qtyReceived", 0))
                         FROM "purchase_order_lines" pl JOIN "purchase_orders" po ON po."shopId" = pl."shopId" AND po."id" = pl."purchaseOrderId"
                        WHERE pl."shopId" = p."shopId" AND pl."productId" = p."id" AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED')), 0)::bigint AS oo,
             coalesce((SELECT m."unitCostMinor" FROM "stock_movements" m
                        WHERE m."shopId" = p."shopId" AND m."productId" = p."id" AND m."kind" IN ('RECEIVE_PO', 'MANUAL_RECEIVE') AND m."unitCostMinor" IS NOT NULL
                        ORDER BY m."createdAt" DESC, m."seq" DESC LIMIT 1), p."costMinor") AS last_cost
        FROM "products" p
        LEFT JOIN "product_categories" c ON c."shopId" = p."shopId" AND c."id" = p."categoryId"
        LEFT JOIN "suppliers" sup ON sup."shopId" = p."shopId" AND sup."id" = p."preferredSupplierId"
        LEFT JOIN "stock_levels" l ON l."shopId" = p."shopId" AND l."productId" = p."id" AND l."locationId" = ${PRIMARY_LOCATION(shop.id)}
       WHERE p."shopId" = ${shop.id} AND p."archivedAt" IS NULL AND p."trackStock"
         AND (coalesce(l."onHand", 0) < 0 OR (p."reorderPoint" IS NOT NULL AND coalesce(l."onHand", 0) <= p."reorderPoint"))${andEq(Prisma.sql`p."preferredSupplierId"`, o.supplierId)}${andEq(Prisma.sql`p."categoryId"`, o.categoryId)}
    ), n AS (
      SELECT low.*, (coalesce(rp, -1) - (oh + oo) + 1)::bigint AS needed, (rp IS NULL) AS below_zero FROM low
    ), s AS (
      SELECT n.*, (needed <= 0) AS covered,
             (CASE WHEN needed <= 0 THEN 0 ELSE GREATEST(coalesce(rq, 0), needed, 1) END)::bigint AS sug FROM n
    )
    SELECT s."id" AS "productId", s."sku", s."name", s.cat AS "categoryName", s.oh::int AS "onHand", s.rp AS "reorderPoint", s.oo AS "onOrder", s.sug AS "suggested",
           s.covered AS "covered", s.below_zero AS "belowZero",
           s."supplierSku", s.sid AS "supplierId", s.sname AS "supplierName", s.last_cost AS "lastCost",
           count(*) OVER ()::bigint AS "totalProducts", sum(s.sug) OVER ()::bigint AS "totalSuggested",
           sum(s.sug * s.last_cost) OVER ()::bigint AS "totalValue"
      FROM s
     ORDER BY s.below_zero, (s.sid IS NULL), lower(s.sname), s.sid, lower(s."name"), s."id"`);
  const groups: LowStockGroup[] = [];
  for (const r of rows) {
    let g = groups[groups.length - 1];
    const belowZero = r.belowZero === true;
    if (!g || (g.belowZero === true) !== belowZero || (!belowZero && g.supplierId !== r.supplierId)) {
      groups.push((g = belowZero ? { supplierId: null, supplierName: null, belowZero: true, rows: [] } : { supplierId: r.supplierId, supplierName: r.supplierName, rows: [] }));
    }
    g.rows.push({
      productId: r.productId,
      sku: r.sku,
      name: r.name,
      categoryName: r.categoryName,
      onHand: num(r.onHand),
      reorderPoint: r.reorderPoint === null ? null : num(r.reorderPoint),
      onOrder: num(r.onOrder),
      suggestedOrder: num(r.suggested),
      ...(r.covered ? { covered: true } : {}),
      supplierSku: r.supplierSku,
      ...(o.viewCost ? { lastCostMinor: r.lastCost === null ? null : num(r.lastCost), orderValueMinor: r.lastCost === null ? null : num(r.suggested) * num(r.lastCost) } : {}),
    });
  }
  const first = rows[0];
  return {
    totals: { products: num(first?.totalProducts), suggestedUnits: num(first?.totalSuggested), ...(o.viewCost ? { orderValueMinor: num(first?.totalValue) } : {}) },
    groups,
  };
}

// ---------- Register sessions ----------

interface SessionSql {
  sessionId: string;
  registerId: string;
  registerName: string;
  number: number;
  openedById: string;
  openedByName: string | null;
  openedByStatus: string | null;
  openedAt: Date;
  closedById: string | null;
  closedByName: string | null;
  closedByStatus: string | null;
  closedAt: Date | null;
  closedDate: string | null;
  expected: number | null;
  counted: number | null;
  overShort: number | null;
  openingVariance: number | null;
  closeNote: string | null;
  notes: bigint;
  cardDiff: number | null;
  tSessions: bigint;
  tOver: bigint | null;
  tShort: bigint | null;
  tNet: bigint | null;
  tBeyond: bigint | null;
}

export interface RegistersFilters {
  registerId?: string;
  closerUserId?: string;
}

const person = (id: string, name: string | null, status: string | null) => ({ userId: id, name: name ?? 'Former member', active: status === 'ACTIVE' });

export async function registerSessions(db: ReportDb, shop: ReportShop, range: LocalRange, f: RegistersFilters = {}): Promise<Omit<RegistersReportResponse, 'meta'>> {
  const { start, endExclusive: end } = localRangeToUtc(range, shop.timezone);
  const threshold = shop.varianceThresholdMinor;
  const who = (col: Prisma.Sql) =>
    Prisma.sql`(SELECT u."name" FROM "users" u WHERE u."id" = ${col}), (SELECT m."status"::text FROM "memberships" m WHERE m."shopId" = ${shop.id} AND m."userId" = ${col})`;
  const where = Prisma.sql`rs."shopId" = ${shop.id} AND rs."status" = 'CLOSED' AND rs."closedAt" >= ${utc(start)} AND rs."closedAt" < ${utc(end)}${andEq(
    Prisma.sql`rs."registerId"`,
    f.registerId,
  )}${andEq(Prisma.sql`rs."closedByUserId"`, f.closerUserId)}`;
  const rows = await db.rows<SessionSql>(Prisma.sql`
    SELECT rs."id" AS "sessionId", rs."registerId", r."name" AS "registerName", rs."number",
           rs."openedByUserId" AS "openedById", o.name AS "openedByName", o.status AS "openedByStatus", rs."openedAt",
           rs."closedByUserId" AS "closedById", cl.name AS "closedByName", cl.status AS "closedByStatus", rs."closedAt",
           to_char(${localDateOf(Prisma.sql`rs."closedAt"`, shop.timezone)}, 'YYYY-MM-DD') AS "closedDate",
           rs."expectedCashMinor" AS "expected", rs."countedCashMinor" AS "counted", rs."overShortMinor" AS "overShort",
           rs."openingVarianceMinor" AS "openingVariance", rs."closeNote",
           (SELECT count(*) FROM "register_session_notes" n WHERE n."shopId" = rs."shopId" AND n."sessionId" = rs."id")::bigint AS "notes",
           (rs."zReport"->'card'->>'differenceMinor')::int AS "cardDiff",
           count(*) OVER ()::bigint AS "tSessions",
           coalesce(sum(GREATEST(rs."overShortMinor", 0)) OVER (), 0)::bigint AS "tOver",
           coalesce(sum(LEAST(rs."overShortMinor", 0)) OVER (), 0)::bigint AS "tShort",
           coalesce(sum(rs."overShortMinor") OVER (), 0)::bigint AS "tNet",
           (count(*) FILTER (WHERE abs(rs."overShortMinor") > ${threshold}) OVER ())::bigint AS "tBeyond"
      FROM "register_sessions" rs
      JOIN "registers" r ON r."shopId" = rs."shopId" AND r."id" = rs."registerId"
      CROSS JOIN LATERAL (SELECT ${who(Prisma.sql`rs."openedByUserId"`)}) AS o(name, status)
      CROSS JOIN LATERAL (SELECT ${who(Prisma.sql`rs."closedByUserId"`)}) AS cl(name, status)
     WHERE ${where}
     ORDER BY rs."closedAt" DESC, rs."id" DESC`);
  const closers = await db.rows<{ uid: string; name: string | null; status: string | null; sessions: bigint; net: bigint | null; beyond: bigint }>(Prisma.sql`
    SELECT rs."closedByUserId" AS "uid", min(cl.name) AS "name", min(cl.status) AS "status", count(*)::bigint AS "sessions",
           coalesce(sum(rs."overShortMinor"), 0)::bigint AS "net", count(*) FILTER (WHERE abs(rs."overShortMinor") > ${threshold})::bigint AS "beyond"
      FROM "register_sessions" rs
      CROSS JOIN LATERAL (SELECT ${who(Prisma.sql`rs."closedByUserId"`)}) AS cl(name, status)
     WHERE ${where}
     GROUP BY rs."closedByUserId"
     ORDER BY 4 DESC, 2`);
  const open = await db.rows<{ sessionId: string; registerName: string; openedAt: Date; uid: string; name: string | null; status: string | null }>(Prisma.sql`
    SELECT rs."id" AS "sessionId", r."name" AS "registerName", rs."openedAt", rs."openedByUserId" AS "uid", o.name AS "name", o.status AS "status"
      FROM "register_sessions" rs
      JOIN "registers" r ON r."shopId" = rs."shopId" AND r."id" = rs."registerId"
      CROSS JOIN LATERAL (SELECT ${who(Prisma.sql`rs."openedByUserId"`)}) AS o(name, status)
     WHERE rs."shopId" = ${shop.id} AND rs."status" = 'OPEN'${andEq(Prisma.sql`rs."registerId"`, f.registerId)}
     ORDER BY rs."openedAt"`);
  const first = rows[0];
  return {
    thresholdMinor: threshold,
    totals: { sessions: num(first?.tSessions), overMinor: num(first?.tOver), shortMinor: num(first?.tShort), netMinor: num(first?.tNet), beyondThreshold: num(first?.tBeyond) },
    byCloser: closers.map((c) => ({ person: person(c.uid, c.name, c.status), sessions: num(c.sessions), netMinor: num(c.net), beyondThreshold: num(c.beyond) })),
    openSessions: open.map((s) => ({ sessionId: s.sessionId, registerName: s.registerName, openedAt: s.openedAt.toISOString(), openedBy: person(s.uid, s.name, s.status) })),
    rows: rows.map(
      (r): RegisterSessionReportRow => ({
        sessionId: r.sessionId,
        registerId: r.registerId,
        registerName: r.registerName,
        number: num(r.number),
        openedBy: person(r.openedById, r.openedByName, r.openedByStatus),
        openedAt: r.openedAt.toISOString(),
        closedBy: r.closedById ? person(r.closedById, r.closedByName, r.closedByStatus) : null,
        closedAt: r.closedAt ? r.closedAt.toISOString() : null,
        closedDate: r.closedDate,
        expectedCashMinor: r.expected,
        countedCashMinor: r.counted,
        overShortMinor: r.overShort,
        beyondThreshold: r.overShort !== null && Math.abs(r.overShort) > threshold,
        openingVarianceMinor: r.openingVariance,
        closeNote: r.closeNote,
        notesCount: num(r.notes),
        cardTerminalDifferenceMinor: r.cardDiff,
      }),
    ),
  };
}

/** Dashboard "Cash variance, last 7 days" (§P1): same rule as the report totals. One statement. */
export async function registerVarianceTotals(db: ReportDb, shop: ReportShop, range: LocalRange): Promise<{ sessions: number; netMinor: number; beyondThreshold: number; thresholdMinor: number }> {
  const { start, endExclusive: end } = localRangeToUtc(range, shop.timezone);
  const [r] = await db.rows<{ sessions: bigint; net: bigint | null; beyond: bigint }>(Prisma.sql`
    SELECT count(*)::bigint AS "sessions", coalesce(sum(rs."overShortMinor"), 0)::bigint AS "net",
           count(*) FILTER (WHERE abs(rs."overShortMinor") > ${shop.varianceThresholdMinor})::bigint AS "beyond"
      FROM "register_sessions" rs
     WHERE rs."shopId" = ${shop.id} AND rs."status" = 'CLOSED' AND rs."closedAt" >= ${utc(start)} AND rs."closedAt" < ${utc(end)}`);
  return { sessions: num(r?.sessions), netMinor: num(r?.net), beyondThreshold: num(r?.beyond), thresholdMinor: shop.varianceThresholdMinor };
}
