import { Inject, Injectable } from '@nestjs/common';
import {
  barcodeVariants,
  CreateInventoryProductInput as CreateSchema,
  type CurrencyCode,
  formatPoNumber,
  formatTicketNumber,
  hasPermission,
  type InventoryProductListQuery,
  MOVEMENT_NOTES,
  normaliseModelKey,
  type ProductKind,
  type ProductLookupResponse,
  type ProductTicketUsageQuery,
  type ProductTicketUsageResponse,
  type SetAverageCostInput,
  type SkuSuggestionResponse,
  suggestSku,
  type TaxClass,
  UpdateInventoryProductInput as UpdateSchema,
} from '@repairos/contracts';
import { applyStockMovements, Prisma, type Product, type ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { changedFields, isUniqueViolation, writeAudit } from '../common/audit';
import { decodeKeyset, encodeKeyset } from '../common/cursor';
import { hasAnyRows } from '../common/has-any';
import { ApiException, apiError, forbidden, notFound, validationFailed } from '../common/errors';
import { pageOf, rankDevice, wordsFilter } from '../catalog/catalog-read';
import { PrismaService } from '../prisma/prisma.service';
import { poCoverageByProduct } from '../purchasing/po-read';
import { lockProducts } from '../repair/locks';
import { loadShopInfo, type ShopInfo } from '../repair/read';
import {
  bumpProductCatalogue,
  type CompatRow,
  lockProductCatalogue,
  onHandOf,
  type ProductDtoRow,
  productDetail,
  productDtos,
  ProductMissing,
  productRankGroup,
  productSearchText,
  writeCompatibleModels,
} from './inventory-read';
import { claimIdempotencyKey, finishIdempotencyKey, inventorySettings, rethrowStockRace } from './stock-write';

export type CreateProductData = ReturnType<typeof CreateSchema.parse>;
export type UpdateProductData = ReturnType<typeof UpdateSchema.parse>;

/** Sprint 3 body fields the catalog routes still accept (price list "Parts" editor), see the controller. */
export interface LegacyProductFields {
  /** Sprint 3 single compatible device → compatible model row 0 (`null` = clear; undefined = not sent). */
  compat?: CompatRow | null;
  /** Sprint 3 PATCH `cost`: a hand correction of the average cost, applied exactly like `setCost` (review S4-9). */
  cost?: { amountMinor: number; currency: string } | null;
  /** Required with `cost` (the controller refuses it otherwise); same rules as `SetAverageCostInput.note`. */
  costNote?: string;
}

const STALE = 'This record was changed by someone else. Reload and try again.';
const stale = () => new ApiException(409, 'STALE_RECORD', STALE);

/** `product.updated` before/after fields (contracts audit.ts; no free text besides the name, as in Sprint 3). */
const PRODUCT_AUDIT_FIELDS = [
  'name',
  'sku',
  'kind',
  'priceMinor',
  'taxClass',
  'barcode',
  'categoryId',
  'trackStock',
  'reorderPoint',
  'reorderQty',
  'preferredSupplierId',
  'warrantyDays',
] as const;


/** Products / catalogue (story §1, §5 lookup, spec G7 "Used on tickets"). */
@Injectable()
export class ProductsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private opts(actor: Actor, currency: CurrencyCode) {
    return { currency, canViewCost: hasPermission(actor.role, 'inventory.view_cost') };
  }

  async detail(tx: ScopedTx, actor: Actor, id: string, currency?: CurrencyCode) {
    const c = currency ?? (await loadShopInfo(tx)).currency;
    try {
      return await productDetail(tx, id, this.opts(actor, c));
    } catch (e) {
      if (e instanceof ProductMissing) throw notFound();
      throw e;
    }
  }

  // ---------- Reads ----------

  async list(actor: Actor, q: InventoryProductListQuery): Promise<{ items: (ProductDtoRow & { rankGroup: string; isSuggested: boolean })[]; nextCursor: string | null; hasAny?: boolean }> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const device = await rankDevice(tx, q.deviceId);
      const where: Prisma.Sql[] = [Prisma.sql`p."shopId" = ${actor.shopId}`];
      if (q.archived === 'active') where.push(Prisma.sql`p."archivedAt" IS NULL`);
      if (q.archived === 'archived') where.push(Prisma.sql`p."archivedAt" IS NOT NULL`);
      if (q.kind) where.push(Prisma.sql`p."kind"::text = ${q.kind}`);
      if (q.categoryId === 'none') where.push(Prisma.sql`p."categoryId" IS NULL`);
      else if (q.categoryId) where.push(Prisma.sql`p."categoryId" = ${q.categoryId}`);
      if (q.supplierId && hasPermission(actor.role, 'purchasing.manage')) where.push(Prisma.sql`p."preferredSupplierId" = ${q.supplierId}`);
      where.push(...wordsFilter(Prisma.sql`p."searchText"`, q.q));
      // Sprint 6 (screen spec §4.4 "Cost unknown" link): parts and accessories without a cost. Cost is not shown
      // without inventory.view_cost, but filtering by its absence reveals no amount.
      if (q.cost === 'missing') where.push(Prisma.sql`p."costMinor" IS NULL AND p."kind"::text IN ('PART', 'ACCESSORY')`);
      const onHand = Prisma.sql`COALESCE(sl."onHand", 0)`;
      switch (q.stock) {
        case 'untracked':
          where.push(Prisma.sql`NOT p."trackStock"`);
          break;
        case 'negative':
          where.push(Prisma.sql`p."trackStock" AND ${onHand} < 0`);
          break;
        case 'out':
          where.push(Prisma.sql`p."trackStock" AND ${onHand} = 0`);
          break;
        case 'low':
          where.push(Prisma.sql`p."trackStock" AND (${onHand} < 0 OR (p."reorderPoint" IS NOT NULL AND ${onHand} <= p."reorderPoint"))`);
          break;
        case 'in':
          where.push(Prisma.sql`p."trackStock" AND ${onHand} > 0 AND (p."reorderPoint" IS NULL OR ${onHand} > p."reorderPoint")`);
          break;
        default:
          break;
      }
      const from = Prisma.sql`"products" p
        LEFT JOIN "locations" loc ON loc."shopId" = p."shopId" AND loc."isPrimary"
        LEFT JOIN "stock_levels" sl ON sl."shopId" = p."shopId" AND sl."productId" = p."id" AND sl."locationId" = loc."id"`;
      const cond = Prisma.join(where, ' AND ');

      if (device) {
        // Part picker (TP1.1): ranked in memory over every compatible model; parts first, in stock first per rank.
        const rows = await tx.$queryRaw<(Product & { onHand: number })[]>`SELECT p.*, ${onHand}::int AS "onHand" FROM ${from} WHERE ${cond}`;
        const models = rows.length
          ? await tx.productCompatibleModel.findMany({ where: { productId: { in: rows.map((r) => r.id) } }, orderBy: [{ productId: 'asc' }, { position: 'asc' }] })
          : [];
        const modelsBy = new Map<string, CompatRow[]>();
        for (const m of models) modelsBy.set(m.productId, [...(modelsBy.get(m.productId) ?? []), { deviceType: m.deviceType as CompatRow['deviceType'], brand: m.brand, model: m.model }]);
        const order = ['EXACT_MODEL', 'BRAND', 'TYPE', 'ANY', 'OTHER_MODEL'];
        const qn = q.q?.toLowerCase();
        const ranked = rows
          .map((r) => ({ r, g: productRankGroup(modelsBy.get(r.id) ?? [], device, q.q) }))
          .filter((x): x is { r: Product & { onHand: number }; g: NonNullable<typeof x.g> } => x.g !== null)
          .sort((a, b) => {
            const g = order.indexOf(a.g) - order.indexOf(b.g);
            if (g !== 0) return g;
            const k = (a.r.kind === 'PART' ? 0 : 1) - (b.r.kind === 'PART' ? 0 : 1);
            if (k !== 0) return k;
            const inStock = (x: Product & { onHand: number }) => (x.trackStock && Number(x.onHand) > 0 ? 0 : 1);
            const s = inStock(a.r) - inStock(b.r);
            if (s !== 0) return s;
            if (qn) {
              const an = a.r.name.toLowerCase().includes(qn) ? 0 : 1;
              const bn = b.r.name.toLowerCase().includes(qn) ? 0 : 1;
              if (an !== bn) return an - bn;
            }
            return a.r.name.localeCompare(b.r.name) || a.r.id.localeCompare(b.r.id);
          });
        const page = pageOf(ranked, q.cursor, q.limit);
        const dtos = await productDtos(tx, page.items.map((x) => x.r), this.opts(actor, shop.currency));
        return { items: dtos.map((d, i) => ({ ...d, rankGroup: page.items[i]!.g, isSuggested: false })), nextCursor: page.nextCursor };
      }

      // Sprint 6 (P4.2): keyset paging for every sort (was OFFSET). Each sort ends in the unique id.
      type KeyRow = Product & { k_name: string; k_on_hand: number; k_last: Date | null };
      let orderBy: Prisma.Sql;
      let after: Prisma.Sql = Prisma.empty;
      let lateral: Prisma.Sql = Prisma.empty;
      let keyOf: (r: KeyRow) => (string | number | boolean | null)[];
      if (q.sort === 'on_hand') {
        orderBy = Prisma.sql`p."trackStock" DESC, ${onHand} ASC, lower(p."name"), p."id"`;
        const c = decodeKeyset(q.cursor, ['boolean', 'number', 'string', 'string']);
        if (c) {
          const [t, oh, n, id] = c as [boolean, number, string, string];
          after = Prisma.sql`AND (p."trackStock" < ${t} OR (p."trackStock" = ${t} AND (${onHand}, lower(p."name"), p."id") > (${oh}::int, ${n}, ${id})))`;
        }
        keyOf = (r) => [r.trackStock, Number(r.k_on_hand), r.k_name, r.id];
      } else if (q.sort === 'last_movement') {
        lateral = Prisma.sql`LEFT JOIN LATERAL (SELECT max(m."createdAt") AS "at" FROM "stock_movements" m WHERE m."shopId" = p."shopId" AND m."productId" = p."id") mv ON true`;
        orderBy = Prisma.sql`mv."at" DESC NULLS LAST, lower(p."name"), p."id"`;
        const c = decodeKeyset(q.cursor, ['date?', 'string', 'string']);
        if (c) {
          const [at, n, id] = c as [Date | null, string, string];
          after = at
            ? Prisma.sql`AND (mv."at" < ${at} OR (mv."at" = ${at} AND (lower(p."name"), p."id") > (${n}, ${id})) OR mv."at" IS NULL)`
            : Prisma.sql`AND mv."at" IS NULL AND (lower(p."name"), p."id") > (${n}, ${id})`;
        }
        keyOf = (r) => [r.k_last ? r.k_last.toISOString() : null, r.k_name, r.id];
      } else {
        orderBy = Prisma.sql`lower(p."name"), p."sku", p."id"`;
        const c = decodeKeyset(q.cursor, ['string', 'string', 'string']);
        if (c) after = Prisma.sql`AND (lower(p."name"), p."sku", p."id") > (${c[0] as string}, ${c[1] as string}, ${c[2] as string})`;
        keyOf = (r) => [r.k_name, r.sku, r.id];
      }
      const lastCol = q.sort === 'last_movement' ? Prisma.sql`mv."at"` : Prisma.sql`NULL::timestamp`;
      const rows = await tx.$queryRaw<KeyRow[]>`
        SELECT p.*, lower(p."name") AS "k_name", ${onHand}::int AS "k_on_hand", ${lastCol} AS "k_last"
          FROM ${from} ${lateral} WHERE ${cond} ${after} ORDER BY ${orderBy} LIMIT ${q.limit + 1}`;
      const more = rows.length > q.limit;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      const dtos = await productDtos(tx, page, this.opts(actor, shop.currency));
      return {
        items: dtos.map((d) => ({ ...d, rankGroup: 'ANY', isSuggested: false })),
        nextCursor: more && last ? encodeKeyset(keyOf(last)) : null,
        // Sprint 6 (G17): any product, archived included.
        hasAny: await hasAnyRows({ itemCount: page.length, cursor: q.cursor }, () => tx.product.findFirst({ select: { id: true } })),
      };
    });
  }

  async get(actor: Actor, id: string) {
    return this.db(actor).tx((tx) => this.detail(tx, actor, id));
  }

  async skuSuggestion(actor: Actor, kind: ProductKind): Promise<SkuSuggestionResponse> {
    return this.db(actor).tx(async (tx) => {
      const s = await inventorySettings(tx);
      return { sku: (await this.suggest(tx, s, kind)).sku };
    });
  }

  private async suggest(tx: ScopedTx, s: Awaited<ReturnType<typeof inventorySettings>>, kind: ProductKind) {
    const prefix = kind === 'ACCESSORY' ? s.skuPrefixAccessory : s.skuPrefixPart;
    const like = `${prefix.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const taken = await tx.$queryRaw<{ sku: string }[]>`
      SELECT lower("sku") AS "sku" FROM "products" WHERE "shopId" = app_current_shop_id() AND lower("sku") LIKE ${like}`;
    const set = new Set(taken.map((t) => t.sku));
    return suggestSku(prefix, s.nextSkuNumber, (x) => set.has(x));
  }

  /** BC1.2 / C25: barcode variants first, then the SKU, exact and case-insensitive; archived included. */
  async lookup(actor: Actor, code: string): Promise<ProductLookupResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const variants = barcodeVariants(code).map((v) => v.toLowerCase());
      if (variants.length === 0) return { product: null, matchedBy: null, isArchived: false };
      let matchedBy: 'barcode' | 'sku' = 'barcode';
      let rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "products" WHERE "shopId" = app_current_shop_id() AND lower("barcode") = ANY(${variants}::text[])
         ORDER BY array_position(${variants}::text[], lower("barcode")) LIMIT 1`;
      if (rows.length === 0) {
        matchedBy = 'sku';
        rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "products" WHERE "shopId" = app_current_shop_id() AND lower("sku") = ${variants[0]!} LIMIT 1`;
      }
      if (rows.length === 0) return { product: null, matchedBy: null, isArchived: false };
      const product = await this.detail(tx, actor, rows[0]!.id, shop.currency);
      const { openPurchaseOrderLines: _l, ...dto } = product;
      return { product: dto, matchedBy, isArchived: dto.archivedAt !== null };
    });
  }

  /** Spec G7 "Used on tickets": net quantity per ticket from TICKET_USE / TICKET_RETURN movements, newest first. */
  async tickets(actor: Actor, id: string, q: ProductTicketUsageQuery): Promise<ProductTicketUsageResponse> {
    if (!hasPermission(actor.role, 'tickets.view')) throw forbidden();
    return this.db(actor).tx(async (tx) => {
      const p = await tx.product.findFirst({ where: { id }, select: { id: true } });
      if (!p) throw notFound();
      const shop = await loadShopInfo(tx);
      // Sprint 6 (P4.2): keyset on (last movement DESC, ticketId DESC) instead of OFFSET.
      const c = decodeKeyset(q.cursor, ['date', 'string']) as [Date, string] | null;
      const having = c ? Prisma.sql`HAVING (max(m."createdAt") < ${c[0]} OR (max(m."createdAt") = ${c[0]} AND m."ticketId" < ${c[1]}))` : Prisma.empty;
      const rows = await tx.$queryRaw<{ ticketId: string; net: number; last: Date; number: number; statusName: string; category: string }[]>`
        SELECT m."ticketId", (-sum(m."quantity"))::int AS "net", max(m."createdAt") AS "last", t."number", s."name" AS "statusName", t."statusCategory" AS "category"
          FROM "stock_movements" m
          JOIN "tickets" t ON t."id" = m."ticketId" AND t."shopId" = m."shopId"
          JOIN "ticket_statuses" s ON s."id" = t."statusId" AND s."shopId" = t."shopId"
         WHERE m."shopId" = app_current_shop_id() AND m."productId" = ${id} AND m."ticketId" IS NOT NULL
           AND m."kind" IN ('TICKET_USE', 'TICKET_RETURN')
         GROUP BY m."ticketId", t."number", s."name", t."statusCategory"
         ${having}
         ORDER BY max(m."createdAt") DESC, m."ticketId" DESC
         LIMIT ${q.limit + 1}`;
      const more = rows.length > q.limit;
      return {
        items: rows.slice(0, q.limit).map((r) => ({
          ticket: { id: r.ticketId, numberLabel: formatTicketNumber(shop.prefix, Number(r.number)), statusName: r.statusName, closed: r.category === 'CLOSED' },
          netQuantity: Number(r.net),
          lastMovementAt: r.last.toISOString(),
        })),
        nextCursor: more && rows[q.limit - 1] ? encodeKeyset([rows[q.limit - 1]!.last.toISOString(), rows[q.limit - 1]!.ticketId]) : null,
      };
    });
  }

  // ---------- Writes ----------

  private checkCurrency(shop: ShopInfo, path: string, currency: string | undefined) {
    if (currency !== undefined && currency !== shop.currency) throw validationFailed([{ path: [path, 'currency'], message: `Use ${shop.currency}` }]);
  }

  private async checkSku(tx: ScopedTx, sku: string, exceptId?: string) {
    const taken = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "products" WHERE lower("sku") = lower(${sku}) AND "id" <> ${exceptId ?? ''} AND "shopId" = app_current_shop_id() LIMIT 1`;
    if (taken.length) throw apiError('PRODUCT_SKU_TAKEN', { sku });
  }

  private async checkBarcode(tx: ScopedTx, barcode: string | null | undefined, exceptId?: string) {
    if (!barcode) return;
    const taken = await tx.$queryRaw<{ id: string; name: string; sku: string }[]>`
      SELECT "id", "name", "sku" FROM "products" WHERE lower("barcode") = lower(${barcode}) AND "id" <> ${exceptId ?? ''} AND "shopId" = app_current_shop_id() LIMIT 1`;
    const o = taken[0];
    if (o) throw apiError('PRODUCT_BARCODE_TAKEN', { name: o.name, sku: o.sku }, undefined, { productId: o.id, name: o.name, sku: o.sku });
  }

  private async checkCategory(tx: ScopedTx, categoryId: string | null | undefined) {
    if (!categoryId) return;
    const c = await tx.productCategory.findFirst({ where: { id: categoryId }, select: { id: true } });
    if (!c) throw notFound('Category not found');
  }

  private async checkSupplier(tx: ScopedTx, actor: Actor, supplierId: string | null | undefined, changed: boolean) {
    if (!changed) return;
    if (!hasPermission(actor.role, 'purchasing.manage')) {
      throw new ApiException(403, 'FORBIDDEN', 'Only a manager can choose the preferred supplier.', [{ path: ['preferredSupplierId'], message: 'Needs purchasing.manage' }]);
    }
    if (!supplierId) return;
    const s = await tx.supplier.findFirst({ where: { id: supplierId }, select: { archivedAt: true } });
    if (!s) throw notFound('Supplier not found');
    if (s.archivedAt) throw apiError('SUPPLIER_ARCHIVED');
  }

  private mapUnique(err: unknown, sku: string | undefined): never {
    if (isUniqueViolation(err)) {
      const target = JSON.stringify((err as { meta?: unknown }).meta ?? '');
      if (target.includes('barcode')) throw apiError('PRODUCT_BARCODE_TAKEN', { name: 'another product', sku: '' }, 'Another product already uses this barcode.');
      throw apiError('PRODUCT_SKU_TAKEN', { sku: sku ?? '' });
    }
    throw err;
  }

  async create(actor: Actor, input: CreateProductData, legacy: LegacyProductFields, idempotencyKey: string | undefined, now = new Date()) {
    const canViewCost = hasPermission(actor.role, 'inventory.view_cost');
    if (input.cost && !canViewCost) throw new ApiException(403, 'FORBIDDEN', 'You can’t set the cost of a product.', [{ path: ['cost'], message: 'Needs inventory.view_cost' }]);
    // Review S4-9: opening stock needs tracking (the contract refuses it too; defence for service callers).
    if (input.openingStock && !input.trackStock) throw validationFailed([{ path: ['openingStock'], message: 'Turn on stock tracking to enter opening stock' }]);
    const key = input.openingStock ? idempotencyKey : undefined;
    return this.db(actor)
      .tx(async (tx) => {
        const prior = await claimIdempotencyKey(tx, actor, 'product.create', key);
        if (prior) return this.detail(tx, actor, prior);
        await lockProductCatalogue(tx, actor.shopId);
        const shop = await loadShopInfo(tx);
        this.checkCurrency(shop, 'price', input.price.currency);
        this.checkCurrency(shop, 'cost', input.cost?.currency);
        await this.checkCategory(tx, input.categoryId);
        await this.checkSupplier(tx, actor, input.preferredSupplierId, !!input.preferredSupplierId);
        await this.checkBarcode(tx, input.barcode);
        const settings = await inventorySettings(tx);
        let sku = input.sku;
        let skuNumber: number | null = null;
        if (sku) await this.checkSku(tx, sku);
        else {
          const s = await this.suggest(tx, settings, input.kind);
          sku = s.sku;
          skuNumber = s.nextNumber;
        }
        const models: CompatRow[] = legacy.compat ? [legacy.compat] : input.compatibleModels.map((m) => ({ deviceType: m.deviceType, brand: m.brand, model: m.model ?? null }));
        const first = models[0];
        const p = await tx.product.create({
          data: {
            shopId: actor.shopId,
            kind: input.kind,
            name: input.name,
            sku,
            barcode: input.barcode ?? null,
            categoryId: input.categoryId ?? null,
            costMinor: input.cost?.amountMinor ?? null,
            priceMinor: input.price.amountMinor,
            taxClass: input.taxClass,
            trackStock: input.trackStock,
            reorderPoint: input.reorderPoint ?? null,
            reorderQty: input.reorderQty ?? null,
            preferredSupplierId: input.preferredSupplierId ?? null,
            supplierSku: input.supplierSku ?? null,
            notes: input.notes ?? null,
            // Sprint 5 WA1.1 / E35: null = the shop default for parts and accessories.
            warrantyDays: input.warrantyDays ?? null,
            // Sprint 3 columns mirror model row 0 until Sprint 6 drops them (the Sprint 3 ranking reads them).
            deviceType: first?.deviceType ?? null,
            brand: first?.brand ?? null,
            model: first?.model ?? null,
            modelKey: normaliseModelKey(first?.model ?? null),
            createdByUserId: actor.userId,
            createdAt: now,
            searchText: productSearchText({ name: input.name, sku, barcode: input.barcode ?? null, supplierSku: input.supplierSku ?? null }, models),
          },
        });
        await writeCompatibleModels(tx, actor.shopId, p.id, models);
        let movementId: string | null = null;
        if (input.openingStock && input.trackStock) {
          const [m] = await applyStockMovements(tx, { shopId: actor.shopId, userId: actor.userId }, [
            { productId: p.id, kind: 'IMPORT', quantity: input.openingStock, unitCostMinor: input.cost?.amountMinor ?? null, note: 'Opening stock' },
          ]).catch(rethrowStockRace);
          movementId = m!.movementId;
        }
        await bumpProductCatalogue(tx);
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'product.created',
          entityId: p.id,
          after: {
            name: p.name,
            sku: p.sku,
            kind: p.kind,
            priceMinor: p.priceMinor,
            costMinor: p.costMinor,
            taxClass: p.taxClass,
            barcode: p.barcode,
            trackStock: p.trackStock,
            warrantyDays: p.warrantyDays,
            openingStock: input.openingStock ?? 0,
            ...(movementId ? { movementId } : {}),
          },
        });
        // Level 6b, last: the SKU counter moves past the suggested number.
        if (skuNumber !== null) {
          await tx.$executeRaw`
            UPDATE "shop_inventory_settings" SET "nextSkuNumber" = GREATEST("nextSkuNumber", ${skuNumber}), "updatedAt" = now() AT TIME ZONE 'UTC'
             WHERE "shopId" = app_current_shop_id()`;
        }
        await finishIdempotencyKey(tx, actor, 'product.create', key, p.id);
        return this.detail(tx, actor, p.id, shop.currency);
      })
      .catch((e: unknown) => this.mapUnique(e, input.sku));
  }

  async update(actor: Actor, id: string, input: UpdateProductData, legacy: LegacyProductFields) {
    const canViewCost = hasPermission(actor.role, 'inventory.view_cost');
    if (legacy.cost !== undefined && !canViewCost) throw new ApiException(403, 'FORBIDDEN', 'You can’t set the cost of a product.', [{ path: ['cost'], message: 'Needs inventory.view_cost' }]);
    return this.db(actor)
      .tx(async (tx) => {
        await lockProductCatalogue(tx, actor.shopId);
        await lockProducts(tx, [id]);
        const shop = await loadShopInfo(tx);
        const p = await tx.product.findFirst({ where: { id } });
        if (!p) throw notFound();
        if (p.archivedAt) throw apiError('PRODUCT_ARCHIVED');
        if (p.version !== input.version) throw stale();
        this.checkCurrency(shop, 'price', input.price?.currency);
        this.checkCurrency(shop, 'cost', legacy.cost?.currency);
        if (input.sku && input.sku.toLowerCase() !== p.sku.toLowerCase()) await this.checkSku(tx, input.sku, id);
        if (input.barcode !== undefined && (input.barcode ?? '').toLowerCase() !== (p.barcode ?? '').toLowerCase()) await this.checkBarcode(tx, input.barcode, id);
        if (input.categoryId !== undefined && input.categoryId !== p.categoryId) await this.checkCategory(tx, input.categoryId);
        await this.checkSupplier(tx, actor, input.preferredSupplierId, input.preferredSupplierId !== undefined && input.preferredSupplierId !== p.preferredSupplierId);

        let models: CompatRow[] | undefined;
        if (legacy.compat !== undefined) models = legacy.compat ? [legacy.compat] : [];
        else if (input.compatibleModels) models = input.compatibleModels.map((m) => ({ deviceType: m.deviceType, brand: m.brand, model: m.model ?? null }));
        const currentModels =
          models ??
          (await tx.productCompatibleModel.findMany({ where: { productId: id }, orderBy: { position: 'asc' } })).map((m) => ({
            deviceType: m.deviceType as CompatRow['deviceType'],
            brand: m.brand,
            model: m.model,
          }));
        const first = currentModels[0];
        const next = {
          name: input.name ?? p.name,
          sku: input.sku ?? p.sku,
          kind: input.kind ?? p.kind,
          priceMinor: input.price?.amountMinor ?? p.priceMinor,
          taxClass: input.taxClass ?? (p.taxClass as TaxClass),
          barcode: input.barcode === undefined ? p.barcode : input.barcode,
          categoryId: input.categoryId === undefined ? p.categoryId : input.categoryId,
          trackStock: input.trackStock ?? p.trackStock,
          reorderPoint: input.reorderPoint === undefined ? p.reorderPoint : input.reorderPoint,
          reorderQty: input.reorderQty === undefined ? p.reorderQty : input.reorderQty,
          preferredSupplierId: input.preferredSupplierId === undefined ? p.preferredSupplierId : input.preferredSupplierId,
          supplierSku: input.supplierSku === undefined ? p.supplierSku : input.supplierSku,
          notes: input.notes === undefined ? p.notes : input.notes,
          warrantyDays: input.warrantyDays === undefined ? p.warrantyDays : input.warrantyDays,
        };
        const updated = await tx.product.updateMany({
          where: { id, version: input.version },
          data: {
            ...next,
            ...(models
              ? {
                  deviceType: first?.deviceType ?? null,
                  brand: first?.brand ?? null,
                  model: first?.model ?? null,
                  modelKey: normaliseModelKey(first?.model ?? null),
                }
              : {}),
            version: { increment: 1 },
            searchText: productSearchText(next, currentModels),
          },
        });
        if (updated.count !== 1) throw stale();
        if (models) await writeCompatibleModels(tx, actor.shopId, id, models);

        // PD4.2 "Enter current stock" when tracking is switched on: a CORRECTION to that quantity (COUNT rows need a
        // stock take, stock_movements_count_check).
        let movementId: string | null = null;
        if (input.trackStock === true && !p.trackStock && input.currentStock !== undefined) {
          const current = (await onHandOf(tx, [id])).get(id) ?? 0;
          const delta = input.currentStock - current;
          if (delta !== 0) {
            const [m] = await applyStockMovements(tx, { shopId: actor.shopId, userId: actor.userId }, [
              { productId: id, kind: 'ADJUSTMENT', quantity: delta, reason: 'CORRECTION', note: MOVEMENT_NOTES.trackingOn },
            ]).catch(rethrowStockRace);
            movementId = m!.movementId;
          }
        }
        await bumpProductCatalogue(tx);
        const pick = (r: Record<string, unknown>) => Object.fromEntries(PRODUCT_AUDIT_FIELDS.map((k) => [k, r[k] ?? null]));
        const diff = changedFields(pick(p as unknown as Record<string, unknown>), pick(next as unknown as Record<string, unknown>));
        if (diff || models || movementId) {
          await writeAudit(tx, {
            shopId: actor.shopId,
            actorUserId: actor.userId,
            action: 'product.updated',
            entityId: id,
            before: diff?.before ?? {},
            after: { ...(diff?.after ?? {}), ...(models ? { compatibleModelCount: models.length } : {}), ...(movementId ? { movementId } : {}) },
          });
        }
        if (legacy.cost !== undefined) {
          // Review S4-9: the legacy cost goes through the same path as POST /:id/cost (note checked by the
          // controller, version already checked above, `product.cost_changed` audited; the catalogue is bumped).
          await this.applyCost(tx, actor, p, legacy.cost?.amountMinor ?? null, false);
        }
        return this.detail(tx, actor, id, shop.currency);
      })
      .catch((e: unknown) => this.mapUnique(e, input.sku));
  }

  /** §2.3.4: the average cost corrected by hand (note required, not stored in the audit payload); no movement. */
  async setCost(actor: Actor, id: string, input: SetAverageCostInput) {
    if (!hasPermission(actor.role, 'inventory.view_cost')) throw forbidden();
    return this.db(actor).tx(async (tx) => {
      await lockProductCatalogue(tx, actor.shopId);
      await lockProducts(tx, [id]);
      const shop = await loadShopInfo(tx);
      const p = await tx.product.findFirst({ where: { id } });
      if (!p) throw notFound();
      if (p.version !== input.version) throw stale();
      this.checkCurrency(shop, 'cost', input.cost?.currency);
      await this.applyCost(tx, actor, p, input.cost?.amountMinor ?? null, true);
      return this.detail(tx, actor, id, shop.currency);
    });
  }

  /**
   * The average-cost correction shared by POST /:id/cost and the legacy PATCH `cost` (caller holds the counter and
   * product locks and has checked the version). `bumpVersion` false: the PATCH already moved `version` once.
   */
  private async applyCost(tx: ScopedTx, actor: Actor, p: Pick<Product, 'id' | 'costMinor'>, cost: number | null, bumpVersion: boolean): Promise<void> {
    if (cost === p.costMinor) return;
    await tx.product.update({ where: { id: p.id }, data: { costMinor: cost, ...(bumpVersion ? { version: { increment: 1 } } : {}) } });
    if (bumpVersion) await bumpProductCatalogue(tx);
    await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'product.cost_changed', entityId: p.id, before: { costMinor: p.costMinor }, after: { costMinor: cost } });
  }

  async setArchived(actor: Actor, id: string, archived: boolean, version: number | undefined, now = new Date()) {
    return this.db(actor).tx(async (tx) => {
      await lockProductCatalogue(tx, actor.shopId);
      // Review S4-5: the product row (4f) before the open-PO check. A PO line add takes it FOR SHARE (po-locks
      // `shareProducts`), so it either committed before this lock (its line is seen below) or waits for the archive
      // and then sees the product archived.
      await lockProducts(tx, [id]);
      const shop = await loadShopInfo(tx);
      const p = await tx.product.findFirst({ where: { id } });
      if (!p) throw notFound();
      if (version !== undefined && p.version !== version) throw stale();
      if ((p.archivedAt !== null) !== archived) {
        if (archived) {
          // PD2.5: not while an open PO still expects it.
          const open = (await poCoverageByProduct(tx, [id])).get(id)?.firstOpenPo;
          if (open) throw apiError('PRODUCT_ON_OPEN_PO', { numberLabel: formatPoNumber(open.number) });
        }
        await tx.product.update({ where: { id }, data: { archivedAt: archived ? now : null, version: { increment: 1 } } });
        await bumpProductCatalogue(tx);
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: archived ? 'product.archived' : 'product.restored',
          entityId: id,
          before: { archivedAt: p.archivedAt?.toISOString() ?? null },
          after: { archivedAt: archived ? now.toISOString() : null },
        });
      }
      return this.detail(tx, actor, id, shop.currency);
    });
  }
}
