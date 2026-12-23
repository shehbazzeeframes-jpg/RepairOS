import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import {
  ArchiveProductInput,
  CreateInventoryProductInput,
  DEVICE_TYPES,
  InventoryProductListQuery,
  PriceInput,
  ProductLookupQuery,
  type ProductLookupResponse,
  ProductTicketUsageQuery,
  type ProductTicketUsageResponse,
  SetAverageCostInput,
  SkuSuggestionQuery,
  type SkuSuggestionResponse,
  UpdateInventoryProductInput,
} from '@repairos/contracts';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { validationFailed } from '../common/errors';
import { ZodBody, ZodQuery, ZodValidationPipe } from '../common/zod';
import type { CompatRow } from './inventory-read';
import { type CreateProductData, type LegacyProductFields, ProductsService, type UpdateProductData } from './products.service';
import { checkIdempotencyKey } from './stock-write';

const LEGACY_KEYS = ['deviceType', 'brand', 'model'] as const;

/**
 * Sprint 3 bodies (price list "Parts" editor): `deviceType`/`brand`/`model` (one compatible device) and, on PATCH,
 * `cost` (+ required `costNote`, review S4-9: applied like POST /:id/cost). They are taken out of the body before the Sprint 4 schema validates it (contracts Sprint 3
 * `CreateProductInput`/`UpdateProductInput` stay accepted until the web moves to Inventory).
 */
function splitLegacy(body: unknown, allowCost: boolean): { rest: Record<string, unknown>; legacy: LegacyProductFields } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { rest: (body ?? {}) as Record<string, unknown>, legacy: {} };
  const rest = { ...(body as Record<string, unknown>) };
  const legacy: LegacyProductFields = {};
  if (LEGACY_KEYS.some((k) => k in rest)) {
    if ('compatibleModels' in rest) throw validationFailed([{ path: ['compatibleModels'], message: 'Send compatibleModels or deviceType/brand/model, not both' }]);
    const str = (v: unknown, max: number, path: string): string | null => {
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string' || v.trim().length > max) throw validationFailed([{ path: [path], message: `Use ${max} characters or fewer` }]);
      return v.trim() || null;
    };
    const deviceType = rest.deviceType ?? null;
    if (deviceType !== null && !(DEVICE_TYPES as readonly unknown[]).includes(deviceType)) throw validationFailed([{ path: ['deviceType'], message: 'Choose a device type' }]);
    const brand = str(rest.brand, 40, 'brand');
    const model = str(rest.model, 60, 'model');
    if ((brand || model) && !deviceType) throw validationFailed([{ path: ['deviceType'], message: 'Choose a device type' }]);
    if (model && !brand) throw validationFailed([{ path: ['brand'], message: 'Choose a brand for a model' }]);
    legacy.compat = deviceType ? ({ deviceType, brand, model } as CompatRow) : null;
    for (const k of LEGACY_KEYS) delete rest[k];
  }
  if (allowCost && 'cost' in rest) {
    const c = rest.cost;
    delete rest.cost;
    // Review S4-9: a cost change is a hand correction of the average cost (POST /:id/cost rules): note required.
    const note = SetAverageCostInput.shape.note.safeParse(rest.costNote);
    delete rest.costNote;
    if (!note.success) throw validationFailed(note.error.issues.map((i) => ({ path: ['costNote'], message: rest.costNote === undefined ? 'Add a note for the cost change' : i.message })));
    legacy.costNote = note.data;
    if (c === null) legacy.cost = null;
    else {
      const parsed = PriceInput.safeParse(c);
      if (!parsed.success) throw validationFailed(parsed.error.issues.map((i) => ({ path: ['cost', ...i.path], message: i.message })));
      legacy.cost = parsed.data;
    }
  }
  return { rest, legacy };
}

/** Sprint 3 `archived=true|false` → Sprint 4 `archived=archived|active`. */
function legacyListQuery(q: Record<string, unknown>): Record<string, unknown> {
  const a = q.archived;
  if (a === 'true' || a === '1') return { ...q, archived: 'archived' };
  if (a === 'false' || a === '0') return { ...q, archived: 'active' };
  return q;
}

const createPipe = new ZodValidationPipe(CreateInventoryProductInput);
const updatePipe = new ZodValidationPipe(UpdateInventoryProductInput);
const listPipe = new ZodValidationPipe(InventoryProductListQuery);

/**
 * Products / catalogue (story §1, §5): Inventory reads with `inventory.view` (cost only with `inventory.view_cost`),
 * writes with `inventory.manage`. Replaces the Sprint 3 catalog routes (same paths, superset DTO).
 *
 * Static paths are declared before `:id`. Other modules adding `/api/products/<static>` routes (CSV, labels) must be
 * registered before this controller.
 */
@Controller('products')
export class InventoryProductsController {
  constructor(@Inject(ProductsService) private readonly products: ProductsService) {}

  @RequirePermission('inventory.view')
  @Get()
  list(@CurrentActor() actor: Actor, @Query() query: Record<string, unknown>) {
    return this.products.list(actor, listPipe.transform(legacyListQuery(query ?? {})));
  }

  @RequirePermission('inventory.manage')
  @Get('sku-suggestion')
  skuSuggestion(@CurrentActor() actor: Actor, @ZodQuery(SkuSuggestionQuery) q: SkuSuggestionQuery): Promise<SkuSuggestionResponse> {
    return this.products.skuSuggestion(actor, q.kind);
  }

  @RequirePermission('inventory.view')
  @Get('lookup')
  lookup(@CurrentActor() actor: Actor, @ZodQuery(ProductLookupQuery) q: ProductLookupQuery): Promise<ProductLookupResponse> {
    return this.products.lookup(actor, q.code);
  }

  @RequirePermission('inventory.view')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.products.get(actor, id);
  }

  @RequirePermission('inventory.view')
  @Get(':id/tickets')
  tickets(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(ProductTicketUsageQuery) q: ProductTicketUsageQuery): Promise<ProductTicketUsageResponse> {
    return this.products.tickets(actor, id, q);
  }

  @RequirePermission('inventory.manage')
  @Post()
  create(@CurrentActor() actor: Actor, @Body() body: unknown, @Headers('idempotency-key') key: string | undefined) {
    const { rest, legacy } = splitLegacy(body, false);
    const input = createPipe.transform(rest) as CreateProductData;
    return this.products.create(actor, input, legacy, checkIdempotencyKey(key));
  }

  @RequirePermission('inventory.manage')
  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() body: unknown) {
    const { rest, legacy } = splitLegacy(body, true);
    const input = updatePipe.transform(rest) as UpdateProductData;
    return this.products.update(actor, id, input, legacy);
  }

  @RequirePermission('inventory.manage')
  @Post(':id/cost')
  @HttpCode(200)
  setCost(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SetAverageCostInput) input: SetAverageCostInput) {
    return this.products.setCost(actor, id, input);
  }

  @RequirePermission('inventory.manage')
  @Post(':id/archive')
  @HttpCode(200)
  archive(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() body: unknown) {
    return this.products.setArchived(actor, id, true, optionalVersion(body));
  }

  @RequirePermission('inventory.manage')
  @Post(':id/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() body: unknown) {
    return this.products.setArchived(actor, id, false, optionalVersion(body));
  }
}

/** `{ version }` (Sprint 4) or no body (Sprint 3 archive/restore). */
function optionalVersion(body: unknown): number | undefined {
  if (!body || typeof body !== 'object' || !('version' in body)) return undefined;
  return new ZodValidationPipe(ArchiveProductInput).transform(body).version;
}
