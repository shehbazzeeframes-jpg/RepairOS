/**
 * Price list read helpers (Sprint 3 §1, §2.2): contract DTOs for services and parts, ranking for pickers, and the
 * price-list version counter. Everything runs in the caller's `tenantDb(...).tx` (RLS applies).
 */
import {
  appliesToLabel,
  type CurrencyCode,
  type IssueCode,
  matchesAllWords,
  normaliseModelKey,
  type Product as ProductDto,
  type ProductSearchResult,
  queryNamesModel,
  type Service as ServiceDto,
  type ServiceMatchGroup,
  SERVICE_MATCH_GROUP_ORDER,
  type ServiceSearchResult,
  serviceRankGroup,
  DEVICE_TYPE_LABELS,
  type DeviceType,
  type TaxClass,
} from '@repairos/contracts';
import { Prisma, type Product, type ScopedTx, type Service } from '@repairos/db';
import { notFound } from '../common/errors';

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

/** The counter row that versions the price list (import previews are computed against it). */
export const PRICELIST_COUNTER = 'pricelist';

/** Current price-list version (0 when nothing was ever written). */
export async function priceListVersion(tx: ScopedTx): Promise<number> {
  const row = await tx.shopCounter.findFirst({ where: { name: PRICELIST_COUNTER }, select: { value: true } });
  return row?.value ?? 0;
}

/**
 * Takes the price-list row lock (every service write and the import commit start with it, so price-list writes of a
 * shop are serialised; they take no other lock: lock order level 1b) and returns the version BEFORE the bump.
 */
export async function lockPriceList(tx: ScopedTx, shopId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO "shop_counters" ("id", "shopId", "name", "value") VALUES (gen_random_uuid()::text, ${shopId}, ${PRICELIST_COUNTER}, 0)
    ON CONFLICT ("shopId", "name") DO UPDATE SET "value" = "shop_counters"."value"
    RETURNING "value"`;
  return Number(rows[0]!.value);
}

export async function bumpPriceList(tx: ScopedTx): Promise<number> {
  const rows = await tx.$queryRaw<{ value: number }[]>`
    UPDATE "shop_counters" SET "value" = "value" + 1 WHERE "name" = ${PRICELIST_COUNTER} AND "shopId" = app_current_shop_id() RETURNING "value"`;
  return Number(rows[0]!.value);
}

export interface RankDevice {
  type: string;
  brand: string;
  model: string;
}

/** The device a picker ranks for (404 when it is not this shop's). */
export async function rankDevice(tx: ScopedTx, deviceId: string | undefined): Promise<RankDevice | null> {
  if (!deviceId) return null;
  const d = await tx.device.findFirst({ where: { id: deviceId }, select: { type: true, brand: true, model: true } });
  if (!d) throw notFound();
  return d;
}

/** LIKE pattern parts for a free-text query: every word must match searchText (spaced or compact). */
export function wordsFilter(column: Prisma.Sql, q: string | undefined): Prisma.Sql[] {
  if (!q) return [];
  const words = q
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  return words.map((w) => {
    const esc = w.replace(/[\\%_]/g, (c) => `\\${c}`);
    const compact = esc.replace(/[-_]/g, '');
    return Prisma.sql`(${column} LIKE ${`%${esc}%`} OR replace(replace(${column}, ' ', ''), '-', '') LIKE ${`%${compact}%`})`;
  });
}

const typeLabel = (t: string) => DEVICE_TYPE_LABELS[t as DeviceType] ?? t;

export function serviceAppliesTo(s: { deviceType: string | null; brand: string | null; model: string | null }): string {
  return appliesToLabel(s, typeLabel);
}

/** Rank rows for pickers (PL2.2): group order, then name match, then name. OTHER_MODEL only when the query names it. */
export function rankRows<T extends { name: string; deviceType: string | null; brand: string | null; model: string | null; modelKey: string | null; searchText: string }>(
  rows: T[],
  device: RankDevice | null,
  q: string | undefined,
): (T & { rankGroup: ServiceMatchGroup })[] {
  const groupIndex = (g: ServiceMatchGroup) => SERVICE_MATCH_GROUP_ORDER.indexOf(g);
  const qn = q?.toLowerCase();
  return rows
    .filter((r) => !q || matchesAllWords(r.searchText, q))
    .map((r) => ({ ...r, rankGroup: serviceRankGroup(r, device) }))
    .filter((r) => !device || r.rankGroup !== 'OTHER_MODEL' || (!!q && queryNamesModel(q, r.modelKey)))
    .sort((a, b) => {
      if (device) {
        const g = groupIndex(a.rankGroup) - groupIndex(b.rankGroup);
        if (g !== 0) return g;
      }
      if (qn) {
        const an = a.name.toLowerCase().includes(qn) ? 0 : 1;
        const bn = b.name.toLowerCase().includes(qn) ? 0 : 1;
        if (an !== bn) return an - bn;
      }
      return a.name.localeCompare(b.name) || serviceAppliesTo(a).localeCompare(serviceAppliesTo(b));
    });
}

/** Offset cursor (the picker list is ranked in memory: ≤ 5,000 services per shop, B10). */
export function pageOf<T>(rows: T[], cursor: string | undefined, limit: number): { items: T[]; nextCursor: string | null } {
  const offset = cursor ? Number(Buffer.from(cursor, 'base64url').toString('utf8')) : 0;
  const start = Number.isInteger(offset) && offset >= 0 ? offset : 0;
  const items = rows.slice(start, start + limit);
  const next = start + limit < rows.length ? Buffer.from(String(start + limit), 'utf8').toString('base64url') : null;
  return { items, nextCursor: next };
}

// ---------- Services ----------

export interface ServiceDtoOptions {
  currency: CurrencyCode;
  pricesIncludeTax: boolean;
  /** `pricelist.manage`: internal notes are shown. */
  canManage: boolean;
}

export async function serviceDtos(tx: ScopedTx, rows: Service[], o: ServiceDtoOptions): Promise<ServiceDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const rateIds = [...new Set(rows.map((r) => r.taxRateId).filter((x): x is string => !!x))];
  const [links, rates] = await Promise.all([
    tx.servicePart.findMany({ where: { serviceId: { in: ids } }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
    rateIds.length ? tx.taxRate.findMany({ where: { id: { in: rateIds } } }) : [],
  ]);
  const products = links.length ? await tx.product.findMany({ where: { id: { in: [...new Set(links.map((l) => l.productId))] } } }) : [];
  const productBy = new Map(products.map((p) => [p.id, p]));
  const rateBy = new Map(rates.map((r) => [r.id, r]));
  return rows.map((s) => {
    const rate = s.taxRateId ? rateBy.get(s.taxRateId) : undefined;
    return {
      id: s.id,
      code: s.code,
      name: s.name,
      deviceType: s.deviceType,
      brand: s.brand,
      model: s.model,
      issueCode: (s.issueCode as IssueCode | null) ?? null,
      priceMinor: s.priceMinor,
      currency: o.currency,
      priceIncludesTax: o.pricesIncludeTax,
      taxClass: s.taxClass as TaxClass,
      taxRate: rate ? { id: rate.id, name: rate.name, rateMilliPct: rate.rateMilliPct, archived: rate.archivedAt !== null } : null,
      taxRateFallback: !!rate && rate.archivedAt !== null,
      durationMinutes: s.durationMinutes,
      warrantyDays: s.warrantyDays,
      notes: o.canManage ? s.notes : null,
      parts: links
        .filter((l) => l.serviceId === s.id)
        .map((l) => {
          const p = productBy.get(l.productId)!;
          return {
            productId: l.productId,
            name: p.name,
            sku: p.sku,
            quantity: l.quantity,
            chargeMode: l.chargeMode,
            position: l.position,
            priceMinor: p.priceMinor,
            archived: p.archivedAt !== null,
          };
        }),
      archivedAt: isoOrNull(s.archivedAt),
      version: s.version,
      createdAt: iso(s.createdAt),
      updatedAt: iso(s.updatedAt),
    };
  });
}

export function serviceSearchDto(
  s: Service & { rankGroup: ServiceMatchGroup },
  o: { currency: CurrencyCode; pricesIncludeTax: boolean; partCount: number; isSuggested: boolean },
): ServiceSearchResult {
  return {
    id: s.id,
    code: s.code,
    name: s.name,
    deviceType: s.deviceType,
    brand: s.brand,
    model: s.model,
    issueCode: (s.issueCode as IssueCode | null) ?? null,
    priceMinor: s.priceMinor,
    currency: o.currency,
    priceIncludesTax: o.pricesIncludeTax,
    taxClass: s.taxClass as TaxClass,
    durationMinutes: s.durationMinutes,
    warrantyDays: s.warrantyDays,
    archivedAt: isoOrNull(s.archivedAt),
    rankGroup: s.rankGroup,
    isSuggested: o.isSuggested,
    appliesToLabel: serviceAppliesTo(s),
    partCount: o.partCount,
  };
}

// ---------- Parts ----------

/** `costMinor` is OMITTED (not null) without `inventory.view_cost`. */
export function productDto(p: Product, currency: CurrencyCode, canViewCost: boolean): ProductDto {
  return {
    id: p.id,
    kind: p.kind,
    name: p.name,
    sku: p.sku,
    priceMinor: p.priceMinor,
    currency,
    ...(canViewCost ? { costMinor: p.costMinor } : {}),
    taxClass: p.taxClass as TaxClass,
    deviceType: p.deviceType,
    brand: p.brand,
    model: p.model,
    stockTracked: false,
    archivedAt: isoOrNull(p.archivedAt),
    version: p.version,
    createdAt: iso(p.createdAt),
    updatedAt: iso(p.updatedAt),
  };
}

export function productSearchDto(p: Product & { rankGroup: ServiceMatchGroup }, currency: CurrencyCode, canViewCost: boolean): ProductSearchResult {
  return { ...productDto(p, currency, canViewCost), rankGroup: p.rankGroup, isSuggested: false };
}

export { normaliseModelKey };
