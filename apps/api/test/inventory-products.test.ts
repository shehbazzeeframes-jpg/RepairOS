/**
 * Sprint 4 §1 products / catalogue, §5 lookup, global search products: CRUD with version checks, SKU suggestion,
 * categories, cost visibility per role (absent, not null), Sprint 3 price-list compatibility, tenant isolation.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  GlobalSearchResponse,
  InventoryProductDetail,
  InventoryProductListResponse,
  ProductListResponse,
  ProductLookupResponse,
} from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { whileLocked } from './concurrency';
import { auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { newKey } from './s2';
import { shopTeam, type ShopTeam, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let other: ShopTeam;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  [team, other] = await Promise.all([shopTeam(app, adminDb, 'US', 'Inv Products'), shopTeam(app, adminDb, 'US', 'Inv Other')]);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const COST_KEYS = ['costMinor', 'stockValueMinor'];
function expectNoCost(p: Record<string, unknown>) {
  for (const k of COST_KEYS) expect(p, k).not.toHaveProperty(k);
}

async function create(body: Record<string, unknown>, agent = team.owner.agent) {
  const res = await agent.post('/api/products').send(body);
  if (res.status !== 201) throw new Error(`create failed ${res.status} ${JSON.stringify(res.body)}`);
  return InventoryProductDetail.parse(res.body);
}

describe('create / edit / archive (PD2–PD4)', () => {
  it('archive vs a concurrent PO line add (review S4-5): the archive waits for the product lock and then refuses', async () => {
    const p = await create({ name: 'Racing part', sku: 'RACE-ARCH-1', price: usd(100) });
    const shopId = team.owner.shopId;
    const sup = await adminDb.supplier.create({ data: { shopId, name: 'Race supplier', createdByUserId: team.owner.userId } });
    const res = await whileLocked(
      adminDb,
      async (tx) => {
        // What a PO line add does (po-locks shareProducts → insert the line), left uncommitted for a moment.
        await tx.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${p.id} FOR SHARE`;
        const po = await tx.purchaseOrder.create({ data: { shopId, number: 9001, supplierId: sup.id, status: 'ORDERED', createdByUserId: team.owner.userId } });
        await tx.purchaseOrderLine.create({ data: { shopId, purchaseOrderId: po.id, position: 0, productId: p.id, description: p.name, qtyOrdered: 2, unitCostMinor: 100, lineTotalMinor: 200 } });
      },
      () => team.owner.agent.post(`/api/products/${p.id}/archive`).send({ version: p.version }),
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PRODUCT_ON_OPEN_PO');
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: p.id } })).archivedAt).toBeNull();
  });

  it('suggests SKUs per kind, creates with opening stock (IMPORT), counter moves on', async () => {
    const s1 = (await team.manager.agent.get('/api/products/sku-suggestion?kind=PART').expect(200)).body.sku as string;
    const p = await create({ name: 'Screen X', price: usd(5000), cost: usd(2000), openingStock: 4 }, team.manager.agent);
    expect(p.sku).toBe(s1);
    expect(p.stock).toMatchObject({ trackStock: true, onHand: 4, status: 'IN_STOCK' });
    expect(p.costMinor).toBe(2000);
    const s2 = (await team.manager.agent.get('/api/products/sku-suggestion?kind=PART').expect(200)).body.sku;
    expect(s2).not.toBe(s1);
    const acc = (await team.manager.agent.get('/api/products/sku-suggestion?kind=ACCESSORY').expect(200)).body.sku as string;
    expect(acc.slice(0, 3)).not.toBe(s1.slice(0, 3));
    const moves = await adminDb.stockMovement.findMany({ where: { productId: p.id } });
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ kind: 'IMPORT', quantity: 4, note: 'Opening stock', unitCostMinor: 2000 });
    expect((await auditOf(adminDb, team.owner.shopId, 'product.created')).length).toBeGreaterThan(0);
    // FD / T cannot suggest or create
    await team.frontDesk.agent.get('/api/products/sku-suggestion').expect(403);
    await team.tech.agent.post('/api/products').send({ name: 'Nope', price: usd(1) }).expect(403);
  });

  it('opening stock with Idempotency-Key is created once', async () => {
    const key = newKey();
    const body = { name: 'Idem part', sku: 'IDEM-1', price: usd(100), openingStock: 2 };
    const a = await team.owner.agent.post('/api/products').set('Idempotency-Key', key).send(body).expect(201);
    const b = await team.owner.agent.post('/api/products').set('Idempotency-Key', key).send(body).expect(201);
    expect(b.body.id).toBe(a.body.id);
    expect(await adminDb.stockMovement.count({ where: { productId: a.body.id } })).toBe(1);
    // Review S4-8: one key rule for every stock write (UUID or 8–128 URL-safe characters, as on PO receipts).
    await team.owner.agent.post('/api/products').set('Idempotency-Key', 'bad key!').send({ ...body, sku: 'IDEM-2' }).expect(400);
    await team.owner.agent.post('/api/products').set('Idempotency-Key', 'short').send({ ...body, sku: 'IDEM-2' }).expect(400);
    await team.owner.agent.post('/api/products').set('Idempotency-Key', 'dialog-key_0001').send({ ...body, sku: 'IDEM-2' }).expect(201);
  });

  it('opening stock on an untracked product is 400 VALIDATION_FAILED (review S4-9)', async () => {
    const res = await team.owner.agent.post('/api/products').send({ name: 'Untracked open', sku: 'UNTR-1', price: usd(100), trackStock: false, openingStock: 3 }).expect(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', issues: [expect.objectContaining({ path: ['openingStock'] })] });
    expect(await adminDb.product.count({ where: { shopId: team.owner.shopId, sku: 'UNTR-1' } })).toBe(0);
  });

  it('SKU and barcode uniqueness; cost on create needs view_cost; supplier needs purchasing.manage', async () => {
    await create({ name: 'Uniq', sku: 'UNIQ-1', barcode: '0123456789012', price: usd(100) });
    const dupSku = await team.owner.agent.post('/api/products').send({ name: 'Other', sku: 'uniq-1', price: usd(100) }).expect(409);
    expect(dupSku.body.code).toBe('PRODUCT_SKU_TAKEN');
    const dupBar = await team.owner.agent.post('/api/products').send({ name: 'Other', sku: 'UNIQ-2', barcode: '0123456789012', price: usd(100) }).expect(409);
    expect(dupBar.body.code).toBe('PRODUCT_BARCODE_TAKEN');
    expect(dupBar.body.details).toMatchObject({ name: 'Uniq', sku: 'UNIQ-1' });
    // Another shop may reuse both.
    await create({ name: 'Uniq', sku: 'UNIQ-1', barcode: '0123456789012', price: usd(100) }, other.owner.agent);
  });

  it('edit with version check (STALE_RECORD), tracking on with current stock writes a CORRECTION', async () => {
    const p = await create({ name: 'Edit me', sku: 'EDIT-1', price: usd(100), trackStock: false });
    expect(p.stock.onHand).toBeNull();
    const e1 = InventoryProductDetail.parse(
      (await team.owner.agent.patch(`/api/products/${p.id}`).send({ version: p.version, name: 'Edited', trackStock: true, currentStock: 7 }).expect(200)).body,
    );
    expect(e1).toMatchObject({ name: 'Edited', stock: { trackStock: true, onHand: 7 } });
    const m = await adminDb.stockMovement.findMany({ where: { productId: p.id } });
    expect(m).toMatchObject([{ kind: 'ADJUSTMENT', reason: 'CORRECTION', quantity: 7, note: 'Current stock when tracking was turned on' }]);
    const stale = await team.owner.agent.patch(`/api/products/${p.id}`).send({ version: p.version, name: 'Late' }).expect(409);
    expect(stale.body.code).toBe('STALE_RECORD');
  });

  it('archive / restore with version; archived parts are refused on tickets', async () => {
    const p = await create({ name: 'Archive me', sku: 'ARC-1', price: usd(100) });
    const a = InventoryProductDetail.parse((await team.owner.agent.post(`/api/products/${p.id}/archive`).send({ version: p.version }).expect(200)).body);
    expect(a.archivedAt).not.toBeNull();
    await team.owner.agent.post(`/api/products/${p.id}/restore`).send({ version: p.version }).expect(409);
    const r = InventoryProductDetail.parse((await team.owner.agent.post(`/api/products/${p.id}/restore`).send({ version: a.version }).expect(200)).body);
    expect(r.archivedAt).toBeNull();
    // Sprint 3 body-less archive still works
    await team.owner.agent.post(`/api/products/${p.id}/archive`).expect(200);
    expect((await auditOf(adminDb, team.owner.shopId, 'product.restored')).length).toBeGreaterThan(0);
  });

  it('average cost edit: cost roles only, note required, audited, no movement', async () => {
    const p = await create({ name: 'Costly', sku: 'COST-1', price: usd(1000), cost: usd(300) });
    await team.frontDesk.agent.post(`/api/products/${p.id}/cost`).send({ version: p.version, cost: usd(350), note: 'Invoice' }).expect(403);
    await team.manager.agent.post(`/api/products/${p.id}/cost`).send({ version: p.version, cost: usd(350) }).expect(400);
    const c = (await team.manager.agent.post(`/api/products/${p.id}/cost`).send({ version: p.version, cost: usd(350), note: 'Invoice' }).expect(200)).body;
    expect(c.costMinor).toBe(350);
    expect(await adminDb.stockMovement.count({ where: { productId: p.id } })).toBe(0);
    const audit = await auditOf(adminDb, team.owner.shopId, 'product.cost_changed');
    expect(audit[0]).toMatchObject({ before: { costMinor: 300 }, after: { costMinor: 350 } });
  });
});

describe('reads: cost visibility, filters, lookup, search', () => {
  it('cost fields are absent (not null) for FD and T on list, detail and lookup', async () => {
    const p = await create({ name: 'Secret cost', sku: 'SEC-1', barcode: '5000000000017', price: usd(1000), cost: usd(400), openingStock: 1 });
    for (const m of [team.frontDesk, team.tech]) {
      const d = (await m.agent.get(`/api/products/${p.id}`).expect(200)).body;
      expectNoCost(d);
      const list = (await m.agent.get('/api/products?q=Secret').expect(200)).body;
      expect(list.items.length).toBeGreaterThan(0);
      for (const it of list.items) expectNoCost(it);
      const l = (await m.agent.get('/api/products/lookup?code=5000000000017').expect(200)).body;
      expect(l.matchedBy).toBe('barcode');
      expectNoCost(l.product);
    }
    for (const m of [team.owner, team.manager]) {
      expect((await m.agent.get(`/api/products/${p.id}`).expect(200)).body.costMinor).toBe(400);
    }
  });

  it('list filters: stock status, category, kind, archived, q; Sprint 3 shape still parses', async () => {
    const cat = (await team.owner.agent.post('/api/product-categories').send({ name: 'Batteries' }).expect(201)).body;
    const low = await create({ name: 'Filter battery', sku: 'FLT-1', price: usd(100), openingStock: 1, reorderPoint: 2, categoryId: cat.id });
    const out = await create({ name: 'Filter cable', sku: 'FLT-2', price: usd(100), kind: 'ACCESSORY' });
    const untracked = await create({ name: 'Filter glue', sku: 'FLT-3', price: usd(100), trackStock: false });
    const get = async (q: string) => InventoryProductListResponse.parse((await team.tech.agent.get(`/api/products?q=Filter&${q}`).expect(200)).body).items.map((i) => i.id);
    expect(await get('stock=low')).toEqual([low.id]);
    expect(await get('stock=out')).toEqual([out.id]);
    expect(await get('stock=untracked')).toEqual([untracked.id]);
    expect(await get(`categoryId=${cat.id}`)).toEqual([low.id]);
    expect((await get('categoryId=none')).sort()).toEqual([out.id, untracked.id].sort());
    expect(await get('kind=ACCESSORY')).toEqual([out.id]);
    await team.owner.agent.post(`/api/products/${out.id}/archive`).expect(200);
    expect(await get('archived=archived')).toEqual([out.id]);
    expect(await get('archived=true')).toEqual([out.id]); // Sprint 3 query
    // Sprint 3 price list parses the response with its own schema.
    const s3 = ProductListResponse.safeParse((await team.owner.agent.get('/api/products?q=Filter').expect(200)).body);
    expect(s3.success).toBe(true);
    // paging
    const page1 = (await team.owner.agent.get('/api/products?limit=1').expect(200)).body;
    expect(page1.items).toHaveLength(1);
    const page2 = (await team.owner.agent.get(`/api/products?limit=1&cursor=${page1.nextCursor}`).expect(200)).body;
    expect(page2.items[0].id).not.toBe(page1.items[0].id);
  });

  it('Sprint 3 legacy body: deviceType/brand/model becomes compatible model 0', async () => {
    const p = InventoryProductDetail.parse(
      (await team.owner.agent.post('/api/products').send({ name: 'Legacy glass', sku: 'LEG-1', price: usd(100), deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' }).expect(201)).body,
    );
    expect(p.compatibleModels).toEqual([{ deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' }]);
    // Review S4-9: the legacy PATCH `cost` is a hand correction like POST /:id/cost: note required, version checked,
    // `product.cost_changed` audited.
    const noNote = await team.owner.agent.patch(`/api/products/${p.id}`).send({ version: p.version, cost: usd(120) }).expect(400);
    expect(noNote.body).toMatchObject({ code: 'VALIDATION_FAILED', issues: [{ path: ['costNote'], message: 'Add a note for the cost change' }] });
    await team.owner.agent.patch(`/api/products/${p.id}`).send({ version: p.version + 5, cost: usd(120), costNote: 'Supplier invoice' }).expect(409);
    const e = (await team.owner.agent.patch(`/api/products/${p.id}`).send({ version: p.version, cost: usd(120), costNote: 'Supplier invoice' }).expect(200)).body;
    expect(e.costMinor).toBe(120);
    expect(e.version).toBe(p.version + 1);
    const audits = (await auditOf(adminDb, team.owner.shopId, 'product.cost_changed')).filter((a) => a.entityId === p.id);
    expect(audits).toEqual([expect.objectContaining({ before: { costMinor: null }, after: { costMinor: 120 } })]);
    await team.frontDesk.agent.patch(`/api/products/${p.id}`).send({ version: e.version, cost: usd(1), costNote: 'Nope nope' }).expect(403);
  });

  it('lookup by barcode variants and SKU (case-insensitive), archived flagged; unknown → null', async () => {
    const p = await create({ name: 'Scan me', sku: 'SCAN-1', barcode: '012345678905', price: usd(100) });
    const byEan = ProductLookupResponse.parse((await team.tech.agent.get('/api/products/lookup?code=0012345678905').expect(200)).body);
    expect(byEan).toMatchObject({ matchedBy: 'barcode', isArchived: false });
    expect(byEan.product?.id).toBe(p.id);
    const bySku = ProductLookupResponse.parse((await team.tech.agent.get('/api/products/lookup?code=scan-1').expect(200)).body);
    expect(bySku.matchedBy).toBe('sku');
    await team.owner.agent.post(`/api/products/${p.id}/archive`).expect(200);
    expect((await team.tech.agent.get('/api/products/lookup?code=SCAN-1').expect(200)).body.isArchived).toBe(true);
    expect((await team.tech.agent.get('/api/products/lookup?code=NOPE-404').expect(200)).body).toEqual({ product: null, matchedBy: null, isArchived: false });
    // other shop: not found
    expect((await other.owner.agent.get('/api/products/lookup?code=SCAN-1').expect(200)).body.product).toBeNull();
  });

  it('global search: products[] with exact SKU match first (inventory.view)', async () => {
    const p = await create({ name: 'Searchable flex', sku: 'SRCH-1', price: usd(100) });
    const r = GlobalSearchResponse.parse((await team.tech.agent.get('/api/search?q=SRCH-1').expect(200)).body);
    expect(r.products?.[0]).toMatchObject({ id: p.id, isExactMatch: true, status: 'OUT', onHand: 0 });
    const fuzzy = GlobalSearchResponse.parse((await team.tech.agent.get('/api/search?q=searchable').expect(200)).body);
    expect(fuzzy.products?.map((x) => x.id)).toContain(p.id);
    expect(fuzzy.products?.find((x) => x.id === p.id)?.isExactMatch).toBe(false);
    const theirs = GlobalSearchResponse.parse((await other.owner.agent.get('/api/search?q=SRCH-1').expect(200)).body);
    expect(theirs.products ?? []).toHaveLength(0);
  });

  it('"Used on tickets" needs tickets.view; unknown / other shop → 404', async () => {
    const p = await create({ name: 'Usage', sku: 'USE-1', price: usd(100) });
    expect((await team.tech.agent.get(`/api/products/${p.id}/tickets`).expect(200)).body).toEqual({ items: [], nextCursor: null });
    await other.owner.agent.get(`/api/products/${p.id}/tickets`).expect(404);
  });
});

describe('categories (PD5)', () => {
  it('CRUD, duplicate names, delete in use needs moveProducts; FD/T read only', async () => {
    const c = (await team.manager.agent.post('/api/product-categories').send({ name: 'Screens' }).expect(201)).body;
    expect((await team.manager.agent.post('/api/product-categories').send({ name: 'screens' }).expect(409)).body.code).toBe('CATEGORY_DUPLICATE');
    await team.frontDesk.agent.post('/api/product-categories').send({ name: 'Nope' }).expect(403);
    const list = (await team.tech.agent.get('/api/product-categories').expect(200)).body;
    expect(list.items.map((x: { name: string }) => x.name)).toContain('Screens');
    const r = (await team.manager.agent.patch(`/api/product-categories/${c.id}`).send({ name: 'Displays' }).expect(200)).body;
    expect(r.name).toBe('Displays');
    const p = await create({ name: 'In cat', sku: 'CAT-1', price: usd(100), categoryId: c.id });
    expect((await team.manager.agent.delete(`/api/product-categories/${c.id}`).expect(409)).body.details).toEqual({ productCount: 1 });
    await team.manager.agent.delete(`/api/product-categories/${c.id}?moveProducts=true`).expect(204);
    expect((await team.owner.agent.get(`/api/products/${p.id}`).expect(200)).body.category).toBeNull();
    // other shop's category → 404
    const theirs = (await other.owner.agent.post('/api/product-categories').send({ name: 'Theirs' }).expect(201)).body;
    await team.owner.agent.patch(`/api/product-categories/${theirs.id}`).send({ name: 'Mine' }).expect(404);
    await team.owner.agent.post('/api/products').send({ name: 'X', sku: 'CAT-X', price: usd(1), categoryId: theirs.id }).expect(404);
  });
});

describe('catalogue version (products counter, CSV import STALE_RECORD check)', () => {
  it('every product / category write bumps the shop’s products counter; reads do not', async () => {
    const version = async () => (await adminDb.shopCounter.findFirst({ where: { shopId: team.owner.shopId, name: 'products' } }))?.value ?? 0;
    const o = team.owner.agent;
    let v = await version();
    const step = async (label: string, fn: () => Promise<unknown>, bumps = true) => {
      await fn();
      const now = await version();
      expect(now, label).toBe(bumps ? v + 1 : v);
      v = now;
    };
    let p = await create({ name: 'Versioned', sku: 'VER-1', price: usd(100), trackStock: false });
    v = await version();
    await step('edit', async () => (p = InventoryProductDetail.parse((await o.patch(`/api/products/${p.id}`).send({ version: p.version, name: 'Versioned 2' }).expect(200)).body)));
    await step('cost', async () => (p = InventoryProductDetail.parse((await o.post(`/api/products/${p.id}/cost`).send({ version: p.version, cost: usd(5), note: 'Invoice' }).expect(200)).body)));
    await step('tracking on via adjust', () => o.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 1, reason: 'FOUND' }).expect(200));
    await step('adjust of a tracked product', () => o.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 1, reason: 'FOUND' }).expect(200), false);
    await step('archive', () => o.post(`/api/products/${p.id}/archive`).expect(200));
    await step('restore', () => o.post(`/api/products/${p.id}/restore`).expect(200));
    await step('category', () => o.post('/api/product-categories').send({ name: 'Versioned cat' }).expect(201));
    await step('read', () => o.get(`/api/products/${p.id}`).expect(200), false);
  });
});

describe('tenant isolation', () => {
  it('another shop’s product ids are 404 on every product route', async () => {
    const p = await create({ name: 'Mine only', sku: 'ISO-1', price: usd(100) });
    const o = other.owner.agent;
    await o.get(`/api/products/${p.id}`).expect(404);
    await o.patch(`/api/products/${p.id}`).send({ version: p.version, name: 'Hijack' }).expect(404);
    await o.post(`/api/products/${p.id}/archive`).send({ version: p.version }).expect(404);
    await o.post(`/api/products/${p.id}/restore`).send({ version: p.version }).expect(404);
    await o.post(`/api/products/${p.id}/cost`).send({ version: p.version, cost: usd(1), note: 'Hijack' }).expect(404);
    const list = (await o.get('/api/products?q=Mine only').expect(200)).body;
    expect(list.items).toHaveLength(0);
  });
});
