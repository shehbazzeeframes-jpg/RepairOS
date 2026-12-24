/**
 * Sprint 4 inventory background jobs, shared by the API's daily Vercel Cron (`runDaily`) and the BullMQ worker's
 * `inventory` queue (story §9 LS3, C31–C33, ruling R2; SL2 integrity check).
 *
 * Low-stock digest, per shop, in ONE transaction (no automatic retry, so an email is never queued twice by a retry):
 *   1. lock the shop's `shop_inventory_settings` row (`FOR UPDATE`; the API cron and the worker serialise here);
 *   2. compute the low list (tracked, active, negative or ≤ reorder point; contracts `isLowStock`) with on-order
 *      quantities and the preferred supplier's name, and its `lowStockDigestHash`;
 *   3. `digestDecision` (08:00 shop time hourly / ≥ 20 h catch-up, once per shop-local date, noise rule);
 *   4. queue one email per recipient (active Owners/Managers with `lowStockDigest` on; sign-up has no email
 *      verification step, so the address is not required to be verified);
 *   5. set the marker (`lastDigestLocalDate`, `lastDigestHash`, `lastDigestAt`) and commit.
 * The marker is written after the emails are queued, in the same transaction: a crash before the commit re-sends at
 * most once (next run), a crash after it sends nothing twice.
 */
import {
  AUDIT_ACTION_META,
  billingAccess,
  type BillingProviderName,
  type DigestDecision,
  digestDecision,
  isLowStock,
  lowStockDigestHash,
} from '@repairos/contracts';
import {
  loadBillingSnapshot,
  lowStockDigestShopIds,
  poCoverageByProduct,
  type PrismaClient,
  type ScopedTx,
  stockIntegrityCheck,
  tenantDb,
} from '@repairos/db';
import { type EmailMessage, lowStockDigestEmail, type LowStockDigestRow } from '@repairos/email';

export interface InventoryJobsLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface LowStockDigestDeps {
  /** The app-role client (RLS applies). */
  prisma: PrismaClient;
  /** Web app URL without a trailing slash (links in the email). */
  appUrl: string;
  /**
   * Queues (or, in sync mode, sends) one email; must throw on failure so the shop's transaction rolls back and the
   * marker stays unset. `dedupeKey` is stable per shop, local date and recipient (no `:`, so it is a valid BullMQ job id).
   */
  enqueue: (message: EmailMessage, meta: { shopId: string; dedupeKey: string }) => Promise<void>;
  logger?: InventoryJobsLogger;
  /** BILLING_PROVIDER (`none` = every shop complimentary, never read-only). Default `fake`. */
  billingProvider?: BillingProviderName;
}

export type DigestMode = 'hourly' | 'catchup';
type SkipReason =
  Extract<DigestDecision, { send: false }>['reason'] | 'disabled' | 'no_recipients' | 'read_only';

export type ShopDigestResult = { shopId: string; sent: true; localDate: string; recipients: number; products: number } | { shopId: string; sent: false; reason: SkipReason };

export interface LowStockDigestRunResult {
  shops: number;
  sent: number;
  emails: number;
  failed: number;
  skipped: Partial<Record<SkipReason, number>>;
}

interface LowRow extends LowStockDigestRow {
  productId: string;
}

interface SettingsRow {
  lowStockDigestEnabled: boolean;
  lastDigestLocalDate: string | null;
  lastDigestHash: string | null;
  lastDigestAt: Date | null;
}

/** "Wednesday, December 23, 2026" / "Wednesday 23 December 2026", in the shop's locale and time zone. */
export function digestDateText(now: Date, locale: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(now);
  } catch {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(now);
  }
}

/**
 * The shop's low list (LS3 sections): tracked, active, and negative or at/below the reorder point. No cost columns are
 * read. On-hand is the primary location's level and on order is the shared rule (`poCoverageByProduct`, open POs),
 * the same numbers the Inventory low-stock list shows (review S4-8). Sorted: negative first (most negative first), then
 * low by name.
 */
export async function lowStockRows(tx: ScopedTx, shopId: string): Promise<{ negative: LowRow[]; low: LowRow[] }> {
  const found = await tx.$queryRaw<{ productId: string; name: string; sku: string; reorderPoint: number | null; onHand: number; supplierName: string | null }[]>`
    SELECT p."id" AS "productId", p."name", p."sku", p."reorderPoint",
           COALESCE(l."onHand", 0)::int AS "onHand",
           s."name" AS "supplierName"
      FROM "products" p
      LEFT JOIN "stock_levels" l
             ON l."shopId" = p."shopId" AND l."productId" = p."id"
            AND l."locationId" = (SELECT "id" FROM "locations" WHERE "shopId" = p."shopId" AND "isPrimary" ORDER BY "createdAt" LIMIT 1)
      LEFT JOIN "suppliers" s ON s."shopId" = p."shopId" AND s."id" = p."preferredSupplierId"
     WHERE p."shopId" = ${shopId} AND p."trackStock" AND p."archivedAt" IS NULL
       AND (COALESCE(l."onHand", 0) < 0 OR (p."reorderPoint" IS NOT NULL AND COALESCE(l."onHand", 0) <= p."reorderPoint"))`;
  const coverage = await poCoverageByProduct(
    tx,
    found.map((r) => r.productId),
  );
  const rows = found.map((r) => ({ ...r, onOrder: coverage.get(r.productId)?.onOrder ?? 0 }));
  const low: LowRow[] = [];
  const negative: LowRow[] = [];
  const byName = (a: LowRow, b: LowRow) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.sku.localeCompare(b.sku);
  for (const r of rows) {
    const row: LowRow = { ...r, onHand: Number(r.onHand), onOrder: Number(r.onOrder), reorderPoint: r.reorderPoint === null ? null : Number(r.reorderPoint) };
    if (!isLowStock({ trackStock: true, onHand: row.onHand, reorderPoint: row.reorderPoint })) continue;
    (row.onHand < 0 ? negative : low).push(row);
  }
  negative.sort((a, b) => a.onHand - b.onHand || byName(a, b));
  low.sort(byName);
  return { negative, low };
}

/** One shop's digest (steps 1–5 above). Throws on a queueing failure (nothing is marked). */
export async function runLowStockDigestForShop(deps: LowStockDigestDeps, shopId: string, now: Date, mode: DigestMode): Promise<ShopDigestResult> {
  const db = tenantDb(deps.prisma, { shopId }, { retry: false });
  return db.tx(async (tx) => {
    const [settings] = await tx.$queryRaw<SettingsRow[]>`
      SELECT "lowStockDigestEnabled", to_char("lastDigestLocalDate", 'YYYY-MM-DD') AS "lastDigestLocalDate", "lastDigestHash", "lastDigestAt"
        FROM "shop_inventory_settings" WHERE "shopId" = ${shopId} FOR UPDATE`;
    if (!settings?.lowStockDigestEnabled) return { shopId, sent: false, reason: 'disabled' };
    const shop = await tx.shop.findFirst({ where: { id: shopId }, select: { name: true, timezone: true, locale: true } });
    if (!shop) return { shopId, sent: false, reason: 'disabled' };
    // Sprint 6 (B6.5): the digest stops while the shop is read-only (nobody can reorder anyway).
    const billing = await loadBillingSnapshot(tx, shopId);
    if (
      billing &&
      billingAccess(billing, now, { provider: deps.billingProvider ?? 'fake' }).mode === 'READ_ONLY'
    )
      return { shopId, sent: false, reason: 'read_only' };

    const { negative, low } = await lowStockRows(tx, shopId);
    const all = [...negative, ...low];
    const decision = digestDecision({
      now,
      timezone: shop.timezone,
      lastDigestLocalDate: settings.lastDigestLocalDate,
      lastDigestAt: settings.lastDigestAt,
      lastDigestHash: settings.lastDigestHash,
      currentHash: lowStockDigestHash(all),
      lowCount: all.length,
      mode,
    });
    if (!decision.send) return { shopId, sent: false, reason: decision.reason };

    const members = await tx.membership.findMany({
      where: { status: 'ACTIVE', role: { in: ['OWNER', 'MANAGER'] }, lowStockDigest: true },
      select: { userId: true },
    });
    const users = members.length
      ? await tx.user.findMany({ where: { id: { in: members.map((m) => m.userId) } }, select: { id: true, email: true }, orderBy: { id: 'asc' } })
      : [];
    if (!users.length) return { shopId, sent: false, reason: 'no_recipients' };

    const email = lowStockDigestEmail({
      shopName: shop.name,
      dateText: digestDateText(now, shop.locale, shop.timezone),
      negative: negative.map(({ productId: _id, ...r }) => r),
      low: low.map(({ productId: _id, ...r }) => r),
      appUrl: deps.appUrl,
    });
    for (const u of users) {
      await deps.enqueue({ to: u.email, ...email }, { shopId, dedupeKey: `low-stock-digest-${shopId}-${decision.localDate}-${u.id}` });
    }
    await tx.$executeRaw`
      UPDATE "shop_inventory_settings"
         SET "lastDigestLocalDate" = ${decision.localDate}::date, "lastDigestHash" = ${lowStockDigestHash(all)}, "lastDigestAt" = ${now.toISOString()}::timestamp
       WHERE "shopId" = ${shopId}`;
    return { shopId, sent: true, localDate: decision.localDate, recipients: users.length, products: all.length };
  });
}

/**
 * Every candidate shop (`app_low_stock_digest_shops`). One shop's failure is logged and counted; the others still run.
 * Logs carry ids and counts only (no addresses, names or product data).
 */
export async function runLowStockDigests(deps: LowStockDigestDeps, opts: { now?: Date; mode: DigestMode }): Promise<LowStockDigestRunResult> {
  const now = opts.now ?? new Date();
  const shopIds = await lowStockDigestShopIds(deps.prisma);
  const out: LowStockDigestRunResult = { shops: shopIds.length, sent: 0, emails: 0, failed: 0, skipped: {} };
  for (const shopId of shopIds) {
    try {
      const r = await runLowStockDigestForShop(deps, shopId, now, opts.mode);
      if (r.sent) {
        out.sent++;
        out.emails += r.recipients;
        deps.logger?.info({ shopId, localDate: r.localDate, recipients: r.recipients, products: r.products }, 'low-stock digest queued');
      } else {
        out.skipped[r.reason] = (out.skipped[r.reason] ?? 0) + 1;
      }
    } catch (err) {
      out.failed++;
      deps.logger?.error({ shopId, err: err instanceof Error ? err.message : String(err) }, 'low-stock digest failed');
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- integrity check

export interface StockIntegrityRunResult {
  mismatches: number;
  shops: number;
  /** New audit rows (a mismatch already audited with the same numbers is only logged again). */
  audited: number;
}

/**
 * SL2 nightly check: Σ movements must equal on-hand for every (shop, product, location). Each mismatch is logged at
 * error level with the `ALERT stock-integrity-mismatch` prefix (alert on it) and audited once per distinct
 * (product, onHand, ledger) as `stock.integrity_mismatch` by "System". Nothing is repaired automatically.
 */
export async function runStockIntegrityCheck(deps: { prisma: PrismaClient; logger?: InventoryJobsLogger }): Promise<StockIntegrityRunResult> {
  const problems = await stockIntegrityCheck(deps.prisma, null);
  const byShop = new Map<string, typeof problems>();
  for (const p of problems) {
    deps.logger?.error({ shopId: p.shopId, productId: p.productId, locationId: p.locationId, onHand: p.onHand, ledger: p.ledger }, 'ALERT stock-integrity-mismatch');
    byShop.set(p.shopId, [...(byShop.get(p.shopId) ?? []), p]);
  }
  let audited = 0;
  for (const [shopId, list] of byShop) {
    try {
      audited += await tenantDb(deps.prisma, { shopId }).tx(async (tx) => {
        let n = 0;
        for (const p of list) {
          const after = { locationId: p.locationId, onHand: p.onHand, ledger: p.ledger };
          const seen = await tx.auditLog.findFirst({ where: { action: 'stock.integrity_mismatch', entityId: p.productId, after: { equals: after } }, select: { id: true } });
          if (seen) continue;
          await tx.auditLog.create({
            data: {
              shopId,
              actorUserId: null,
              action: 'stock.integrity_mismatch',
              entityType: AUDIT_ACTION_META['stock.integrity_mismatch'].entityType,
              entityId: p.productId,
              after,
            },
          });
          n++;
        }
        return n;
      });
    } catch (err) {
      deps.logger?.error({ shopId, err: err instanceof Error ? err.message : String(err) }, 'stock integrity audit failed');
    }
  }
  return { mismatches: problems.length, shops: byShop.size, audited };
}
