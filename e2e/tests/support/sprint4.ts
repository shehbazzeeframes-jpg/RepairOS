import type { Page, Request, Route } from '@playwright/test';
import {
  CreateInventoryProductInput,
  CreatePurchaseOrderInput,
  FromLowStockInput,
  FromLowStockResponse,
  InventoryProductDetail,
  InventoryProductListResponse,
  InventorySettings,
  InventorySummary,
  LowStockResponse,
  ProductCategoryListResponse,
  ProductImportCommitResponse,
  ProductImportPreviewResponse,
  ProductLabelsData,
  ProductLabelsInput,
  ProductLookupResponse,
  ProductTicketUsageResponse,
  PurchaseOrderDetail,
  PurchaseOrderListResponse,
  ReceivePurchaseOrderInput,
  ReceivePurchaseOrderResponse,
  SHOP_ID_HEADER,
  SkuSuggestionResponse,
  StockMovement,
  StockMovementListResponse,
  StockWriteResponse,
  CreateStockCountInput,
  CreateSupplierInput,
  PostStockCountInput,
  SaveStockCountLineInput,
  StockCountDetail,
  StockCountListResponse,
  Supplier,
  SupplierListResponse,
  UpdateSupplierInput,
  SupplierNamesResponse,
  AdjustStockInput,
  isLowStock,
  statusAfterReceipt,
  stockStatus,
  suggestReorderQty,
  type MeResponse,
  type Permission,
} from '@repairos/contracts';
import { USER, apiError } from './mock-api';
import { mockSprint2, type FakeApi } from './sprint2';

/**
 * Sprint 4 in-memory fake (inventory, suppliers, purchase orders) for the mocked e2e suite. Every response is parsed
 * with the contracts, so a contract change breaks these mocks loudly. Cost fields are only sent to cost roles (D8).
 */

const T0 = '2026-12-01T10:00:00.000Z';
const USER_REF = { userId: USER.id, name: USER.name, active: true };
type Handler = (route: Route, request: Request) => Promise<void> | void;

export interface Sprint4World {
  products: InventoryProductDetail[];
  suppliers: Supplier[];
  pos: PurchaseOrderDetail[];
  movements: StockMovement[];
  settings: InventorySettings;
  counts: StockCountDetail[];
  writes: { method: string; path: string; body: unknown; idempotencyKey: string | null }[];
  seq: number;
}

interface ProductSeed {
  id: string;
  name: string;
  sku: string;
  kind?: 'PART' | 'ACCESSORY';
  barcode?: string | null;
  priceMinor: number;
  costMinor?: number | null;
  onHand: number | null;
  reorderPoint?: number | null;
  reorderQty?: number | null;
  category?: { id: string; name: string } | null;
  supplier?: { id: string; name: string } | null;
}

const SCREENS = { id: 'cat_screens', name: 'Screens' };
const CABLES = { id: 'cat_cables', name: 'Cables' };
export const MOBILE_PARTS = { id: 'sup_mpc', name: 'Mobile Parts Co' };

export function product(seed: ProductSeed, onOrder = 0): InventoryProductDetail {
  const trackStock = seed.onHand !== null;
  const onHand = seed.onHand;
  const reorderPoint = seed.reorderPoint ?? null;
  const reorderQty = seed.reorderQty ?? null;
  const st = { trackStock, onHand: onHand ?? 0, reorderPoint };
  const low = isLowStock(st);
  return InventoryProductDetail.parse({
    id: seed.id,
    kind: seed.kind ?? 'PART',
    name: seed.name,
    sku: seed.sku,
    barcode: seed.barcode ?? null,
    category: seed.category ?? null,
    priceMinor: seed.priceMinor,
    currency: 'GBP',
    taxClass: 'GOODS',
    costMinor: seed.costMinor ?? null,
    stockValueMinor: trackStock && seed.costMinor != null ? Math.max(onHand ?? 0, 0) * seed.costMinor : null,
    stock: {
      trackStock,
      onHand: trackStock ? onHand : null,
      status: stockStatus(st),
      isLow: low,
      onOrder,
      reorderPoint,
      reorderQty,
      suggestedReorderQty: low ? suggestReorderQty({ onHand: onHand ?? 0, onOrder, reorderPoint, reorderQty }).quantity : null,
      coveredByPoId: null,
      coveredByPoNumber: null,
      lastMovementAt: trackStock ? T0 : null,
    },
    preferredSupplier: seed.supplier ? { ...seed.supplier, archived: false } : null,
    preferredSupplierName: seed.supplier?.name ?? null,
    supplierSku: null,
    compatibleModels: seed.kind === 'ACCESSORY' ? [] : [{ deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' }],
    notes: null,
    hasMovements: trackStock,
    archivedAt: null,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    openPurchaseOrderLines: [],
  });
}

export function defaultInventory(): InventoryProductDetail[] {
  return [
    product({ id: 'prd_lcd13', name: 'iPhone 13 screen (OLED)', sku: 'P-00001', barcode: '0194252707234', priceMinor: 12900, costMinor: 5800, onHand: 1, reorderPoint: 2, reorderQty: 5, category: SCREENS, supplier: MOBILE_PARTS }),
    product({ id: 'prd_bat12', name: 'iPhone 12 battery', sku: 'P-00002', priceMinor: 4900, costMinor: 1800, onHand: 0, reorderPoint: 2, reorderQty: 4, supplier: MOBILE_PARTS }),
    product({ id: 'prd_usbc', name: 'USB-C cable 1 m', sku: 'A-00001', kind: 'ACCESSORY', barcode: '5012345678900', priceMinor: 999, costMinor: 210, onHand: 25, reorderPoint: 5, reorderQty: 20, category: CABLES }),
    product({ id: 'prd_glue', name: 'Screen adhesive strips', sku: 'P-00003', priceMinor: 0, onHand: null }),
  ];
}

function supplier(over: Partial<Supplier> & Pick<Supplier, 'id' | 'name'>): Supplier {
  return Supplier.parse({
    contactName: 'Priya Shah',
    email: 'orders@mobileparts.test',
    phone: '+442071230000',
    website: null,
    address: null,
    accountNumber: 'FIX-221',
    leadTimeDays: 2,
    notes: null,
    openPoCount: 0,
    preferredProductCount: 2,
    archivedAt: null,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  });
}

export function newSprint4World(): Sprint4World {
  return {
    products: defaultInventory(),
    suppliers: [supplier(MOBILE_PARTS), supplier({ id: 'sup_ifix', name: 'iFix Wholesale', preferredProductCount: 0, accountNumber: null })],
    pos: [],
    movements: [],
    settings: InventorySettings.parse({ preventNegativeStock: false, lowStockDigestEnabled: true, skuPrefixPart: 'P-', skuPrefixAccessory: 'A-', version: 1, updatedAt: T0 }),
    counts: [],
    writes: [],
    seq: 10,
  };
}

function countDetail(c: Omit<StockCountDetail, 'lineCount' | 'countedCount' | 'totals'> & Partial<StockCountDetail>): StockCountDetail {
  const counted = c.lines.filter((l) => l.countedQty !== null);
  return StockCountDetail.parse({
    ...c,
    lineCount: c.lines.length,
    countedCount: counted.length,
    totals: { counted: counted.length, uncounted: c.lines.length - counted.length, varianceUnits: counted.reduce((n, l) => n + (l.variance ?? 0), 0) },
  });
}

const COST_FIELDS = ['costMinor', 'stockValueMinor'] as const;

/** D8: strip cost for roles without `inventory.view_cost` (the API omits the fields). */
function withoutCost<T extends object>(p: T, perms: readonly Permission[]): T {
  if (perms.includes('inventory.view_cost')) return p;
  const copy = { ...p } as Record<string, unknown>;
  for (const k of COST_FIELDS) delete copy[k];
  return copy as T;
}

function poWithoutCost(po: PurchaseOrderDetail, perms: readonly Permission[]): PurchaseOrderDetail {
  const canCost = perms.includes('inventory.view_cost') && perms.includes('purchasing.manage');
  const canManage = perms.includes('purchasing.manage');
  const open = ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED'].includes(po.status);
  const anyReceived = po.lines.some((l) => l.qtyReceived > 0);
  const out: PurchaseOrderDetail = {
    ...po,
    allowed: {
      edit: canManage && open,
      order: canManage && po.status === 'DRAFT' && po.lines.length > 0,
      // As apps/api po-read: receive-only users never receive (or see) DRAFTs; no lines → nothing to receive.
      receive: open && perms.includes('purchasing.receive') && (canManage || po.status !== 'DRAFT') && po.lines.length > 0,
      close: canManage && po.status === 'PARTIALLY_RECEIVED',
      cancel: canManage && ['DRAFT', 'ORDERED'].includes(po.status) && !anyReceived,
      print: canManage,
    },
  };
  if (!canCost) {
    delete out.totalCostMinor;
    out.lines = po.lines.map(({ unitCostMinor: _u, lineTotalMinor: _t, ...l }) => l);
    out.receipts = po.receipts.map((r) => ({ ...r, lines: r.lines.map(({ unitCostMinor: _c, ...l }) => l) }));
  }
  if (!canManage) delete out.internalNote;
  return PurchaseOrderDetail.parse(out);
}

function recompute(p: InventoryProductDetail, world: Sprint4World): InventoryProductDetail {
  const onOrder = world.pos
    .filter((po) => ['ORDERED', 'PARTIALLY_RECEIVED'].includes(po.status))
    .flatMap((po) => po.lines)
    .filter((l) => l.product.id === p.id)
    .reduce((n, l) => n + Math.max(0, l.qtyOrdered - l.qtyReceived), 0);
  return product(
    {
      id: p.id,
      name: p.name,
      sku: p.sku,
      kind: p.kind,
      barcode: p.barcode,
      priceMinor: p.priceMinor,
      costMinor: p.costMinor ?? null,
      onHand: p.stock.trackStock ? p.stock.onHand : null,
      reorderPoint: p.stock.reorderPoint,
      reorderQty: p.stock.reorderQty,
      category: p.category,
      supplier: p.preferredSupplier,
    },
    onOrder,
  );
}

export function setOnHand(world: Sprint4World, id: string, onHand: number) {
  world.products = world.products.map((p) =>
    p.id === id ? recompute({ ...p, stock: { ...p.stock, trackStock: true, onHand } }, world) : p,
  );
}

function summary(world: Sprint4World, perms: readonly Permission[]): InventorySummary {
  const active = world.products.filter((p) => !p.archivedAt);
  const by = { in: 0, low: 0, out: 0, negative: 0, untracked: 0 };
  for (const p of active) {
    const s = p.stock.status;
    if (s === 'IN_STOCK') by.in++;
    else if (s === 'LOW') by.low++;
    else if (s === 'OUT') by.out++;
    else if (s === 'NEGATIVE') by.negative++;
    else by.untracked++;
  }
  return InventorySummary.parse({
    currency: 'GBP',
    trackedCount: active.filter((p) => p.stock.trackStock).length,
    untrackedCount: by.untracked,
    byStatus: by,
    unknownCostCount: active.filter((p) => p.stock.trackStock && p.costMinor == null).length,
    ...(perms.includes('inventory.view_cost') ? { valueMinor: active.reduce((n, p) => n + (p.stockValueMinor ?? 0), 0) } : {}),
  });
}

function lowStock(world: Sprint4World): LowStockResponse {
  const low = world.products.filter((p) => !p.archivedAt && p.stock.isLow);
  const bySupplier = new Map<string, { supplier: InventoryProductDetail['preferredSupplier']; items: InventoryProductDetail[] }>();
  for (const p of low) {
    const k = p.preferredSupplier?.id ?? 'none';
    const g = bySupplier.get(k) ?? { supplier: p.preferredSupplier, items: [] };
    g.items.push(p);
    bySupplier.set(k, g);
  }
  return LowStockResponse.parse({
    groups: [...bySupplier.values()].map((g) => ({
      supplier: g.supplier,
      existingDraft: null,
      items: g.items.map((p) => {
        const s = suggestReorderQty({ onHand: p.stock.onHand ?? 0, onOrder: p.stock.onOrder, reorderPoint: p.stock.reorderPoint, reorderQty: p.stock.reorderQty });
        return {
          productId: p.id,
          name: p.name,
          sku: p.sku,
          onHand: p.stock.onHand ?? 0,
          reorderPoint: p.stock.reorderPoint,
          reorderQty: p.stock.reorderQty,
          onOrder: p.stock.onOrder,
          suggestedQty: s.quantity,
          covered: s.covered,
          coveredByPoId: null,
          coveredByPoNumber: null,
          preferredSupplier: p.preferredSupplier,
        };
      }),
    })),
    lowCount: low.length,
    negativeCount: low.filter((p) => (p.stock.onHand ?? 0) < 0).length,
  });
}

function movement(world: Sprint4World, p: InventoryProductDetail, kind: StockMovement['kind'], quantity: number, extra: Partial<StockMovement> = {}): StockMovement {
  return StockMovement.parse({
    id: `mv_${++world.seq}`,
    product: { id: p.id, name: p.name, sku: p.sku },
    kind,
    quantity,
    onHandAfter: p.stock.onHand ?? 0,
    unitCostMinor: p.costMinor ?? null,
    valueMinor: p.costMinor != null ? p.costMinor * quantity : null,
    avgCostAfterMinor: p.costMinor ?? null,
    reason: null,
    note: null,
    ref: { type: 'none', label: null, ticket: null, ticketItemId: null, purchaseOrder: null, receiptNumber: null, stockCount: null, importBatchId: null },
    createdBy: USER_REF,
    createdAt: new Date().toISOString(),
    ...extra,
  });
}

function poSummaryTotals(po: PurchaseOrderDetail): PurchaseOrderDetail {
  const lines = po.lines.map((l) => ({ ...l, lineTotalMinor: (l.unitCostMinor ?? 0) * l.qtyOrdered }));
  return {
    ...po,
    lines,
    lineCount: lines.length,
    unitsOrdered: lines.reduce((n, l) => n + l.qtyOrdered, 0),
    unitsReceived: lines.reduce((n, l) => n + l.qtyReceived, 0),
    totalCostMinor: lines.reduce((n, l) => n + (l.lineTotalMinor ?? 0), 0),
  };
}

function newPo(world: Sprint4World, supplierId: string, lines: { productId: string; qtyOrdered: number; unitCost?: { amountMinor: number } }[], over: Partial<PurchaseOrderDetail> = {}): PurchaseOrderDetail {
  const s = world.suppliers.find((x) => x.id === supplierId)!;
  const number = world.pos.length + 7;
  return poSummaryTotals(
    PurchaseOrderDetail.parse({
      id: `po_${number}`,
      number,
      numberLabel: `PO-${String(number).padStart(4, '0')}`,
      supplier: { id: s.id, name: s.name, archived: false },
      supplierName: s.name,
      status: 'DRAFT',
      orderedAt: null,
      expectedAt: null,
      isOverdue: false,
      lineCount: 0,
      unitsOrdered: 0,
      unitsReceived: 0,
      currency: 'GBP',
      totalCostMinor: 0,
      closedShort: false,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      receivedAt: null,
      cancelledAt: null,
      supplierNote: null,
      internalNote: null,
      createdBy: USER_REF,
      lines: lines.map((l, i) => {
        const p = world.products.find((x) => x.id === l.productId)!;
        return {
          id: `pol_${++world.seq}`,
          position: i,
          product: { id: p.id, name: p.name, sku: p.sku, barcode: p.barcode, archived: false },
          description: p.name,
          supplierSku: p.supplierSku,
          qtyOrdered: l.qtyOrdered,
          qtyReceived: 0,
          unitCostMinor: l.unitCost?.amountMinor ?? p.costMinor ?? 0,
          lineTotalMinor: 0,
        };
      }),
      receipts: [],
      allowed: { edit: true, order: true, receive: true, close: false, cancel: true, print: true },
      ...over,
    }),
  );
}

/** A PO already sent to the supplier (for the receive tests). */
export function orderedPo(world: Sprint4World, lines: { productId: string; qtyOrdered: number }[]): PurchaseOrderDetail {
  const po = { ...newPo(world, MOBILE_PARTS.id, lines), status: 'ORDERED' as const, orderedAt: T0 };
  world.pos.push(po);
  world.products = world.products.map((p) => recompute(p, world));
  return po;
}

/** A DRAFT PO (receive-only users get 404 for it, R1). */
export function draftPo(world: Sprint4World, lines: { productId: string; qtyOrdered: number }[]): PurchaseOrderDetail {
  const po = newPo(world, MOBILE_PARTS.id, lines);
  world.pos.push(po);
  return po;
}

export interface Sprint4Options {
  me: MeResponse;
  world?: Sprint4World;
  handlers?: Record<string, Handler>;
}

export interface Sprint4Api extends FakeApi {
  s4: Sprint4World;
}

/** Installs the Sprint 2/3 fake plus Sprint 4 inventory/purchasing handlers. */
export async function mockSprint4(page: Page, options: Sprint4Options): Promise<Sprint4Api> {
  const s4 = options.world ?? newSprint4World();
  let api: FakeApi | null = null;
  const perms = (): Permission[] => (api?.me ?? options.me).permissions;
  const json = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body, headers: { [SHOP_ID_HEADER]: api?.activeShopId ?? options.me.activeShop?.id ?? '' } });
  const idAt = (req: Request, i: number) => new URL(req.url()).pathname.split('/')[i]!;
  const record = (req: Request) => {
    let body: unknown = null;
    try {
      body = req.postDataJSON();
    } catch {
      body = null;
    }
    const url = new URL(req.url());
    s4.writes.push({ method: req.method(), path: url.pathname, body, idempotencyKey: req.headers()['idempotency-key'] ?? null });
    return body;
  };
  const productOut = (p: InventoryProductDetail) => withoutCost(p, perms());
  const listRow = (p: InventoryProductDetail) => {
    const { openPurchaseOrderLines: _o, ...rest } = productOut(p);
    return { ...rest, rankGroup: 'ANY', isSuggested: false };
  };
  const find = (id: string) => s4.products.find((p) => p.id === id);
  const poOut = (po: PurchaseOrderDetail) => poWithoutCost(po, perms());

  const handlers: Record<string, Handler> = {
    'GET /api/inventory/summary': (route) => json(route, 200, summary(s4, perms())),
    'GET /api/inventory/low-stock': (route) => json(route, 200, lowStock(s4)),
    'GET /api/shop/inventory-settings': (route) => json(route, 200, s4.settings),
    'PATCH /api/shop/inventory-settings': (route, req) => {
      const body = record(req) as Partial<InventorySettings>;
      s4.settings = InventorySettings.parse({ ...s4.settings, ...body, version: s4.settings.version + 1 });
      return json(route, 200, s4.settings);
    },
    'GET /api/shop/tax-mode-notice': (route) => json(route, 200, null),
    'GET /api/product-categories': (route) =>
      json(
        route,
        200,
        ProductCategoryListResponse.parse({
          items: [SCREENS, CABLES].map((c) => ({ ...c, productCount: s4.products.filter((p) => p.category?.id === c.id).length, createdAt: T0 })),
        }),
      ),
    'GET /api/products/sku-suggestion': (route, req) => {
      const kind = new URL(req.url()).searchParams.get('kind');
      const n = s4.products.filter((p) => p.kind === (kind === 'ACCESSORY' ? 'ACCESSORY' : 'PART')).length + 1;
      return json(route, 200, SkuSuggestionResponse.parse({ sku: `${kind === 'ACCESSORY' ? 'A' : 'P'}-${String(n).padStart(5, '0')}` }));
    },
    'GET /api/products/lookup': (route, req) => {
      const code = (new URL(req.url()).searchParams.get('code') ?? '').trim().toLowerCase();
      const p = s4.products.find((x) => x.barcode?.toLowerCase() === code || x.sku.toLowerCase() === code);
      return json(
        route,
        200,
        ProductLookupResponse.parse({ product: p ? productOut(p) : null, matchedBy: p ? (p.barcode?.toLowerCase() === code ? 'barcode' : 'sku') : null, isArchived: !!p?.archivedAt }),
      );
    },
    'GET /api/products': (route, req) => {
      const sp = new URL(req.url()).searchParams;
      const q = (sp.get('q') ?? '').toLowerCase();
      const stock = sp.get('stock');
      const kind = sp.get('kind');
      const items = s4.products.filter(
        (p) =>
          !p.archivedAt &&
          (!q || `${p.name} ${p.sku} ${p.barcode ?? ''}`.toLowerCase().includes(q)) &&
          (!kind || p.kind === kind) &&
          (!stock || (stock === 'low' ? p.stock.isLow : stock === 'out' ? p.stock.status === 'OUT' : stock === 'untracked' ? !p.stock.trackStock : true)),
      );
      return json(route, 200, InventoryProductListResponse.parse({ items: items.map(listRow), nextCursor: null }));
    },
    'POST /api/products': (route, req) => {
      const body = CreateInventoryProductInput.parse(record(req));
      const id = `prd_${++s4.seq}`;
      const cat = [SCREENS, CABLES].find((c) => c.id === body.categoryId) ?? null;
      const p = product({
        id,
        name: body.name,
        sku: body.sku ?? `P-${String(s4.products.length + 1).padStart(5, '0')}`,
        kind: body.kind,
        barcode: body.barcode ?? null,
        priceMinor: body.price.amountMinor,
        costMinor: body.cost?.amountMinor ?? null,
        onHand: body.trackStock ? (body.openingStock ?? 0) : null,
        reorderPoint: body.reorderPoint ?? null,
        reorderQty: body.reorderQty ?? null,
        category: cat,
      });
      s4.products.push(p);
      return json(route, 201, productOut(p));
    },
    'GET /api/products/:id': (route, req) => {
      const p = find(idAt(req, 3));
      return p ? json(route, 200, productOut(recompute(p, s4))) : json(route, 404, apiError(404, 'PRODUCT_NOT_FOUND', 'Product not found'));
    },
    'GET /api/products/:id/tickets': (route) => json(route, 200, ProductTicketUsageResponse.parse({ items: [], nextCursor: null })),
    'POST /api/products/:id/adjust': (route, req) => {
      const body = AdjustStockInput.parse(record(req));
      const p = find(idAt(req, 3))!;
      const before = p.stock.onHand ?? 0;
      const after = body.mode === 'ADD' ? before + body.quantity : body.mode === 'REMOVE' ? before - body.quantity : body.countedQuantity;
      if (body.mode === 'REMOVE' && after < 0) return json(route, 409, { ...apiError(409, 'ADJUSTMENT_BELOW_ZERO', `Only ${before} in stock`), details: { available: before } });
      setOnHand(s4, p.id, after);
      const next = find(p.id)!;
      // As the API: SET writes an ADJUSTMENT (reason CORRECTION); COUNT movements belong to stock takes.
      const mv = after === before ? null : movement(s4, next, 'ADJUSTMENT', after - before, { reason: body.mode === 'SET' ? 'CORRECTION' : body.reason, note: body.note ?? null });
      if (mv) s4.movements.unshift(mv);
      return json(route, 200, StockWriteResponse.parse({ product: productOut(next), movement: mv ? withoutCost(mv, perms()) : null, warnings: [] }));
    },
    'GET /api/stock-movements': (route, req) => {
      const productId = new URL(req.url()).searchParams.get('productId');
      const items = s4.movements.filter((m) => !productId || m.product.id === productId).map((m) => withoutCost(m, perms()));
      return json(route, 200, StockMovementListResponse.parse({ items, nextCursor: null }));
    },
    // Stock takes (as apps/api stock-counts.service: one OPEN count, lines snapshot expected at save, COUNT movements on post).
    'GET /api/stock-counts': (route) =>
      json(route, 200, StockCountListResponse.parse({ items: s4.counts.map(({ lines: _l, totals: _t, ...c }) => c), nextCursor: null })),
    'POST /api/stock-counts': (route, req) => {
      const body = CreateStockCountInput.parse(record(req));
      const open = s4.counts.find((c) => c.status === 'OPEN');
      if (open) return json(route, 409, { ...apiError(409, 'STOCK_COUNT_OPEN', 'A stock take is already open.'), details: { countId: open.id } });
      const tracked = s4.products.filter((p) => !p.archivedAt && p.stock.trackStock);
      const inScope =
        body.scope === 'LOW'
          ? tracked.filter((p) => p.stock.isLow)
          : body.scope === 'CATEGORY'
            ? tracked.filter((p) => p.category?.id === body.categoryId)
            : body.scope === 'SELECTED'
              ? s4.products.filter((p) => body.productIds?.includes(p.id))
              : tracked;
      const c = countDetail({
        id: `cnt_${++s4.seq}`,
        label: body.name ?? `Count #${s4.counts.length + 1}`,
        name: body.name ?? null,
        scope: body.scope,
        categoryId: body.categoryId ?? null,
        status: 'OPEN',
        createdBy: USER_REF,
        postedBy: null,
        postedAt: null,
        cancelledAt: null,
        version: 1,
        createdAt: new Date().toISOString(),
        lines: inScope.map((p) => ({
          productId: p.id,
          name: p.name,
          sku: p.sku,
          barcode: p.barcode,
          category: p.category?.name ?? null,
          archived: false,
          expectedAtCount: null,
          countedQty: null,
          countedAt: null,
          countedBy: null,
          variance: null,
          currentOnHand: p.stock.onHand ?? 0,
          changedSinceCount: null,
        })),
      });
      s4.counts.unshift(c);
      return json(route, 201, c);
    },
    'GET /api/stock-counts/:id': (route, req) => {
      const c = s4.counts.find((x) => x.id === idAt(req, 3));
      if (!c) return json(route, 404, apiError(404, 'NOT_FOUND', 'This stock take does not exist.'));
      // As the API: on-hand now, and how much it moved since each line was counted (AD3.4, C24).
      if (c.status === 'OPEN')
        for (const l of c.lines) {
          const onHand = find(l.productId)?.stock.onHand ?? 0;
          Object.assign(l, { currentOnHand: onHand, changedSinceCount: l.expectedAtCount === null ? null : onHand - l.expectedAtCount });
        }
      return json(route, 200, c);
    },
    'PUT /api/stock-counts/:id/lines/:productId': (route, req) => {
      const body = SaveStockCountLineInput.parse(record(req));
      const id = idAt(req, 3);
      const productId = idAt(req, 5);
      const c = s4.counts.find((x) => x.id === id)!;
      if (c.status !== 'OPEN') return json(route, 409, { ...apiError(409, 'STOCK_COUNT_NOT_OPEN', 'This count was posted.'), details: { countId: c.id, status: c.status, postedByName: c.postedBy?.name ?? null } });
      let line = c.lines.find((l) => l.productId === productId);
      if (!line) {
        const p = find(productId)!;
        line = { productId, name: p.name, sku: p.sku, barcode: p.barcode, category: p.category?.name ?? null, archived: false, expectedAtCount: null, countedQty: null, countedAt: null, countedBy: null, variance: null, currentOnHand: p.stock.onHand ?? 0, changedSinceCount: null };
        c.lines.push(line);
      }
      const onHand = find(productId)!.stock.onHand ?? 0;
      const counted = 'add' in body ? (line.countedQty ?? 0) + body.add : body.countedQty;
      Object.assign(line, { countedQty: counted, expectedAtCount: onHand, variance: counted - onHand, countedAt: new Date().toISOString(), countedBy: USER_REF, currentOnHand: onHand, changedSinceCount: 0 });
      Object.assign(c, countDetail(c));
      return json(route, 200, line);
    },
    'POST /api/stock-counts/:id/post': (route, req) => {
      const body = PostStockCountInput.parse(record(req));
      const c = s4.counts.find((x) => x.id === idAt(req, 3))!;
      if (body.version !== c.version) return json(route, 409, apiError(409, 'STALE_RECORD', 'Someone else changed this.'));
      for (const l of c.lines) {
        const target = l.countedQty ?? (body.setUncountedToZero ? 0 : null);
        if (target === null) continue;
        const p = find(l.productId)!;
        const before = p.stock.onHand ?? 0;
        if (target === before) continue;
        setOnHand(s4, p.id, target);
        s4.movements.unshift(movement(s4, find(p.id)!, 'COUNT', target - before));
      }
      Object.assign(c, { status: 'POSTED', postedBy: USER_REF, postedAt: new Date().toISOString(), version: c.version + 1 });
      return json(route, 200, countDetail(c));
    },
    'POST /api/stock-counts/:id/cancel': (route, req) => {
      record(req);
      const c = s4.counts.find((x) => x.id === idAt(req, 3))!;
      Object.assign(c, { status: 'CANCELLED', cancelledAt: new Date().toISOString(), version: c.version + 1 });
      return json(route, 200, countDetail(c));
    },
    'POST /api/products/labels/print-data': (route, req) => {
      const body = ProductLabelsInput.parse(record(req));
      const size = body.labelSize ?? '57x32';
      const labels = body.items.map((i) => {
        const p = find(i.productId)!;
        return {
          productId: p.id,
          name: p.name,
          sku: p.sku,
          barcodeValue: p.barcode ?? p.sku,
          barcodeSource: p.barcode ? 'barcode' : 'sku',
          barcodeFits: true,
          price: body.showPrice ? { amountMinor: p.priceMinor, currency: 'GBP', suffix: null } : null,
          copies: i.quantity,
        };
      });
      return json(
        route,
        200,
        ProductLabelsData.parse({
          document: 'product_labels',
          generatedAt: new Date().toISOString(),
          labelSize: size,
          shop: { name: 'Fix It Phones', country: 'GB', locale: 'en-GB', currency: 'GBP' },
          labels,
          totalLabels: labels.reduce((n, l) => n + l.copies, 0),
        }),
      );
    },
    'POST /api/products/import/preview': (route, req) => {
      const text = req.postData() ?? '';
      const mapped = text.includes('name="mapping"');
      record(req);
      return json(
        route,
        200,
        ProductImportPreviewResponse.parse({
          previewId: 'imp_1',
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          catalogueVersion: 4,
          separator: ',',
          mapping: [
            { index: 0, header: 'Item Name', target: 'name', samples: ['iPhone 14 screen', 'Lightning cable'] },
            { index: 1, header: 'Retail Price', target: 'price', samples: ['149.00', '7.99'] },
            { index: 2, header: 'Item code', target: 'sku', samples: ['P-00010', 'A-00010'] },
            { index: 3, header: 'Colour', target: 'IGNORE', samples: ['Black', 'White'] },
          ],
          mappingProblems: [],
          existing: 'update',
          counts: { create: 2, update: 0, unchanged: 0, skip: 0, error: mapped ? 1 : 0 },
          newSuppliers: [],
          newCategories: ['Screens'],
          openingStockRows: 0,
          rows: [
            { rowNumber: 2, outcome: 'CREATE', productId: null, name: 'iPhone 14 screen', sku: 'P-00010', changedFields: [], errors: [], warnings: [{ column: 'category', message: 'Row 2: New category: Screens' }] },
            { rowNumber: 3, outcome: 'CREATE', productId: null, name: 'Lightning cable', sku: 'A-00010', changedFields: [], errors: [], warnings: [] },
            ...(mapped ? [{ rowNumber: 4, outcome: 'ERROR' as const, productId: null, name: 'Bad row', sku: null, changedFields: [], errors: [{ column: 'price', message: 'Row 4: price is not a number' }], warnings: [] }] : []),
          ],
        }),
      );
    },
    'POST /api/products/import/:previewId/commit': (route, req) => {
      record(req);
      s4.products.push(
        product({ id: 'prd_ip14', name: 'iPhone 14 screen', sku: 'P-00010', priceMinor: 14900, onHand: null, category: SCREENS }),
        product({ id: 'prd_light', name: 'Lightning cable', sku: 'A-00010', kind: 'ACCESSORY', priceMinor: 799, onHand: null }),
      );
      return json(
        route,
        200,
        ProductImportCommitResponse.parse({ created: 2, updated: 0, unchanged: 0, skipped: 1, errors: 1, movements: 0, newSuppliers: 0, newCategories: 1, importBatchId: 'ib_1', errorCsvUrl: '/api/products/import/imp_1/errors.csv', catalogueVersion: 5 }),
      );
    },
    'GET /api/suppliers': (route, req) => {
      const names = new URL(req.url()).searchParams.get('names');
      if (names) return json(route, 200, SupplierNamesResponse.parse({ items: s4.suppliers.map((s) => ({ id: s.id, name: s.name, archived: !!s.archivedAt })) }));
      return json(route, 200, SupplierListResponse.parse({ items: s4.suppliers, nextCursor: null }));
    },
    'POST /api/suppliers': (route, req) => {
      const body = CreateSupplierInput.parse(record(req));
      if (s4.suppliers.some((x) => !x.archivedAt && x.name.toLowerCase() === body.name.toLowerCase()))
        return json(route, 409, apiError(409, 'SUPPLIER_DUPLICATE', 'A supplier with this name already exists.'));
      const created = supplier({
        id: `sup_${++s4.seq}`,
        name: body.name,
        contactName: body.contactName ?? null,
        email: body.email ?? null,
        phone: body.phone ?? null,
        website: body.website ?? null,
        address: body.address ?? null,
        accountNumber: body.accountNumber ?? null,
        leadTimeDays: body.leadTimeDays ?? null,
        notes: body.notes ?? null,
        preferredProductCount: 0,
      });
      s4.suppliers.push(created);
      return json(route, 201, created);
    },
    'PATCH /api/suppliers/:id': (route, req) => {
      const body = UpdateSupplierInput.parse(record(req));
      const id = idAt(req, 3);
      const cur = s4.suppliers.find((x) => x.id === id)!;
      if (body.version !== cur.version) return json(route, 409, apiError(409, 'STALE_RECORD', 'Someone else changed this.'));
      const { version: _v, ...fields } = body;
      const next = Supplier.parse({ ...cur, ...fields, version: cur.version + 1, updatedAt: new Date().toISOString() });
      s4.suppliers = s4.suppliers.map((x) => (x.id === id ? next : x));
      return json(route, 200, next);
    },
    'GET /api/suppliers/:id': (route, req) => {
      const s = s4.suppliers.find((x) => x.id === idAt(req, 3));
      return s ? json(route, 200, s) : json(route, 404, apiError(404, 'NOT_FOUND', 'Not found'));
    },
    'GET /api/purchase-orders': (route) => {
      const receiveOnly = !perms().includes('purchasing.manage');
      const items = s4.pos.filter((po) => !(receiveOnly && po.status === 'DRAFT')).map((po) => {
        const { lines: _l, receipts: _r, allowed: _a, receivedAt: _ra, cancelledAt: _c, supplierNote: _s, internalNote: _i, createdBy: _cb, ...summaryRow } = poOut(po);
        return summaryRow;
      });
      return json(route, 200, PurchaseOrderListResponse.parse({ items, nextCursor: null }));
    },
    'POST /api/purchase-orders': (route, req) => {
      const body = CreatePurchaseOrderInput.parse(record(req));
      const po = newPo(s4, body.supplierId, body.lines ?? [], { expectedAt: body.expectedAt ?? null, supplierNote: body.supplierNote ?? null });
      s4.pos.push(po);
      return json(route, 201, poOut(po));
    },
    'POST /api/purchase-orders/from-low-stock': (route, req) => {
      const body = FromLowStockInput.parse(record(req));
      const created = body.groups.map((g) => {
        const po = newPo(s4, g.supplierId, g.lines.map((l) => ({ productId: l.productId, qtyOrdered: l.quantity })));
        s4.pos.push(po);
        return { id: po.id, numberLabel: po.numberLabel, created: true, lineCount: po.lines.length };
      });
      return json(route, 201, FromLowStockResponse.parse({ purchaseOrders: created }));
    },
    'GET /api/purchase-orders/:id': (route, req) => {
      const po = s4.pos.find((x) => x.id === idAt(req, 3));
      if (!po || (po.status === 'DRAFT' && !perms().includes('purchasing.manage'))) return json(route, 404, apiError(404, 'NOT_FOUND', 'Purchase order not found'));
      return json(route, 200, poOut(po));
    },
    'POST /api/purchase-orders/:id/order': (route, req) => {
      record(req);
      const id = idAt(req, 3);
      s4.pos = s4.pos.map((po) => (po.id === id ? { ...po, status: 'ORDERED', orderedAt: new Date().toISOString(), version: po.version + 1 } : po));
      s4.products = s4.products.map((p) => recompute(p, s4));
      return json(route, 200, poOut(s4.pos.find((x) => x.id === id)!));
    },
    'POST /api/purchase-orders/:id/receipts': (route, req) => {
      const body = ReceivePurchaseOrderInput.parse(record(req));
      const id = idAt(req, 3);
      const po = s4.pos.find((x) => x.id === id)!;
      const over = body.lines.filter((l) => {
        const line = po.lines.find((x) => x.id === l.lineId)!;
        return line.qtyReceived + l.quantity > line.qtyOrdered;
      });
      if (over.length && !body.confirmOver)
        return json(route, 409, {
          ...apiError(409, 'CONFLICT', 'Some lines are more than ordered. Confirm to receive anyway.'),
          issues: over.map((l) => ({ path: ['lines', body.lines.indexOf(l), 'quantity'], message: 'More than ordered' })),
        });
      const lines = po.lines.map((l) => {
        const r = body.lines.find((x) => x.lineId === l.id);
        return r ? { ...l, qtyReceived: l.qtyReceived + r.quantity } : l;
      });
      const receiptLines = body.lines
        .filter((l) => l.quantity > 0)
        .map((l) => {
          const line = po.lines.find((x) => x.id === l.lineId)!;
          const p = find(line.product.id)!;
          setOnHand(s4, p.id, (p.stock.onHand ?? 0) + l.quantity);
          s4.movements.unshift(movement(s4, find(p.id)!, 'RECEIVE_PO', l.quantity));
          return { purchaseOrderLineId: l.lineId, productId: p.id, productName: p.name, sku: p.sku, quantity: l.quantity, unitCostMinor: line.unitCostMinor ?? null };
        });
      const receipt = { id: `rcp_${++s4.seq}`, number: po.receipts.length + 1, note: body.note ?? null, receivedBy: USER_REF, createdAt: new Date().toISOString(), lines: receiptLines };
      const status = statusAfterReceipt(lines);
      const next = poSummaryTotals({ ...po, lines, status, receipts: [...po.receipts, receipt], version: po.version + 1, receivedAt: status === 'RECEIVED' ? new Date().toISOString() : null });
      s4.pos = s4.pos.map((x) => (x.id === id ? next : x));
      s4.products = s4.products.map((p) => recompute(p, s4));
      return json(
        route,
        201,
        ReceivePurchaseOrderResponse.parse({
          purchaseOrder: poOut(next),
          receipt: poOut(next).receipts.at(-1),
          labelItems: receiptLines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
          warnings: [],
        }),
      );
    },
  };
  api = await mockSprint2(page, { me: options.me, handlers: { ...handlers, ...options.handlers } });
  return Object.assign(api, { s4 });
}
