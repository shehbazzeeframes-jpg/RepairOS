import { Inject, Injectable } from '@nestjs/common';
import {
  type CancelStockCountInput,
  hasPermission,
  MAX_STOCK_COUNT_LINES,
  type StockCountConflictDetail,
  type StockCountDetail,
  type StockCountLine as StockCountLineDto,
  type StockCountListQuery,
  type StockCountListResponse,
  type StockCountScope,
  type StockCountStatus,
  type StockCountSummary,
  stockCountLabel,
} from '@repairos/contracts';
import { applyStockMovements, Prisma, type ScopedTx, type StockCount, type StockCountLine, type StockMove } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { isUniqueViolation, writeAudit } from '../common/audit';
import { ApiException, apiError, notFound, validationFailed } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { lockProducts, lockStockCount, lockStockCountLines } from '../repair/locks';
import { userRefs } from '../repair/read';
import { bumpProductCatalogue, lockProductCatalogue, onHandOf } from './inventory-read';
import { rethrowStockRace } from './stock-write';
import { hasAnyRows } from '../common/has-any';
import { decodeKeyset, encodeKeyset } from '../common/cursor';

type CreateData = ReturnType<typeof import('@repairos/contracts').CreateStockCountInput.parse>;
type SaveLineData = ReturnType<typeof import('@repairos/contracts').SaveStockCountLineInput.parse>;
type PostData = ReturnType<typeof import('@repairos/contracts').PostStockCountInput.parse>;

const STALE = 'This stock take was changed by someone else. Reload and try again.';

/** AD3 stock take (C24): count → review → post deltas from expected-at-count. Lock order: count → lines → products → levels. */
@Injectable()
export class StockCountsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private async conflict(tx: ScopedTx, code: 'STOCK_COUNT_OPEN' | 'STOCK_COUNT_NOT_OPEN', c: Pick<StockCount, 'id' | 'status' | 'postedByUserId'>): Promise<never> {
    const users = await userRefs(tx, [c.postedByUserId]);
    const postedByName = c.postedByUserId ? (users.get(c.postedByUserId)?.name ?? null) : null;
    const details: StockCountConflictDetail = { countId: c.id, status: c.status as StockCountStatus, postedByName };
    throw apiError(code, undefined, code === 'STOCK_COUNT_NOT_OPEN' && postedByName ? `This count was posted by ${postedByName}.` : undefined, details);
  }

  private async summaries(tx: ScopedTx, counts: StockCount[]): Promise<StockCountSummary[]> {
    if (counts.length === 0) return [];
    const ids = counts.map((c) => c.id);
    const stats = await tx.$queryRaw<{ countId: string; lines: number; counted: number }[]>`
      SELECT "countId", count(*)::int AS "lines", count("countedQty")::int AS "counted" FROM "stock_count_lines"
       WHERE "shopId" = app_current_shop_id() AND "countId" = ANY(${ids}::text[]) GROUP BY "countId"`;
    const statBy = new Map(stats.map((s) => [s.countId, s]));
    const users = await userRefs(tx, counts.flatMap((c) => [c.createdByUserId, c.postedByUserId]));
    return counts.map((c) => ({
      id: c.id,
      label: stockCountLabel(c),
      name: c.name,
      scope: c.scope as StockCountScope,
      categoryId: c.categoryId,
      status: c.status as StockCountStatus,
      lineCount: statBy.get(c.id)?.lines ?? 0,
      countedCount: statBy.get(c.id)?.counted ?? 0,
      createdBy: users.get(c.createdByUserId) ?? null,
      postedBy: c.postedByUserId ? (users.get(c.postedByUserId) ?? null) : null,
      postedAt: c.postedAt?.toISOString() ?? null,
      cancelledAt: c.cancelledAt?.toISOString() ?? null,
      version: c.version,
      createdAt: c.createdAt.toISOString(),
    }));
  }

  private async lineDtos(tx: ScopedTx, lines: StockCountLine[], canViewCost: boolean): Promise<StockCountLineDto[]> {
    if (lines.length === 0) return [];
    const ids = lines.map((l) => l.productId);
    const [products, onHand, users] = await Promise.all([
      tx.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, sku: true, barcode: true, archivedAt: true, costMinor: true, categoryId: true } }),
      onHandOf(tx, ids),
      userRefs(tx, lines.map((l) => l.countedByUserId)),
    ]);
    const cats = await tx.productCategory.findMany({ where: { id: { in: products.map((p) => p.categoryId).filter((x): x is string => !!x) } }, select: { id: true, name: true } });
    const catBy = new Map(cats.map((c) => [c.id, c.name]));
    const productBy = new Map(products.map((p) => [p.id, p]));
    return lines.map((l) => {
      const p = productBy.get(l.productId);
      const current = onHand.get(l.productId) ?? 0;
      const variance = l.countedQty !== null && l.expectedAtCount !== null ? l.countedQty - l.expectedAtCount : null;
      const cost = p?.costMinor ?? null;
      return {
        productId: l.productId,
        name: p?.name ?? '',
        sku: p?.sku ?? '',
        barcode: p?.barcode ?? null,
        category: p?.categoryId ? (catBy.get(p.categoryId) ?? null) : null,
        archived: !!p?.archivedAt,
        expectedAtCount: l.expectedAtCount,
        countedQty: l.countedQty,
        countedAt: l.countedAt?.toISOString() ?? null,
        countedBy: l.countedByUserId ? (users.get(l.countedByUserId) ?? null) : null,
        variance,
        ...(canViewCost ? { varianceValueMinor: variance === null || cost === null ? null : variance * cost } : {}),
        currentOnHand: current,
        changedSinceCount: l.expectedAtCount === null ? null : current - l.expectedAtCount,
      };
    });
  }

  private async detailOf(tx: ScopedTx, actor: Actor, id: string): Promise<StockCountDetail> {
    const c = await tx.stockCount.findFirst({ where: { id } });
    if (!c) throw notFound();
    const canViewCost = hasPermission(actor.role, 'inventory.view_cost');
    const [summary] = await this.summaries(tx, [c]);
    const lines = await this.lineDtos(tx, await tx.stockCountLine.findMany({ where: { countId: id } }), canViewCost);
    lines.sort((a, b) => (a.category ?? '').localeCompare(b.category ?? '') || a.name.localeCompare(b.name) || a.productId.localeCompare(b.productId));
    const counted = lines.filter((l) => l.countedQty !== null);
    const varianceValues = counted.map((l) => l.varianceValueMinor ?? 0);
    return {
      ...summary!,
      lines,
      totals: {
        counted: counted.length,
        uncounted: lines.length - counted.length,
        varianceUnits: counted.reduce((n, l) => n + (l.variance ?? 0), 0),
        ...(canViewCost ? { varianceValueMinor: varianceValues.reduce((n, v) => n + v, 0) } : {}),
      },
    };
  }

  async list(actor: Actor, q: StockCountListQuery): Promise<StockCountListResponse> {
    return this.db(actor).tx(async (tx) => {
      // Sprint 6 (P4.2): keyset paging on (createdAt DESC, id DESC) instead of OFFSET.
      const after = decodeKeyset(q.cursor, ['date', 'string']) as [Date, string] | null;
      const rows = await tx.stockCount.findMany({
        where: {
          ...(q.status ? { status: q.status } : {}),
          ...(after ? { OR: [{ createdAt: { lt: after[0] } }, { createdAt: after[0], id: { lt: after[1] } }] } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      });
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: await this.summaries(tx, page),
        nextCursor: rows.length > q.limit && last ? encodeKeyset([last.createdAt.toISOString(), last.id]) : null,
        hasAny: await hasAnyRows({ itemCount: page.length, cursor: q.cursor }, () => tx.stockCount.findFirst({ select: { id: true } })),
      };
    });
  }

  async get(actor: Actor, id: string): Promise<StockCountDetail> {
    return this.db(actor).tx((tx) => this.detailOf(tx, actor, id));
  }

  async create(actor: Actor, input: CreateData): Promise<StockCountDetail> {
    return this.db(actor)
      .tx(async (tx) => {
        const open = await tx.stockCount.findFirst({ where: { status: 'OPEN' } });
        if (open) await this.conflict(tx, 'STOCK_COUNT_OPEN', open);
        let productIds: string[];
        const onHand = Prisma.sql`COALESCE((SELECT l."onHand" FROM "stock_levels" l JOIN "locations" loc ON loc."id" = l."locationId" AND loc."isPrimary"
                                            WHERE l."shopId" = p."shopId" AND l."productId" = p."id"), 0)`;
        if (input.scope === 'SELECTED') {
          const ids = [...new Set(input.productIds ?? [])];
          const found = await tx.product.findMany({ where: { id: { in: ids } }, select: { id: true } });
          if (found.length !== ids.length) throw notFound('Product not found');
          productIds = ids;
        } else {
          if (input.scope === 'CATEGORY') {
            const cat = await tx.productCategory.findFirst({ where: { id: input.categoryId! }, select: { id: true } });
            if (!cat) throw notFound('Category not found');
          }
          const where: Prisma.Sql[] = [Prisma.sql`p."shopId" = app_current_shop_id()`, Prisma.sql`p."archivedAt" IS NULL`, Prisma.sql`p."trackStock"`];
          if (input.scope === 'CATEGORY') where.push(Prisma.sql`p."categoryId" = ${input.categoryId!}`);
          if (input.scope === 'LOW') where.push(Prisma.sql`(${onHand} < 0 OR (p."reorderPoint" IS NOT NULL AND ${onHand} <= p."reorderPoint"))`);
          const rows = await tx.$queryRaw<{ id: string }[]>`SELECT p."id" FROM "products" p WHERE ${Prisma.join(where, ' AND ')} LIMIT ${MAX_STOCK_COUNT_LINES + 1}`;
          productIds = rows.map((r) => r.id);
        }
        if (productIds.length > MAX_STOCK_COUNT_LINES) {
          throw validationFailed([{ path: ['scope'], message: `A count can hold up to ${MAX_STOCK_COUNT_LINES.toLocaleString('en-US')} products` }]);
        }
        const [counter] = await tx.$queryRaw<{ next: number }[]>`SELECT COALESCE(max("number"), 0)::int + 1 AS "next" FROM "stock_counts" WHERE "shopId" = app_current_shop_id()`;
        const c = await tx.stockCount.create({
          data: {
            shopId: actor.shopId,
            number: counter!.next,
            name: input.name ?? null,
            scope: input.scope,
            categoryId: input.scope === 'CATEGORY' ? input.categoryId! : null,
            createdByUserId: actor.userId,
          },
        });
        if (productIds.length) await tx.stockCountLine.createMany({ data: productIds.map((productId) => ({ shopId: actor.shopId, countId: c.id, productId })) });
        return this.detailOf(tx, actor, c.id);
      })
      .catch(async (e: unknown) => {
        if (!isUniqueViolation(e)) throw e;
        // Another count was opened (or numbered) at the same time.
        return this.db(actor).tx(async (tx) => {
          const open = await tx.stockCount.findFirst({ where: { status: 'OPEN' } });
          if (open) return this.conflict(tx, 'STOCK_COUNT_OPEN', open);
          throw apiError('CONFLICT');
        });
      });
  }

  private async lockedOpen(tx: ScopedTx, id: string): Promise<StockCount> {
    if (!(await lockStockCount(tx, id))) throw notFound();
    const c = (await tx.stockCount.findFirst({ where: { id } }))!;
    if (c.status !== 'OPEN') await this.conflict(tx, 'STOCK_COUNT_NOT_OPEN', c);
    return c;
  }

  /** Saves one line (counted quantity, or `add` for a scan); expected-at-count = on-hand now. Last write wins. */
  async saveLine(actor: Actor, id: string, productId: string, input: SaveLineData, now = new Date()): Promise<StockCountLineDto> {
    return this.db(actor).tx(async (tx) => {
      await this.lockedOpen(tx, id);
      const existing = await tx.$queryRaw<StockCountLine[]>`
        SELECT * FROM "stock_count_lines" WHERE "countId" = ${id} AND "productId" = ${productId} AND "shopId" = app_current_shop_id() FOR UPDATE`;
      let line = existing[0];
      if (!line) {
        const p = await tx.product.findFirst({ where: { id: productId }, select: { id: true } });
        if (!p) throw apiError('PRODUCT_NOT_FOUND');
        if ((await tx.stockCountLine.count({ where: { countId: id } })) >= MAX_STOCK_COUNT_LINES) {
          throw validationFailed([{ path: ['productId'], message: `A count can hold up to ${MAX_STOCK_COUNT_LINES.toLocaleString('en-US')} products` }]);
        }
        line = await tx.stockCountLine.create({ data: { shopId: actor.shopId, countId: id, productId } });
      }
      const counted = 'countedQty' in input ? input.countedQty : (line.countedQty ?? 0) + input.add;
      if (counted > 99_999) throw validationFailed([{ path: ['add'], message: 'Use 99,999 or less' }]);
      const expected = (await onHandOf(tx, [productId])).get(productId) ?? 0;
      const saved = await tx.stockCountLine.update({
        where: { id: line.id },
        data: { countedQty: counted, expectedAtCount: expected, countedAt: now, countedByUserId: actor.userId },
      });
      const [dto] = await this.lineDtos(tx, [saved], hasPermission(actor.role, 'inventory.view_cost'));
      return dto!;
    });
  }

  /** C24: one COUNT per line with counted − expectedAtCount ≠ 0; uncounted lines skipped unless set to 0. */
  async post(actor: Actor, id: string, input: PostData, now = new Date()): Promise<StockCountDetail> {
    return this.db(actor).tx(async (tx) => {
      // Level 1b first: posting may turn tracking on (a catalogue write, bumps the `products` counter).
      await lockProductCatalogue(tx, actor.shopId);
      const c = await this.lockedOpen(tx, id);
      if (c.version !== input.version) throw new ApiException(409, 'STALE_RECORD', STALE);
      await lockStockCountLines(tx, id);
      const lines = await tx.stockCountLine.findMany({ where: { countId: id } });
      const ids = lines.map((l) => l.productId);
      await lockProducts(tx, ids);
      const products = await tx.product.findMany({ where: { id: { in: ids } }, select: { id: true, trackStock: true } });
      const tracked = new Map(products.map((p) => [p.id, p.trackStock]));
      const onHand = await onHandOf(tx, ids);
      const moves: StockMove[] = [];
      const turnOn: string[] = [];
      let varianceUnits = 0;
      for (const l of lines) {
        let delta: number | null = null;
        if (l.countedQty !== null && l.expectedAtCount !== null) delta = l.countedQty - l.expectedAtCount;
        else if (input.setUncountedToZero) delta = -(onHand.get(l.productId) ?? 0);
        if (delta === null) continue;
        if (!tracked.get(l.productId)) turnOn.push(l.productId);
        if (delta === 0) continue;
        varianceUnits += delta;
        moves.push({ productId: l.productId, kind: 'COUNT', quantity: delta, stockCountId: id });
      }
      if (turnOn.length) {
        await tx.product.updateMany({ where: { id: { in: turnOn } }, data: { trackStock: true } });
        await bumpProductCatalogue(tx);
      }
      if (moves.length) await applyStockMovements(tx, { shopId: actor.shopId, userId: actor.userId }, moves).catch(rethrowStockRace);
      await tx.stockCount.update({
        where: { id },
        data: { status: 'POSTED', postedByUserId: actor.userId, postedAt: now, setUncountedToZero: input.setUncountedToZero, version: { increment: 1 } },
      });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'stock_count.posted',
        entityId: id,
        after: { lines: lines.length, movements: moves.length, varianceUnits, setUncountedToZero: input.setUncountedToZero },
      });
      return this.detailOf(tx, actor, id);
    });
  }

  async cancel(actor: Actor, id: string, input: CancelStockCountInput, now = new Date()): Promise<StockCountDetail> {
    return this.db(actor).tx(async (tx) => {
      const c = await this.lockedOpen(tx, id);
      if (c.version !== input.version) throw new ApiException(409, 'STALE_RECORD', STALE);
      await tx.stockCount.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: now, version: { increment: 1 } } });
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'stock_count.cancelled', entityId: id, before: { status: 'OPEN' }, after: { status: 'CANCELLED' } });
      return this.detailOf(tx, actor, id);
    });
  }
}
