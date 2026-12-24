import { z } from 'zod';
import { CursorQuery, IdParam, IsoDateTime, OptionalQueryBoolean, RecordVersion, queryList } from './common';
import { DEVICE_TYPES } from './device-catalogue';
import { CurrencyCode } from './markets';
import { MinorAmount, WHOLE_UNIT_CURRENCIES, parseMajorAmount } from './money';
import { MAX_UNIT_PRICE_MINOR, TaxClass } from './tax-engine';
import { IssueCode } from './ticket-presets';
import { optionalText } from './validators';

/**
 * Price list: services catalogue and the minimal parts (`Product`) record (Sprint 3 story §1, §2.2; decisions B2, B5,
 * B7, B10, B11). Prices are stored as entered, in the shop's display mode (`pricesIncludeTax`) and never recalculated
 * (B7); ticket lines snapshot them (B8). Records of another shop are 404 NOT_FOUND.
 *
 * Read: `tickets.view` (services), `inventory.view` (parts; cost only with `inventory.view_cost`).
 * Write: `pricelist.manage` (services, CSV), `inventory.manage` (parts).
 */

const DeviceTypeEnum = z.enum(DEVICE_TYPES);

// ---------- Normalisation (pure) ----------

/** Lower-case, accents removed (NFKD), trimmed, inner whitespace collapsed. */
export function normaliseSearchText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Model match key (§1 edge cases): lower-case, unaccented, spaces, dashes and underscores removed.
 * "iPhone 13 " / "iphone13" / "IPHONE-13" → "iphone13". Empty → null.
 */
export function normaliseModelKey(model: string | null | undefined): string | null {
  if (!model) return null;
  const k = normaliseSearchText(model).replace(/[\s\-_]/g, '');
  return k || null;
}

/** The stored `searchText` for a service or part: normalised name, code/SKU, brand and model joined by spaces. */
export function buildSearchText(parts: readonly (string | null | undefined)[]): string {
  return parts
    .filter((p): p is string => !!p)
    .map(normaliseSearchText)
    .join(' ');
}

/** True when every query word appears in `searchText` (any order, PL2.1: "13 screen iphone"). */
export function matchesAllWords(searchText: string, q: string): boolean {
  const words = normaliseSearchText(q).split(' ').filter(Boolean);
  const hay = searchText.replace(/[\s\-_]/g, ' ');
  const compact = searchText.replace(/[\s\-_]/g, '');
  return words.every((w) => hay.includes(w) || compact.includes(w.replace(/[\-_]/g, '')));
}

// ---------- Shared inputs ----------

/**
 * A catalogue price in minor units: 0–100,000,000 (1,000,000 major), whole rupees for PKR. `currency` must be the
 * shop currency (API: 400 VALIDATION_FAILED at `[field, "currency"]`). Entered in the shop's display mode.
 */
export const PriceInput = z
  .object({ amountMinor: MinorAmount.max(MAX_UNIT_PRICE_MINOR, 'Use 1,000,000 or less'), currency: CurrencyCode })
  .strict()
  .refine((m) => !WHOLE_UNIT_CURRENCIES.includes(m.currency) || m.amountMinor % 100 === 0, {
    message: 'Use a whole amount',
    path: ['amountMinor'],
  });
export type PriceInput = z.infer<typeof PriceInput>;

/** "Applies to" fields. null = any. A model needs a type and a brand. */
const appliesToRule = (v: { deviceType?: string | null; brand?: string | null; model?: string | null }, ctx: z.RefinementCtx) => {
  if (v.model && (!v.deviceType || !v.brand)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['model'], message: 'Choose a device type and brand for a model' });
  }
};

/** "Any type" / "Phone" / "Phone · Apple" / "Phone · Apple iPhone 13". */
export function appliesToLabel(v: { deviceType: string | null; brand: string | null; model: string | null }, typeLabel?: (t: string) => string): string {
  if (!v.deviceType) return 'Any type';
  const type = typeLabel ? typeLabel(v.deviceType) : v.deviceType;
  if (!v.brand) return type;
  return v.model ? `${type} · ${v.brand} ${v.model}` : `${type} · ${v.brand}`;
}

// ---------- Parts (Product, B11) ----------

/** S3 creates PART only; Sprint 4 adds ACCESSORY records and stock columns without renames. */
export const ProductKind = z.enum(['PART', 'ACCESSORY']);
export type ProductKind = z.infer<typeof ProductKind>;

export const Sku = z
  .string()
  .trim()
  .min(1, 'Enter a SKU')
  .max(40, 'Use 40 characters or fewer')
  .regex(/^[A-Za-z0-9][A-Za-z0-9\-_./]*$/, 'Use letters, numbers and - _ . /');

/**
 * A part as returned to clients. `costMinor` is OMITTED (not null) unless the caller has `inventory.view_cost`.
 * `stockTracked` was always false in Sprint 3; Sprint 4 reports `products.trackStock`. Inventory screens use
 * `InventoryProduct` (inventory.ts); this shape stays for the Sprint 3 catalog routes until they move.
 */
export const Product = z.object({
  id: z.string(),
  kind: ProductKind,
  name: z.string(),
  sku: z.string(),
  priceMinor: z.number().int().min(0),
  currency: CurrencyCode,
  costMinor: z.number().int().min(0).nullable().optional(),
  taxClass: TaxClass,
  deviceType: DeviceTypeEnum.nullable(),
  brand: z.string().nullable(),
  model: z.string().nullable(),
  stockTracked: z.boolean(),
  archivedAt: IsoDateTime.nullable(),
  version: RecordVersion,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Product = z.infer<typeof Product>;

const productFields = {
  name: z.string().trim().min(1, 'Enter a name').max(120, 'Use 120 characters or fewer'),
  sku: Sku,
  price: PriceInput,
  /** Requires `inventory.view_cost` to set or see (403 FORBIDDEN otherwise). */
  cost: PriceInput.nullish(),
  taxClass: TaxClass.default('GOODS'),
  deviceType: DeviceTypeEnum.nullish(),
  brand: optionalText(40),
  model: optionalText(60),
};

/**
 * POST /api/products · permission `inventory.manage` (+ `inventory.view_cost` when `cost` is given) → 201 `Product`.
 * Kind is PART. Audits `product.created`. Errors: 400 VALIDATION_FAILED, 403 FORBIDDEN, 409 PRODUCT_SKU_TAKEN
 * (case-insensitive, archived parts included).
 */
export const CreateProductInput = z.object(productFields).strict().superRefine(appliesToRule);
export type CreateProductInput = z.input<typeof CreateProductInput>;

/**
 * PATCH /api/products/:id · permission `inventory.manage` (+ `inventory.view_cost` for `cost`) → 200 `Product`.
 * `version` required. Never changes existing ticket lines (B8). Audits `product.updated` (price/cost/tax class
 * before/after). Errors: 400, 403, 404, 409 STALE_RECORD, 409 PRODUCT_SKU_TAKEN, 409 PRODUCT_ARCHIVED.
 *
 * POST /api/products/:id/archive · POST /api/products/:id/restore · permission `inventory.manage`, no body
 * → 200 `Product`. Audits `product.archived` / `product.restored`. Archived parts are hidden from pickers, kept on
 * old lines and skipped when a service that links them is added. Errors: 404; restore → 409 PRODUCT_SKU_TAKEN.
 */
export const UpdateProductInput = z
  .object({
    version: RecordVersion,
    name: productFields.name.optional(),
    sku: Sku.optional(),
    price: PriceInput.optional(),
    cost: PriceInput.nullable().optional(),
    taxClass: TaxClass.optional(),
    deviceType: DeviceTypeEnum.nullable().optional(),
    brand: optionalText(40).optional(),
    model: optionalText(60).optional(),
  })
  .strict()
  .superRefine(appliesToRule);
export type UpdateProductInput = z.input<typeof UpdateProductInput>;

/**
 * GET /api/products?q&deviceId&archived&cursor&limit · permission `inventory.view` → 200 `ProductListResponse`.
 * `q` matches name/SKU/brand/model words (`matchesAllWords`); `deviceId` ranks compatible parts first (same groups as
 * services, `serviceRankGroup`; rows carry `rankGroup` + `isSuggested` like services). `archived=true` → archived only;
 * absent/false → active only. Response `ProductListResponse` (defined below the ranking groups).
 * GET /api/products/:id · permission `inventory.view` → 200 `Product`. 404 NOT_FOUND.
 */
export const ProductListQuery = z.object({
  q: z.string().trim().min(1).max(100).optional(),
  deviceId: IdParam.optional(),
  archived: OptionalQueryBoolean,
  cursor: CursorQuery,
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ProductListQuery = z.infer<typeof ProductListQuery>;


// ---------- Services ----------

export const ServiceCode = z
  .string()
  .trim()
  .min(1)
  .max(20, 'Use 20 characters or fewer')
  .regex(/^[A-Za-z0-9\-_.]+$/, 'Use letters, numbers and - _ .');

/** B5: linked parts are added as separate lines, "Included" at price 0 or "Charged separately" at their price. */
export const PartChargeMode = z.enum(['INCLUDED', 'SEPARATE']);
export type PartChargeMode = z.infer<typeof PartChargeMode>;
export const PART_CHARGE_MODE_LABELS: Record<PartChargeMode, string> = { INCLUDED: 'Included in price', SEPARATE: 'Charged separately' };

export const MAX_SERVICE_PARTS = 10;
export const DEFAULT_WARRANTY_DAYS = 90;

export const ServicePart = z.object({
  productId: z.string(),
  name: z.string(),
  sku: z.string(),
  quantity: z.number().int().min(1).max(99),
  chargeMode: PartChargeMode,
  position: z.number().int().min(0),
  /** The part's own current price (used for SEPARATE lines). */
  priceMinor: z.number().int().min(0),
  /** Archived parts are skipped when the service is added ("Part 'X' is archived and was not added"). */
  archived: z.boolean(),
});
export type ServicePart = z.infer<typeof ServicePart>;

/**
 * A service. `priceIncludesTax` = the shop's current `pricesIncludeTax` (label "incl. VAT" / "excl. tax").
 * `taxRate` = the override rate, or null for the class default. `taxRateFallback` = the override was archived and the
 * class default applies (warning badge in the list). `notes` (internal) is null for callers without
 * `pricelist.manage`.
 */
export const Service = z.object({
  id: z.string(),
  code: z.string().nullable(),
  name: z.string(),
  deviceType: DeviceTypeEnum.nullable(),
  brand: z.string().nullable(),
  model: z.string().nullable(),
  issueCode: IssueCode.nullable(),
  priceMinor: z.number().int().min(0),
  currency: CurrencyCode,
  priceIncludesTax: z.boolean(),
  taxClass: TaxClass,
  taxRate: z.object({ id: z.string(), name: z.string(), rateMilliPct: z.number().int(), archived: z.boolean() }).nullable(),
  taxRateFallback: z.boolean(),
  durationMinutes: z.number().int().nullable(),
  warrantyDays: z.number().int().min(0).max(730),
  notes: z.string().nullable(),
  parts: z.array(ServicePart),
  archivedAt: IsoDateTime.nullable(),
  version: RecordVersion,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Service = z.infer<typeof Service>;

const ServicePartInput = z
  .object({ productId: IdParam, quantity: z.number().int().min(1).max(99).default(1), chargeMode: PartChargeMode.default('INCLUDED') })
  .strict();

const ServicePartsInput = z
  .array(ServicePartInput)
  .max(MAX_SERVICE_PARTS, `Link up to ${MAX_SERVICE_PARTS} parts`)
  .refine((ps) => new Set(ps.map((p) => p.productId)).size === ps.length, 'Each part can be linked once');

const serviceFields = {
  code: ServiceCode.nullish().transform((v) => v ?? null),
  name: z.string().trim().min(1, 'Enter a name').max(80, 'Use 80 characters or fewer'),
  deviceType: DeviceTypeEnum.nullish().transform((v) => v ?? null),
  brand: optionalText(40),
  model: optionalText(60),
  price: PriceInput,
  taxClass: TaxClass.default('SERVICES'),
  /** Override rate (must be an active rate of the shop that applies to the class); null = class default. */
  taxRateId: IdParam.nullish().transform((v) => v ?? null),
  durationMinutes: z.number().int().min(5, 'Use 5 minutes or more').max(43_200, 'Use 30 days or less').nullish().transform((v) => v ?? null),
  warrantyDays: z.number().int().min(0).max(730).default(DEFAULT_WARRANTY_DAYS),
  issueCode: IssueCode.nullish().transform((v) => v ?? null),
  /** Replaces the whole list, order = position. */
  parts: ServicePartsInput.default([]),
  notes: optionalText(500),
};

/**
 * POST /api/services · permission `pricelist.manage` → 201 `Service`. Audits `service.created` (name, price, tax class).
 * Errors: 400 VALIDATION_FAILED (incl. model without type/brand, EXEMPT with a `taxRateId`, rate not applicable to the
 * class, unknown/archived part), 409 SERVICE_DUPLICATE (active service with the same name + type/brand/modelKey;
 * `{appliesTo}`, response `issues[0].path = ["name"]` and the existing id in `message` link), 409 SERVICE_CODE_TAKEN.
 */
export const CreateServiceInput = z
  .object(serviceFields)
  .strict()
  .superRefine((v, ctx) => {
    appliesToRule(v, ctx);
    if (v.taxClass === 'EXEMPT' && v.taxRateId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['taxRateId'], message: 'Exempt services have no tax rate' });
    }
  });
export type CreateServiceInput = z.input<typeof CreateServiceInput>;

/**
 * PATCH /api/services/:id · permission `pricelist.manage` → 200 `Service`. `version` required (409 STALE_RECORD).
 * Partial; `parts` replaces the list. Never changes existing ticket lines (B8). Audits `service.updated`
 * (before/after of changed fields). Errors: as create, plus 404, 409 SERVICE_ARCHIVED (restore first).
 *
 * POST /api/services/:id/archive · POST /api/services/:id/restore · permission `pricelist.manage`, no body
 * → 200 `Service`. Audits `service.archived` / `service.restored`. Restore → 409 SERVICE_DUPLICATE when an active
 * twin now exists. Idempotent (already archived/active → 200).
 */
export const UpdateServiceInput = z
  .object({
    version: RecordVersion,
    code: ServiceCode.nullable().optional(),
    name: serviceFields.name.optional(),
    deviceType: DeviceTypeEnum.nullable().optional(),
    brand: optionalText(40).optional(),
    model: optionalText(60).optional(),
    price: PriceInput.optional(),
    taxClass: TaxClass.optional(),
    taxRateId: IdParam.nullable().optional(),
    durationMinutes: z.number().int().min(5).max(43_200).nullable().optional(),
    warrantyDays: z.number().int().min(0).max(730).optional(),
    issueCode: IssueCode.nullable().optional(),
    parts: ServicePartsInput.optional(),
    notes: optionalText(500).optional(),
  })
  .strict()
  .superRefine(appliesToRule)
  .refine((v) => Object.keys(v).some((k) => k !== 'version'), 'Nothing to update');
export type UpdateServiceInput = z.input<typeof UpdateServiceInput>;

/**
 * Ranking groups for the service/part picker (PL2.2, B10), best first. `OTHER_MODEL` (another model, brand or type)
 * is only returned when the query names that model explicitly (`queryNamesModel`), under "Other models".
 * Linked to one of the ticket's issue codes (PL2.3, "Suggested for this device") is the separate flag `isSuggested`.
 * Same fields on services and parts (screen spec §15.2).
 */
export const ServiceMatchGroup = z.enum(['EXACT_MODEL', 'BRAND', 'TYPE', 'ANY', 'OTHER_MODEL']);
export type ServiceMatchGroup = z.infer<typeof ServiceMatchGroup>;
/** Alias with the screen spec's name. */
export const RankGroup = ServiceMatchGroup;
export type RankGroup = ServiceMatchGroup;
export const SUGGESTED_GROUP_LABEL = 'Suggested for this device';
export const SERVICE_MATCH_GROUP_LABELS: Record<ServiceMatchGroup, string> = {
  EXACT_MODEL: 'This model',
  BRAND: 'Same brand',
  TYPE: 'Same type',
  ANY: 'Any device',
  OTHER_MODEL: 'Other models',
};

interface AppliesTo {
  deviceType: string | null;
  brand: string | null;
  /** normalised (`normaliseModelKey`) */
  modelKey: string | null;
}

/**
 * Pure group of a service (or part) for a known device (PL2.2). Without a device, groups rank by specificity only
 * (model-specific first, then brand, type, any).
 */
export function serviceRankGroup(service: AppliesTo, device: { type: string; brand: string; model: string } | null): ServiceMatchGroup {
  if (!device) {
    if (service.modelKey) return 'EXACT_MODEL';
    if (service.brand) return 'BRAND';
    if (service.deviceType) return 'TYPE';
    return 'ANY';
  }
  if (!service.deviceType) return 'ANY';
  if (service.deviceType !== device.type) return 'OTHER_MODEL';
  if (!service.brand) return 'TYPE';
  if (normaliseSearchText(service.brand) !== normaliseSearchText(device.brand)) return 'OTHER_MODEL';
  if (!service.modelKey) return 'BRAND';
  return service.modelKey === normaliseModelKey(device.model) ? 'EXACT_MODEL' : 'OTHER_MODEL';
}

/** True when the search text names this model ("iphone 12 screen" names "iphone12"), so OTHER_MODELS may show. */
export function queryNamesModel(q: string, modelKey: string | null): boolean {
  if (!modelKey) return false;
  return normaliseSearchText(q).replace(/[\s\-_]/g, '').includes(modelKey);
}

export const SERVICE_MATCH_GROUP_ORDER: readonly ServiceMatchGroup[] = ServiceMatchGroup.options;

/** A picker row (PL2.4): name, applies-to, price in display mode, duration, warranty days. */
export const ServiceSearchResult = Service.pick({
  id: true,
  code: true,
  name: true,
  deviceType: true,
  brand: true,
  model: true,
  issueCode: true,
  priceMinor: true,
  currency: true,
  priceIncludesTax: true,
  taxClass: true,
  durationMinutes: true,
  warrantyDays: true,
  archivedAt: true,
}).extend({
  rankGroup: ServiceMatchGroup,
  /** Linked to one of the ticket's issues (PL2.3); suggestions come first, before typing. */
  isSuggested: z.boolean(),
  appliesToLabel: z.string(),
  partCount: z.number().int().min(0),
});
export type ServiceSearchResult = z.infer<typeof ServiceSearchResult>;

/** A part row in lists and the picker, with the same ranking fields as services (screen spec §15.2). */
export const ProductSearchResult = Product.extend({ rankGroup: ServiceMatchGroup, isSuggested: z.boolean() });
export type ProductSearchResult = z.infer<typeof ProductSearchResult>;
export const ProductListResponse = z.object({ items: z.array(ProductSearchResult), nextCursor: z.string().nullable() });
export type ProductListResponse = z.infer<typeof ProductListResponse>;

/** "active" (default, pickers), "archived", "all" (settings list with the Archived filter). */
export const ArchivedFilter = z.enum(['active', 'archived', 'all']);
export type ArchivedFilter = z.infer<typeof ArchivedFilter>;

/**
 * GET /api/services?q&deviceType&brand&model&issueCode&deviceId&archived&cursor&limit · permission `tickets.view`
 * → 200 `ServiceListResponse`.
 * - `q` (1–100): all words must match name/code/brand/model (`matchesAllWords`), case- and accent-insensitive
 *   (trigram on `searchText`, B10). The web debounces 150 ms and sends ≥ 2 chars. p95 < 150 ms at 5,000 services.
 * - `deviceId`: rank by `serviceRankGroup` for that device, then name match first, then name; `OTHER_MODEL` rows
 *   only when `queryNamesModel(q, modelKey)`. Without `deviceId`: settings order (name, then applies-to).
 * - Filters `deviceType`/`brand`/`model`/`issueCode` are exact (model by `modelKey`); `archived` default `active`.
 * - Pickers never show archived services. Errors: 400 VALIDATION_FAILED, 404 NOT_FOUND (deviceId of another shop).
 */
export const ServiceListQuery = z.object({
  q: z.string().trim().min(1).max(100).optional(),
  deviceType: queryList(DeviceTypeEnum, 7),
  brand: z.string().trim().min(1).max(40).optional(),
  model: z.string().trim().min(1).max(60).optional(),
  issueCode: IssueCode.optional(),
  deviceId: IdParam.optional(),
  archived: ArchivedFilter.default('active'),
  cursor: CursorQuery,
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ServiceListQuery = z.infer<typeof ServiceListQuery>;

export const ServiceListResponse = z.object({
  items: z.array(ServiceSearchResult),
  nextCursor: z.string().nullable(),
  /** Sprint 6 (G17): anything exists in this shop, ignoring filters — tells "nothing yet" from "no results". Not on suggestions. */
  hasAny: z.boolean().optional(),
});
export type ServiceListResponse = z.infer<typeof ServiceListResponse>;

/**
 * GET /api/services/suggestions?deviceId&issueCode=SCREEN_CRACKED,BATTERY · permission `tickets.view`
 * → 200 `ServiceListResponse` (`isSuggested: true`, max 10, no cursor). Active services whose `issueCode` is one of the
 * issues and that apply to the device (`serviceRankGroup` ≠ OTHER_MODEL), best group first (PL2.3). Used in check-in
 * (no ticket yet) and the Quote panel. Errors: 400, 404 (deviceId).
 *
 * GET /api/services/:id · permission `tickets.view` → 200 `Service` (incl. linked parts). 404 NOT_FOUND.
 */
export const ServiceSuggestionsQuery = z.object({
  deviceId: IdParam.optional(),
  deviceType: DeviceTypeEnum.optional(),
  brand: z.string().trim().max(40).optional(),
  model: z.string().trim().max(60).optional(),
  issueCode: queryList(IssueCode, 10),
});
export type ServiceSuggestionsQuery = z.infer<typeof ServiceSuggestionsQuery>;

// ---------- CSV import / export (PL3) ----------

/** Column order of the template and the export. Matched by header name on import (any order, case-insensitive). */
export const SERVICE_CSV_COLUMNS = [
  'code',
  'name',
  'device_type',
  'brand',
  'model',
  'price',
  'tax_class',
  'tax_rate_name',
  'duration_minutes',
  'warranty_days',
  'issue_code',
  'linked_parts',
  'active',
] as const;
export type ServiceCsvColumn = (typeof SERVICE_CSV_COLUMNS)[number];
/** Missing → the whole file fails with 400 CSV_INVALID. */
export const SERVICE_CSV_REQUIRED_COLUMNS: readonly ServiceCsvColumn[] = ['name', 'price'];
export const SERVICE_CSV_MAX_BYTES = 2 * 1024 * 1024;
export const SERVICE_CSV_MAX_ROWS = 5000;
/** Previews are kept this long (Redis); then 410 IMPORT_PREVIEW_EXPIRED. */
export const IMPORT_PREVIEW_TTL_MINUTES = 30;

/** Example rows of the downloadable template (PL3.1); no seeded prices otherwise. */
export const SERVICE_CSV_TEMPLATE_ROWS: readonly Record<ServiceCsvColumn, string>[] = [
  { code: 'SCR-IP13', name: 'Screen replacement', device_type: 'PHONE', brand: 'Apple', model: 'iPhone 13', price: '129.00', tax_class: 'SERVICES', tax_rate_name: '', duration_minutes: '60', warranty_days: '90', issue_code: 'SCREEN_CRACKED', linked_parts: 'LCD-IP13:1:included', active: 'true' },
  { code: 'BAT-ANY', name: 'Battery replacement', device_type: 'PHONE', brand: '', model: '', price: '59.00', tax_class: 'SERVICES', tax_rate_name: '', duration_minutes: '45', warranty_days: '90', issue_code: '', linked_parts: '', active: 'true' },
  { code: 'DIAG', name: 'Free diagnostic', device_type: '', brand: '', model: '', price: '0', tax_class: 'EXEMPT', tax_rate_name: '', duration_minutes: '', warranty_days: '0', issue_code: '', linked_parts: '', active: 'true' },
];

/** One parsed CSV row, ready to compare with the price list. */
export interface ServiceCsvValue {
  code: string | null;
  name: string;
  deviceType: (typeof DEVICE_TYPES)[number] | null;
  brand: string | null;
  model: string | null;
  priceMinor: number;
  taxClass: TaxClass;
  taxRateName: string | null;
  durationMinutes: number | null;
  warrantyDays: number;
  issueCode: IssueCode | null;
  linkedParts: { sku: string; quantity: number; chargeMode: PartChargeMode }[];
  active: boolean;
}

export interface CsvCellError {
  /** null = the row as a whole (e.g. duplicate match key) */
  column: ServiceCsvColumn | null;
  message: string;
}

export interface ServiceCsvContext {
  currency: CurrencyCode;
  /** Lower-cased names of the shop's active tax rates (unknown → error). Omit to skip the check. */
  taxRateNames?: ReadonlySet<string>;
  /** Lower-cased SKUs of the shop's active parts (unknown → "part SKU 'X' not found"). Omit to skip the check. */
  knownSkus?: ReadonlySet<string>;
}

const BOOL_TRUE = ['true', 'yes', '1', 'y'];
const BOOL_FALSE = ['false', 'no', '0', 'n'];

/**
 * Validates one data row (`rowNumber` = 1-based line in the file incl. header, for messages "Row 14: …").
 * `cells` maps lower-case header → raw cell (missing optional columns = ""). Pure; the API adds match/outcome.
 */
export function parseServiceCsvRow(
  rowNumber: number,
  cells: Partial<Record<ServiceCsvColumn, string>>,
  ctx: ServiceCsvContext,
): { ok: true; value: ServiceCsvValue } | { ok: false; errors: CsvCellError[] } {
  const errors: CsvCellError[] = [];
  const err = (column: ServiceCsvColumn | null, message: string) => errors.push({ column, message: `Row ${rowNumber}: ${message}` });
  const cell = (c: ServiceCsvColumn) => (cells[c] ?? '').trim();
  const opt = (c: ServiceCsvColumn) => cell(c) || null;

  const code = opt('code');
  if (code && !ServiceCode.safeParse(code).success) err('code', `code '${code}' – use up to 20 letters, numbers and - _ .`);
  const name = cell('name');
  if (!name) err('name', 'name is empty');
  else if (name.length > 80) err('name', 'name is longer than 80 characters');

  const typeRaw = cell('device_type').toUpperCase();
  let deviceType: ServiceCsvValue['deviceType'] = null;
  if (typeRaw && typeRaw !== 'ANY') {
    if ((DEVICE_TYPES as readonly string[]).includes(typeRaw)) deviceType = typeRaw as ServiceCsvValue['deviceType'];
    else err('device_type', `device_type '${cell('device_type')}' – use ${DEVICE_TYPES.join(', ')}`);
  }
  const brand = opt('brand');
  if (brand && brand.length > 40) err('brand', 'brand is longer than 40 characters');
  const model = opt('model');
  if (model && model.length > 60) err('model', 'model is longer than 60 characters');
  if (model && (!deviceType || !brand)) err('model', 'a model needs a device_type and a brand');

  const priceRaw = cell('price');
  let priceMinor = 0;
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(priceRaw)) err('price', `price '${priceRaw}' is not a number`);
  else {
    const p = parseMajorAmount(priceRaw, ctx.currency);
    if (p === null || p > MAX_UNIT_PRICE_MINOR) err('price', `price '${priceRaw}' is more than 1,000,000`);
    else priceMinor = p;
  }

  const classRaw = (cell('tax_class') || 'SERVICES').toUpperCase();
  const taxClassParsed = TaxClass.safeParse(classRaw);
  if (!taxClassParsed.success) err('tax_class', `tax_class '${cell('tax_class')}' – use SERVICES, GOODS or EXEMPT`);
  const taxClass = taxClassParsed.success ? taxClassParsed.data : 'SERVICES';
  const taxRateName = opt('tax_rate_name');
  if (taxRateName && taxClass === 'EXEMPT') err('tax_rate_name', 'exempt services have no tax rate');
  else if (taxRateName && ctx.taxRateNames && !ctx.taxRateNames.has(taxRateName.toLowerCase())) {
    err('tax_rate_name', `tax rate '${taxRateName}' not found`);
  }

  const intCell = (c: ServiceCsvColumn, min: number, max: number): number | null => {
    const raw = cell(c);
    if (!raw) return null;
    if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      err(c, `${c} '${raw}' – use a whole number from ${min} to ${max}`);
      return null;
    }
    return Number(raw);
  };
  const durationMinutes = intCell('duration_minutes', 5, 43_200);
  const warrantyDays = intCell('warranty_days', 0, 730) ?? DEFAULT_WARRANTY_DAYS;

  const issueRaw = cell('issue_code').toUpperCase();
  let issueCode: IssueCode | null = null;
  if (issueRaw) {
    const p = IssueCode.safeParse(issueRaw);
    if (p.success) issueCode = p.data;
    else err('issue_code', `issue_code '${cell('issue_code')}' is not a known issue`);
  }

  const linkedParts: ServiceCsvValue['linkedParts'] = [];
  const partsRaw = cell('linked_parts');
  if (partsRaw) {
    const entries = partsRaw.split(';').map((s) => s.trim()).filter(Boolean);
    if (entries.length > MAX_SERVICE_PARTS) err('linked_parts', `linked_parts has more than ${MAX_SERVICE_PARTS} parts`);
    for (const entry of entries) {
      const [sku = '', qty = '1', mode = 'included'] = entry.split(':').map((s) => s.trim());
      const m = mode.toLowerCase();
      if (!Sku.safeParse(sku).success || !/^\d{1,2}$/.test(qty) || Number(qty) < 1 || (m !== 'included' && m !== 'separate')) {
        err('linked_parts', `linked part '${entry}' – use SKU:qty:included|separate`);
        continue;
      }
      if (ctx.knownSkus && !ctx.knownSkus.has(sku.toLowerCase())) {
        err('linked_parts', `part SKU '${sku}' not found`);
        continue;
      }
      if (linkedParts.some((p) => p.sku.toLowerCase() === sku.toLowerCase())) {
        err('linked_parts', `part SKU '${sku}' is listed twice`);
        continue;
      }
      linkedParts.push({ sku, quantity: Number(qty), chargeMode: m === 'included' ? 'INCLUDED' : 'SEPARATE' });
    }
  }

  const activeRaw = cell('active').toLowerCase();
  let active = true;
  if (activeRaw) {
    if (BOOL_TRUE.includes(activeRaw)) active = true;
    else if (BOOL_FALSE.includes(activeRaw)) active = false;
    else err('active', `active '${cell('active')}' – use true or false`);
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: { code, name, deviceType, brand, model, priceMinor, taxClass, taxRateName, durationMinutes, warrantyDays, issueCode, linkedParts, active },
  };
}

/**
 * Match key (PL3.3): `code:<lower code>` when present, else name + type + brand + modelKey (case-insensitive, empty =
 * any). Two rows of one file with the same key are both errors (PL3.6).
 */
export function serviceCsvMatchKey(v: Pick<ServiceCsvValue, 'code' | 'name' | 'deviceType' | 'brand' | 'model'>): string {
  if (v.code) return `code:${v.code.toLowerCase()}`;
  return ['name', normaliseSearchText(v.name), v.deviceType ?? '', normaliseSearchText(v.brand ?? ''), normaliseModelKey(v.model) ?? ''].join('|');
}

/** Formats a service as export/template cells (major units with `.`; PKR whole rupees). Escape with `csvCell`. */
export function serviceCsvPrice(priceMinor: number, currency: CurrencyCode): string {
  return WHOLE_UNIT_CURRENCIES.includes(currency) ? String(priceMinor / 100) : (priceMinor / 100).toFixed(2);
}

export const ImportRowOutcome = z.enum(['CREATE', 'UPDATE', 'UNCHANGED', 'ERROR']);
export type ImportRowOutcome = z.infer<typeof ImportRowOutcome>;

/** Per-row result shown in the preview table (PL3.2). */
export const ImportPreviewRow = z.object({
  /** 1-based line number in the file, header = 1. */
  rowNumber: z.number().int().min(2),
  outcome: ImportRowOutcome,
  /** Matched service for UPDATE/UNCHANGED. */
  serviceId: z.string().nullable(),
  name: z.string().nullable(),
  appliesToLabel: z.string().nullable(),
  priceMinor: z.number().int().nullable(),
  /** UPDATE: changed field names (CSV column names). */
  changedFields: z.array(z.string()),
  /** ERROR: per-cell messages ("Row 14: price 'abc' is not a number"). */
  errors: z.array(z.object({ column: z.string().nullable(), message: z.string() })),
});
export type ImportPreviewRow = z.infer<typeof ImportPreviewRow>;

/**
 * POST /api/services/import/preview · `multipart/form-data` field `file` (UTF-8 with or without BOM; `,` or `;`
 * auto-detected; RFC 4180 quotes/newlines; empty rows ignored; ≤ 2 MB, ≤ 5,000 data rows) · permission
 * `pricelist.manage` → 200 `ImportPreviewResponse`. Nothing is written. The preview is kept 30 min (Redis) with the
 * price-list `version` (ShopCounter "pricelist") it was computed against.
 * Errors: 400 CSV_INVALID (`{reason}`: not CSV/UTF-8, missing `name`/`price` columns, no data rows, > 5,000 rows),
 * 413 FILE_TOO_LARGE, 429 RATE_LIMITED.
 */
export const ImportPreviewResponse = z.object({
  previewId: z.string(),
  expiresAt: IsoDateTime,
  priceListVersion: z.number().int().min(0),
  /** Detected separator. */
  separator: z.enum([',', ';']),
  /** Unknown headers, reported once and ignored. */
  unknownColumns: z.array(z.string()),
  counts: z.object({ create: z.number().int(), update: z.number().int(), unchanged: z.number().int(), error: z.number().int() }),
  rows: z.array(ImportPreviewRow),
});
export type ImportPreviewResponse = z.infer<typeof ImportPreviewResponse>;

/**
 * POST /api/services/import/:previewId/commit · permission `pricelist.manage`, no body → 200 `ImportCommitResponse`.
 * Applies CREATE/UPDATE rows in ONE transaction (`active=false` archives, `true` restores); skips ERROR rows; bumps
 * the price-list version; audits `pricelist.imported` (counts). Idempotent per preview (a repeat returns the same
 * result). Re-importing an export of the same shop gives 0 created, 0 updated (PL3.8).
 * Errors: 404 NOT_FOUND (preview of another user/shop), 409 STALE_RECORD (price list changed since the preview, e.g.
 * another import committed), 410 IMPORT_PREVIEW_EXPIRED.
 *
 * GET /api/services/import/:previewId/errors.csv · permission `pricelist.manage` → 200 `text/csv` (UTF-8 BOM): the
 * ERROR rows as uploaded plus an `errors` column. 410 after expiry.
 * GET /api/services/export.csv · permission `pricelist.manage` → 200 `text/csv; charset=utf-8` with BOM, all services
 * (active and archived) in `SERVICE_CSV_COLUMNS` order, every cell through `csvCell` (CSV injection, PL3.7),
 * `Content-Disposition: attachment; filename="price-list-{YYYY-MM-DD}.csv"`.
 * GET /api/services/import-template.csv · permission `pricelist.manage` → the header + `SERVICE_CSV_TEMPLATE_ROWS`.
 */
export const ImportCommitResponse = z.object({
  created: z.number().int().min(0),
  updated: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  skipped: z.number().int().min(0),
  /** Relative URL of the error CSV, null when no row was skipped. */
  errorCsvUrl: z.string().nullable(),
  priceListVersion: z.number().int().min(0),
});
export type ImportCommitResponse = z.infer<typeof ImportCommitResponse>;

export function priceListCsvFilename(localDate: string): string {
  return `price-list-${localDate}.csv`;
}

export const PRICING_PATHS = {
  services: '/api/services',
  serviceSuggestions: '/api/services/suggestions',
  service: '/api/services/:id',
  serviceArchive: '/api/services/:id/archive',
  serviceRestore: '/api/services/:id/restore',
  importPreview: '/api/services/import/preview',
  importCommit: '/api/services/import/:previewId/commit',
  importErrors: '/api/services/import/:previewId/errors.csv',
  export: '/api/services/export.csv',
  importTemplate: '/api/services/import-template.csv',
  products: '/api/products',
  product: '/api/products/:id',
  productArchive: '/api/products/:id/archive',
  productRestore: '/api/products/:id/restore',
} as const;
