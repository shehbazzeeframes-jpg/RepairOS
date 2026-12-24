import { Inject, Injectable } from '@nestjs/common';
import {
  buildSearchText,
  type CreateServiceInput,
  CreateServiceInput as CreateServiceSchema,
  hasPermission,
  normaliseModelKey,
  type Service as ServiceDto,
  type ServiceListQuery,
  type ServiceListResponse,
  type ServiceSuggestionsQuery,
  type TaxClass,
  UpdateServiceInput as UpdateServiceSchema,
} from '@repairos/contracts';
import { Prisma, type ScopedTx, type Service } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { changedFields, isUniqueViolation, writeAudit } from '../common/audit';
import { ApiException, apiError, notFound, validationFailed } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { loadShopInfo, type ShopInfo } from '../repair/read';
import {
  bumpPriceList,
  lockPriceList,
  pageOf,
  rankDevice,
  rankRows,
  serviceAppliesTo,
  serviceDtos,
  serviceSearchDto,
  wordsFilter,
} from './catalog-read';
import { hasAnyRows } from '../common/has-any';

export type CreateServiceData = ReturnType<typeof CreateServiceSchema.parse>;
export type UpdateServiceData = ReturnType<typeof UpdateServiceSchema.parse>;
export type { CreateServiceInput };

const STALE = 'This record was changed by someone else. Reload and try again.';

/** Service fields audited by `service.updated` (contracts audit.ts). */
const SERVICE_AUDIT_FIELDS = ['name', 'priceMinor', 'taxClass', 'taxRateId', 'deviceType', 'brand', 'model', 'code', 'warrantyDays', 'durationMinutes', 'issueCode'] as const;

/** Price list (story §1) and the minimal parts (§2.2). */
@Injectable()
export class CatalogService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  // ---------- Services: reads ----------

  async listServices(actor: Actor, q: ServiceListQuery): Promise<ServiceListResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const device = await rankDevice(tx, q.deviceId);
      const where: Prisma.Sql[] = [Prisma.sql`s."shopId" = ${actor.shopId}`];
      if (q.archived === 'active') where.push(Prisma.sql`s."archivedAt" IS NULL`);
      if (q.archived === 'archived') where.push(Prisma.sql`s."archivedAt" IS NOT NULL`);
      if (q.deviceType?.length) where.push(Prisma.sql`s."deviceType"::text = ANY(${q.deviceType}::text[])`);
      if (q.brand) where.push(Prisma.sql`lower(s."brand") = lower(${q.brand})`);
      if (q.model) where.push(Prisma.sql`s."modelKey" = ${normaliseModelKey(q.model)}`);
      if (q.issueCode) where.push(Prisma.sql`s."issueCode" = ${q.issueCode}`);
      where.push(...wordsFilter(Prisma.sql`s."searchText"`, q.q));
      const rows = await tx.$queryRaw<Service[]>`SELECT s.* FROM "services" s WHERE ${Prisma.join(where, ' AND ')}`;
      const ranked = rankRows(rows, device, q.q);
      const page = pageOf(ranked, q.cursor, q.limit);
      const counts = await this.partCounts(tx, page.items.map((r) => r.id));
      return {
        items: page.items.map((s) =>
          serviceSearchDto(s, { currency: shop.currency, pricesIncludeTax: shop.pricesIncludeTax, partCount: counts.get(s.id) ?? 0, isSuggested: false }),
        ),
        nextCursor: page.nextCursor,
        // Sprint 6 (G17): any service, archived included.
        hasAny: await hasAnyRows({ itemCount: page.items.length, cursor: q.cursor }, () => tx.service.findFirst({ select: { id: true } })),
      };
    });
  }

  /** PL2.3: active services linked to one of the issues that apply to the device, best group first (max 10). */
  async suggestions(actor: Actor, q: ServiceSuggestionsQuery): Promise<ServiceListResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const device = q.deviceId ? await rankDevice(tx, q.deviceId) : q.deviceType ? { type: q.deviceType, brand: q.brand ?? '', model: q.model ?? '' } : null;
      if (!q.issueCode?.length) return { items: [], nextCursor: null };
      const rows = await tx.service.findMany({ where: { archivedAt: null, issueCode: { in: q.issueCode } } });
      const ranked = rankRows(rows, device, undefined).filter((r) => r.rankGroup !== 'OTHER_MODEL').slice(0, 10);
      const counts = await this.partCounts(tx, ranked.map((r) => r.id));
      return {
        items: ranked.map((s) =>
          serviceSearchDto(s, { currency: shop.currency, pricesIncludeTax: shop.pricesIncludeTax, partCount: counts.get(s.id) ?? 0, isSuggested: true }),
        ),
        nextCursor: null,
      };
    });
  }

  private async partCounts(tx: ScopedTx, ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await tx.servicePart.groupBy({ by: ['serviceId'], where: { serviceId: { in: ids } }, _count: { _all: true } });
    return new Map(rows.map((r) => [r.serviceId, r._count._all]));
  }

  async getService(actor: Actor, id: string): Promise<ServiceDto> {
    return this.db(actor).tx(async (tx) => this.serviceDto(tx, actor, await loadShopInfo(tx), id));
  }

  private async serviceDto(tx: ScopedTx, actor: Actor, shop: ShopInfo, id: string): Promise<ServiceDto> {
    const row = await tx.service.findFirst({ where: { id } });
    if (!row) throw notFound();
    const [dto] = await serviceDtos(tx, [row], {
      currency: shop.currency,
      pricesIncludeTax: shop.pricesIncludeTax,
      canManage: hasPermission(actor.role, 'pricelist.manage'),
    });
    return dto!;
  }

  // ---------- Services: writes ----------

  private checkCurrency(shop: ShopInfo, path: string, currency: string | undefined) {
    if (currency !== undefined && currency !== shop.currency) throw validationFailed([{ path: [path, 'currency'], message: `Use ${shop.currency}` }]);
  }

  /** Override rate: an active rate of this shop that applies to the class (400 at `taxRateId`). */
  private async checkRate(tx: ScopedTx, taxClass: TaxClass, rateId: string | null | undefined) {
    if (!rateId) return;
    if (taxClass === 'EXEMPT') throw validationFailed([{ path: ['taxRateId'], message: 'Exempt services have no tax rate' }]);
    const rate = await tx.taxRate.findFirst({ where: { id: rateId, archivedAt: null } });
    if (!rate) throw validationFailed([{ path: ['taxRateId'], message: 'Choose an active tax rate' }]);
    const applies = rate.appliesTo === 'all' || (taxClass === 'GOODS' ? rate.appliesTo === 'goods' : rate.appliesTo === 'services');
    if (!applies) throw validationFailed([{ path: ['taxRateId'], message: 'This rate does not apply to this tax class' }]);
  }

  private async checkParts(tx: ScopedTx, parts: { productId: string }[]) {
    if (parts.length === 0) return;
    const found = await tx.product.findMany({ where: { id: { in: parts.map((p) => p.productId) } }, select: { id: true, archivedAt: true } });
    const by = new Map(found.map((p) => [p.id, p]));
    const issues = parts.flatMap((p, i) => {
      const f = by.get(p.productId);
      if (!f) return [{ path: ['parts', i, 'productId'], message: 'Part not found' }];
      if (f.archivedAt) return [{ path: ['parts', i, 'productId'], message: 'This part is archived' }];
      return [];
    });
    if (issues.length) throw validationFailed(issues);
  }

  /** 409 SERVICE_DUPLICATE / SERVICE_CODE_TAKEN against ACTIVE services (codes: any service). */
  private async checkServiceUnique(
    tx: ScopedTx,
    v: { name: string; deviceType: string | null; brand: string | null; model: string | null; code: string | null },
    exceptId?: string,
  ) {
    const modelKey = normaliseModelKey(v.model);
    const twins = await tx.$queryRaw<{ id: string; deviceType: string | null; brand: string | null; model: string | null }[]>`
      SELECT "id", "deviceType"::text AS "deviceType", "brand", "model" FROM "services" WHERE "archivedAt" IS NULL AND lower("name") = lower(${v.name})
        AND "deviceType" IS NOT DISTINCT FROM ${v.deviceType}::"DeviceType" AND lower("brand") IS NOT DISTINCT FROM lower(${v.brand}::text)
        AND "modelKey" IS NOT DISTINCT FROM ${modelKey}::text AND "id" <> ${exceptId ?? ''} AND "shopId" = app_current_shop_id() LIMIT 1`;
    if (twins.length) {
      throw new ApiException(409, 'SERVICE_DUPLICATE', `This service already exists for ${serviceAppliesTo(twins[0]!)}.`, [
        { path: ['name'], message: `Existing service: ${twins[0]!.id}` },
      ]);
    }
    if (v.code) {
      const taken = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "services" WHERE lower("code") = lower(${v.code}) AND "id" <> ${exceptId ?? ''} AND "shopId" = app_current_shop_id() LIMIT 1`;
      if (taken.length) throw apiError('SERVICE_CODE_TAKEN', { code: v.code });
    }
  }

  private mapUniqueViolation(err: unknown): never {
    if (isUniqueViolation(err)) throw apiError('CONFLICT', undefined, 'This service already exists or its code is taken.');
    throw err;
  }

  async createService(actor: Actor, input: CreateServiceData): Promise<ServiceDto> {
    return this.db(actor)
      .tx(async (tx) => {
        await lockPriceList(tx, actor.shopId);
        const shop = await loadShopInfo(tx);
        this.checkCurrency(shop, 'price', input.price.currency);
        await this.checkRate(tx, input.taxClass, input.taxRateId);
        await this.checkParts(tx, input.parts);
        await this.checkServiceUnique(tx, input);
        const s = await tx.service.create({
          data: {
            shopId: actor.shopId,
            code: input.code,
            name: input.name,
            deviceType: input.deviceType,
            brand: input.brand,
            model: input.model,
            modelKey: normaliseModelKey(input.model),
            issueCode: input.issueCode,
            priceMinor: input.price.amountMinor,
            taxClass: input.taxClass,
            taxRateId: input.taxRateId,
            durationMinutes: input.durationMinutes,
            warrantyDays: input.warrantyDays,
            notes: input.notes,
            createdByUserId: actor.userId,
            searchText: buildSearchText([input.name, input.code, input.brand, input.model]),
          },
        });
        await this.writeParts(tx, actor.shopId, s.id, input.parts);
        await bumpPriceList(tx);
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'service.created',
          entityId: s.id,
          after: { name: s.name, priceMinor: s.priceMinor, taxClass: s.taxClass },
        });
        return this.serviceDto(tx, actor, shop, s.id);
      })
      .catch((e: unknown) => this.mapUniqueViolation(e));
  }

  private async writeParts(tx: ScopedTx, shopId: string, serviceId: string, parts: { productId: string; quantity?: number; chargeMode?: 'INCLUDED' | 'SEPARATE' }[]) {
    await tx.servicePart.deleteMany({ where: { serviceId } });
    if (parts.length) {
      await tx.servicePart.createMany({
        data: parts.map((p, position) => ({ shopId, serviceId, productId: p.productId, quantity: p.quantity ?? 1, chargeMode: p.chargeMode ?? 'INCLUDED', position })),
      });
    }
  }

  async updateService(actor: Actor, id: string, input: UpdateServiceData): Promise<ServiceDto> {
    return this.db(actor)
      .tx(async (tx) => {
        await lockPriceList(tx, actor.shopId);
        const shop = await loadShopInfo(tx);
        const s = await tx.service.findFirst({ where: { id } });
        if (!s) throw notFound();
        if (s.archivedAt) throw apiError('SERVICE_ARCHIVED');
        if (s.version !== input.version) throw new ApiException(409, 'STALE_RECORD', STALE);
        this.checkCurrency(shop, 'price', input.price?.currency);
        const next = {
          code: input.code === undefined ? s.code : input.code,
          name: input.name ?? s.name,
          deviceType: input.deviceType === undefined ? s.deviceType : input.deviceType,
          brand: input.brand === undefined ? s.brand : input.brand,
          model: input.model === undefined ? s.model : input.model,
          issueCode: input.issueCode === undefined ? s.issueCode : input.issueCode,
          priceMinor: input.price?.amountMinor ?? s.priceMinor,
          taxClass: input.taxClass ?? (s.taxClass as TaxClass),
          taxRateId: input.taxRateId === undefined ? s.taxRateId : input.taxRateId,
          durationMinutes: input.durationMinutes === undefined ? s.durationMinutes : input.durationMinutes,
          warrantyDays: input.warrantyDays ?? s.warrantyDays,
          notes: input.notes === undefined ? s.notes : input.notes,
        };
        if (next.model && (!next.deviceType || !next.brand)) throw validationFailed([{ path: ['model'], message: 'Choose a device type and brand for a model' }]);
        if (next.taxClass === 'EXEMPT' && next.taxRateId) {
          if (input.taxRateId === undefined) next.taxRateId = null;
          else throw validationFailed([{ path: ['taxRateId'], message: 'Exempt services have no tax rate' }]);
        }
        if (input.taxRateId !== undefined || input.taxClass !== undefined) await this.checkRate(tx, next.taxClass, next.taxRateId);
        if (input.parts) await this.checkParts(tx, input.parts);
        await this.checkServiceUnique(tx, next, id);
        const updated = await tx.service.updateMany({
          where: { id, version: input.version },
          data: { ...next, modelKey: normaliseModelKey(next.model), version: { increment: 1 }, searchText: buildSearchText([next.name, next.code, next.brand, next.model]) },
        });
        if (updated.count !== 1) throw new ApiException(409, 'STALE_RECORD', STALE);
        if (input.parts) await this.writeParts(tx, actor.shopId, id, input.parts);
        await bumpPriceList(tx);
        const pick = (r: Record<string, unknown>) => Object.fromEntries(SERVICE_AUDIT_FIELDS.map((k) => [k, r[k] ?? null]));
        const diff = changedFields(pick(s as unknown as Record<string, unknown>), pick(next as unknown as Record<string, unknown>));
        if (diff || input.parts) {
          await writeAudit(tx, {
            shopId: actor.shopId,
            actorUserId: actor.userId,
            action: 'service.updated',
            entityId: id,
            before: diff?.before ?? {},
            after: { ...(diff?.after ?? {}), ...(input.parts ? { partCount: input.parts.length } : {}) },
          });
        }
        return this.serviceDto(tx, actor, shop, id);
      })
      .catch((e: unknown) => this.mapUniqueViolation(e));
  }

  async setServiceArchived(actor: Actor, id: string, archived: boolean, now = new Date()): Promise<ServiceDto> {
    return this.db(actor)
      .tx(async (tx) => {
        await lockPriceList(tx, actor.shopId);
        const shop = await loadShopInfo(tx);
        const s = await tx.service.findFirst({ where: { id } });
        if (!s) throw notFound();
        if ((s.archivedAt !== null) === archived) return this.serviceDto(tx, actor, shop, id);
        if (!archived) await this.checkServiceUnique(tx, { ...s, code: null }, id);
        await tx.service.update({ where: { id }, data: { archivedAt: archived ? now : null, version: { increment: 1 } } });
        await bumpPriceList(tx);
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: archived ? 'service.archived' : 'service.restored',
          entityId: id,
          before: { archivedAt: s.archivedAt?.toISOString() ?? null },
          after: { archivedAt: archived ? now.toISOString() : null },
        });
        return this.serviceDto(tx, actor, shop, id);
      })
      .catch((e: unknown) => this.mapUniqueViolation(e));
  }
  // Sprint 4 review S4-8: the Sprint 3 product list/get/create/update/archive moved to inventory/products.service.ts.
}
