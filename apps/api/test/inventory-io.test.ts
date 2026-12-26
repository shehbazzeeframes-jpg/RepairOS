/**
 * Sprint 4 integrations (real Postgres, app role + RLS):
 *  - label print data for products and for a PO receipt (§6 LB1): prices + market suffix, label size, permissions,
 *    cross-shop 404s;
 *  - product CSV import/export (§10 IM1/IM2): auto-mapping, preview outcomes, commit, opening stock once (IMPORT
 *    movements), idempotent re-import of the shop's own export, skip mode, stale/expired previews, error CSV, cost
 *    column only with `inventory.view_cost`;
 *  - low-stock digest (§9 LS3, C31/C32, R2): recipients, content without costs, once per shop-local date (hourly and
 *    catch-up), DST days in America/New_York, noise rule, the daily cron step, the staging /dev/outbox;
 *  - stock integrity check: mismatches logged and audited once.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  autoMapProductCsv,
  hasPermission,
  labelPriceSuffix,
  localDateInZone,
  type ProductImportCommitResponse,
  type ProductImportPreviewResponse,
  type ProductLabelsData,
  zonedParts,
} from '@repairos/contracts';
import { applyStockMovements, type Prisma, PrismaClient, type StockMove, tenantDb } from '@repairos/db';
import type { EmailMessage } from '@repairos/email';
import { lowStockRows, runLowStockDigestForShop, runStockIntegrityCheck } from '@repairos/notifications';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../src/auth/auth-context';
import { ProductCsvService } from '../src/inventory-io/product-csv.service';
import { whileLockedThen } from './concurrency';
import { JobsService } from '../src/jobs/jobs.service';
import type { InlineTransport } from '../src/jobs/transport';
import { addMember, auditOf, emailsTo, type Member, ownerWithShop, type OwnerWithShop } from './fixtures';
import { type Agent, agentFor, APP_URL, createTestApp, signUp, testConfig, uniqueEmail } from './helpers';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let us: OwnerWithShop;
let usManager: Member;
let usDesk: Member;
let usTech: Member;
let uk: OwnerWithShop;

let seq = 0;
async function product(o: { shopId: string; userId: string }, extra: Record<string, unknown> = {}) {
  seq += 1;
  return adminDb.product.create({
    data: { shopId: o.shopId, name: `Item ${seq}`, sku: `IO-${seq}`, priceMinor: 1999, createdByUserId: o.userId, searchText: `item ${seq}`, trackStock: true, ...extra },
  });
}
const move = (o: { shopId: string; userId: string }, moves: StockMove[]) =>
  tenantDb(appDb, { shopId: o.shopId, userId: o.userId }).tx((tx) => applyStockMovements(tx, { shopId: o.shopId, userId: o.userId }, moves));

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  us = await ownerWithShop(app, { country: 'US', shopName: 'IO US' });
  [usManager, usDesk, usTech] = await Promise.all([
    addMember(app, adminDb, us.shopId, 'MANAGER', 'Maria Manager'),
    addMember(app, adminDb, us.shopId, 'FRONT_DESK', 'Frank Desk'),
    addMember(app, adminDb, us.shopId, 'TECHNICIAN', 'Tina Tech'),
  ]);
  uk = await ownerWithShop(app, { country: 'GB', shopName: 'IO UK' });
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

// ------------------------------------------------------------------------------------------------------- labels

describe('label print data (§6 LB1)', () => {
  it('products: barcode or SKU, copies, price with the market suffix (accessories by default), shop label size', async () => {
    const part = await product(us, { name: 'iPhone 13 screen', barcode: '0194252707234' });
    const acc = await product(us, { name: 'USB-C cable', kind: 'ACCESSORY', priceMinor: 999 });
    const res = await us.agent
      .post('/api/products/labels/print-data')
      .send({ items: [{ productId: part.id, quantity: 2 }, { productId: acc.id, quantity: 3 }] })
      .expect(200);
    const data = res.body as ProductLabelsData;
    expect(data).toMatchObject({ document: 'product_labels', labelSize: '57x32', totalLabels: 5, shop: { name: 'IO US', country: 'US', currency: 'USD' } });
    expect(data.labels[0]).toMatchObject({ productId: part.id, barcodeValue: '0194252707234', barcodeSource: 'barcode', barcodeFits: true, price: null, copies: 2 });
    expect(data.labels[1]).toMatchObject({ productId: acc.id, barcodeValue: acc.sku, barcodeSource: 'sku', price: { amountMinor: 999, currency: 'USD', suffix: labelPriceSuffix('US', false) }, copies: 3 });
    expect(JSON.stringify(data)).not.toMatch(/cost/i);

    await adminDb.shopPrintSettings.updateMany({ where: { shopId: us.shopId }, data: { labelSize: '51x25' } });
    const small = (await us.agent.post('/api/products/labels/print-data').send({ items: [{ productId: part.id, quantity: 1 }], showPrice: true }).expect(200)).body as ProductLabelsData;
    expect(small.labelSize).toBe('51x25');
    expect(small.labels[0]!.price).toMatchObject({ amountMinor: 1999 });
    const override = (await us.agent.post('/api/products/labels/print-data').send({ items: [{ productId: part.id, quantity: 1 }], labelSize: '57x32' }).expect(200)).body as ProductLabelsData;
    expect(override.labelSize).toBe('57x32');
  });

  it('GB shop with exclusive prices says "excl. VAT"; a long code does not fit 51x25', async () => {
    await adminDb.shop.update({ where: { id: uk.shopId }, data: { pricesIncludeTax: false } });
    const p = await product(uk, { kind: 'ACCESSORY', barcode: 'SUPPLIER-LONG-CODE-ABCDEFGHIJKLMNOP-0001' });
    const data = (await uk.agent.post('/api/products/labels/print-data').send({ items: [{ productId: p.id, quantity: 1 }], labelSize: '51x25' }).expect(200)).body as ProductLabelsData;
    expect(data.labels[0]).toMatchObject({ barcodeFits: false, price: { currency: 'GBP', suffix: 'excl. VAT' } });
  });

  it('every role with inventory.view may print; another shop’s product is 404; bad input is 400', async () => {
    const p = await product(us);
    for (const m of [usManager, usDesk, usTech]) {
      await m.agent.post('/api/products/labels/print-data').send({ items: [{ productId: p.id, quantity: 1 }] }).expect(200);
    }
    await uk.agent.post('/api/products/labels/print-data').send({ items: [{ productId: p.id, quantity: 1 }] }).expect(404);
    await us.agent.post('/api/products/labels/print-data').send({ items: [{ productId: p.id, quantity: 101 }] }).expect(400);
    await us.agent.post('/api/products/labels/print-data').send({ items: [] }).expect(400);
  });

  it('PO receipt: one row per received product, copies = units received; FD (purchasing.receive) may print', async () => {
    const supplier = await adminDb.supplier.create({ data: { shopId: us.shopId, name: `Receipt Co ${seq}`, createdByUserId: us.userId } });
    const [a, b] = [await product(us, { name: 'Battery' }), await product(us, { name: 'Case', kind: 'ACCESSORY' })];
    const po = await adminDb.purchaseOrder.create({ data: { shopId: us.shopId, number: 9000 + seq, supplierId: supplier.id, status: 'PARTIALLY_RECEIVED', createdByUserId: us.userId } });
    const lines = await Promise.all(
      [b, a].map((p, position) =>
        adminDb.purchaseOrderLine.create({ data: { shopId: us.shopId, purchaseOrderId: po.id, position, productId: p.id, description: p.name, qtyOrdered: 5, qtyReceived: 3, unitCostMinor: 500, lineTotalMinor: 2500 } }),
      ),
    );
    const receipt = await adminDb.purchaseOrderReceipt.create({ data: { shopId: us.shopId, purchaseOrderId: po.id, number: 1, receivedByUserId: us.userId } });
    await move(us, [
      { productId: b.id, kind: 'RECEIVE_PO', quantity: 3, unitCostMinor: 500, purchaseOrderId: po.id, purchaseOrderLineId: lines[0]!.id, receiptId: receipt.id },
      { productId: a.id, kind: 'RECEIVE_PO', quantity: 1, unitCostMinor: 500, purchaseOrderId: po.id, purchaseOrderLineId: lines[1]!.id, receiptId: receipt.id },
    ]);
    const path = `/api/purchase-orders/${po.id}/receipts/${receipt.id}/labels/print-data`;
    expect(hasPermission('FRONT_DESK', 'purchasing.receive')).toBe(true);
    const data = (await usDesk.agent.post(path).send({}).expect(200)).body as ProductLabelsData;
    expect(data.labels.map((l) => [l.productId, l.copies])).toEqual([
      [b.id, 3],
      [a.id, 1],
    ]);
    expect(data.labels[0]!.price).not.toBeNull(); // accessory
    expect(data.labels[1]!.price).toBeNull(); // part
    await us.agent.post(path).send({ showPrice: false }).expect(200);
    await uk.agent.post(path).send({}).expect(404);
    await us.agent.post(`/api/purchase-orders/${po.id}/receipts/nope/labels/print-data`).send({}).expect(404);
  });
});

// ------------------------------------------------------------------------------------------------------- CSV

const csvFile = (lines: string[]) => Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
function previewOf(agent: Agent, file: Buffer, fields: Record<string, string> = {}) {
  let req = agent.post('/api/products/import/preview');
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.attach('file', file, { filename: 'products.csv', contentType: 'text/csv' });
}
const csvParser = (res: request.Response, cb: (err: Error | null, body: string) => void) => {
  let s = '';
  res.setEncoding('utf8');
  res.on('data', (c: string) => (s += c));
  res.on('end', () => cb(null, s));
};

describe('product CSV import / export (§10)', () => {
  let shop: OwnerWithShop;
  beforeAll(async () => {
    shop = await ownerWithShop(app, { country: 'US', shopName: 'CSV US' });
  });

  it('template: the import columns with example rows; FD/tech may not import', async () => {
    const res = await shop.agent.get('/api/products/import-template.csv').buffer(true).parse(csvParser).expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const body = res.body as string;
    expect(body.startsWith('\uFEFFsku,name,kind,category,barcode,price,cost,')).toBe(true);
    expect(body).toContain('iPhone 13 screen (OLED)');
    await usDesk.agent.get('/api/products/import-template.csv').expect(403);
    await usTech.agent.get('/api/products/export.csv').expect(403);
    await previewOf(usDesk.agent, csvFile(['name,price', 'x,1'])).expect(403);
  });

  let firstPreview: ProductImportPreviewResponse;
  const foreign = csvFile([
    'Item Code,Item Name,Category,UPC,Retail Price,Unit Cost,Qty,Vendor,Compatible Models,Notes',
    'MP-1,iPhone 13 screen,Screens,0194252707299,129.00,58.00,4,Mobile Sentrix,PHONE:Apple:iPhone 13,ignored',
    ',Screen adhesive,,,0,,,,,',
    'MP-2,USB-C cable,Cables,,9.99,2.10,25,Mobile Sentrix,,',
    'MP-3,Bad price,,,abc,,,,,',
    'MP-2,Duplicate SKU,,,1,,,,,',
  ]);

  it('preview auto-maps synonyms, classifies rows, lists new suppliers/categories; nothing is written', async () => {
    const before = await adminDb.product.count({ where: { shopId: shop.shopId } });
    const res = await previewOf(shop.agent, foreign).expect(200);
    firstPreview = res.body as ProductImportPreviewResponse;
    const targets = Object.fromEntries(firstPreview.mapping.map((m) => [m.header, m.target]));
    expect(targets).toMatchObject({ 'Item Code': 'sku', 'Item Name': 'name', UPC: 'barcode', 'Retail Price': 'price', 'Unit Cost': 'cost', Qty: 'opening_stock', Vendor: 'supplier', Notes: 'IGNORE' });
    expect(firstPreview.mapping.find((m) => m.header === 'Item Name')!.samples).toEqual(['iPhone 13 screen', 'Screen adhesive', 'USB-C cable']);
    expect(firstPreview.mappingProblems).toEqual([]);
    // MP-2 appears twice → both rows are errors; MP-3 has a bad price.
    expect(firstPreview.counts).toEqual({ create: 2, update: 0, unchanged: 0, skip: 0, error: 3 });
    expect(firstPreview.rows[3]!.errors[0]!.message).toBe("Row 5: price 'abc' is not a number");
    expect(firstPreview.rows[4]!.errors[0]!.message).toMatch(/^Row 6: this SKU appears more than once in the file/);
    expect(firstPreview.newSuppliers).toEqual(['Mobile Sentrix']);
    expect(firstPreview.newCategories).toEqual(['Screens']);
    expect(firstPreview.openingStockRows).toBe(1);
    expect(firstPreview.existing).toBe('update');
    expect(await adminDb.product.count({ where: { shopId: shop.shopId } })).toBe(before);
  });

  it('error CSV lists the error rows as uploaded plus an errors column', async () => {
    const res = await shop.agent.get(`/api/products/import/${firstPreview.previewId}/errors.csv`).buffer(true).parse(csvParser).expect(200);
    const lines = (res.body as string).replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    expect(lines[0]).toBe('Item Code,Item Name,Category,UPC,Retail Price,Unit Cost,Qty,Vendor,Compatible Models,Notes,errors');
    expect(lines).toHaveLength(4);
    expect(lines.join('\n')).toContain("MP-3,Bad price,,,abc,,,,,,Row 5: price 'abc' is not a number");
  });

  it('commit creates products, supplier, category and one IMPORT movement; opening stock sets the average', async () => {
    const res = await shop.agent.post(`/api/products/import/${firstPreview.previewId}/commit`).expect(200);
    const out = res.body as ProductImportCommitResponse;
    expect(out).toMatchObject({ created: 2, updated: 0, unchanged: 0, skipped: 0, errors: 3, movements: 1, newSuppliers: 1, newCategories: 1 });
    expect(out.errorCsvUrl).toBe(`/api/products/import/${firstPreview.previewId}/errors.csv`);
    expect(out.catalogueVersion).toBe(firstPreview.catalogueVersion + 1);
    const screen = await adminDb.product.findFirstOrThrow({ where: { shopId: shop.shopId, sku: 'MP-1' } });
    expect(screen).toMatchObject({ name: 'iPhone 13 screen', priceMinor: 12900, costMinor: 5800, barcode: '0194252707299', trackStock: true, deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' });
    expect(await adminDb.productCompatibleModel.count({ where: { productId: screen.id } })).toBe(1);
    const moves = await adminDb.stockMovement.findMany({ where: { shopId: shop.shopId } });
    expect(moves).toEqual([expect.objectContaining({ productId: screen.id, kind: 'IMPORT', quantity: 4, unitCostMinor: 5800, importBatchId: out.importBatchId })]);
    expect((await adminDb.stockLevel.findFirstOrThrow({ where: { productId: screen.id } })).onHand).toBe(4);
    const adhesive = await adminDb.product.findFirstOrThrow({ where: { shopId: shop.shopId, name: 'Screen adhesive' } });
    expect(adhesive.sku).toBe('P-00001');
    expect((await adminDb.shopInventorySettings.findFirstOrThrow({ where: { shopId: shop.shopId } })).nextSkuNumber).toBe(2);
    const [audit] = await auditOf(adminDb, shop.shopId, 'products.imported');
    expect(audit).toMatchObject({ actorUserId: shop.userId, entityType: 'Shop', entityId: shop.shopId, after: { created: 2, updated: 0, unchanged: 0, skipped: 0, errors: 3, movements: 1, newSuppliers: 1, newCategories: 1, importBatchId: out.importBatchId } });
    // A repeated commit returns the same result and writes nothing.
    expect((await shop.agent.post(`/api/products/import/${firstPreview.previewId}/commit`).expect(200)).body).toEqual(out);
    expect(await adminDb.stockMovement.count({ where: { shopId: shop.shopId } })).toBe(1);
  });

  it('re-importing the same file: opening stock is applied once (warning), same rows are Unchanged', async () => {
    const p = (await previewOf(shop.agent, foreign).expect(200)).body as ProductImportPreviewResponse;
    expect(p.counts).toEqual({ create: 0, update: 0, unchanged: 2, skip: 0, error: 3 });
    expect(p.openingStockRows).toBe(0);
    expect(p.rows[0]!.warnings.map((w) => w.message)).toContain('Row 2: opening_stock ignored: product already has stock history – use a stock take');
    expect(p.newSuppliers).toEqual([]);
    const out = (await shop.agent.post(`/api/products/import/${p.previewId}/commit`).expect(200)).body as ProductImportCommitResponse;
    expect(out).toMatchObject({ created: 0, updated: 0, unchanged: 2, movements: 0 });
    expect(await adminDb.stockMovement.count({ where: { shopId: shop.shopId } })).toBe(1);
  });

  it('export → import gives "0 created, 0 updated" (C34), incl. archived products and suppliers', async () => {
    const extra = await product(shop, { name: 'Archived part', archivedAt: new Date(), reorderPoint: 2, reorderQty: 5, supplierSku: 'X-1' });
    const old = await adminDb.supplier.create({ data: { shopId: shop.shopId, name: 'Old Supplier', archivedAt: new Date(), createdByUserId: shop.userId } });
    await adminDb.product.update({ where: { id: extra.id }, data: { preferredSupplierId: old.id } });
    const res = await shop.agent.get('/api/products/export.csv').buffer(true).parse(csvParser).expect(200);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="products-\d{4}-\d{2}-\d{2}\.csv"/);
    const body = res.body as string;
    const header = body.replace(/^\uFEFF/, '').split(/\r?\n/)[0]!;
    expect(header).toBe('sku,name,kind,category,barcode,price,cost,tax_class,track_stock,reorder_point,reorder_qty,supplier,supplier_sku,compatible_models,opening_stock,active,on_hand,on_order');
    expect(body).toContain('MP-1,iPhone 13 screen,part,Screens,0194252707299,129.00,58.00,goods,yes,,,Mobile Sentrix,,PHONE:Apple:iPhone 13,,yes,4,0');
    expect(body).toContain(`${extra.sku},Archived part,part,,,19.99,,goods,yes,2,5,Old Supplier,X-1,,,no,0,0`);
    const auto = autoMapProductCsv(header.split(','));
    expect(auto.filter((m) => m.target === 'EXPORT_ONLY').map((m) => m.header)).toEqual(['on_hand', 'on_order']);
    const p = (await previewOf(shop.agent, Buffer.from(body, 'utf8')).expect(200)).body as ProductImportPreviewResponse;
    expect(p.counts).toMatchObject({ create: 0, update: 0, error: 0 });
    expect(p.newSuppliers).toEqual([]);
    const out = (await shop.agent.post(`/api/products/import/${p.previewId}/commit`).expect(200)).body as ProductImportCommitResponse;
    expect(out).toMatchObject({ created: 0, updated: 0, newSuppliers: 0, newCategories: 0, movements: 0 });
  });

  it('updates only the columns with a value; skip mode skips existing SKUs; explicit mapping', async () => {
    const file = csvFile(['sku;name;price;reorder point;fits', 'MP-1;iPhone 13 screen;139.00;3;', 'NEW-9;Brand new;5;;PHONE:Samsung']);
    const p = (await previewOf(shop.agent, file).expect(200)).body as ProductImportPreviewResponse;
    expect(p.separator).toBe(';');
    expect(p.rows[0]).toMatchObject({ outcome: 'UPDATE', changedFields: ['price', 'reorder_point'] });
    const skip = (await previewOf(shop.agent, file, { existing: 'skip' }).expect(200)).body as ProductImportPreviewResponse;
    expect(skip.counts).toMatchObject({ create: 1, skip: 1, update: 0 });
    // Map "fits" explicitly and ignore the reorder point.
    const mapping = JSON.stringify([
      { index: 0, header: 'sku', target: 'sku' },
      { index: 1, header: 'name', target: 'name' },
      { index: 2, header: 'price', target: 'price' },
      { index: 3, header: 'reorder point', target: 'IGNORE' },
      { index: 4, header: 'fits', target: 'compatible_models' },
    ]);
    const mapped = (await previewOf(shop.agent, file, { mapping }).expect(200)).body as ProductImportPreviewResponse;
    expect(mapped.rows[0]!.changedFields).toEqual(['price']);
    const out = (await shop.agent.post(`/api/products/import/${mapped.previewId}/commit`).expect(200)).body as ProductImportCommitResponse;
    expect(out).toMatchObject({ created: 1, updated: 1 });
    const screen = await adminDb.product.findFirstOrThrow({ where: { shopId: shop.shopId, sku: 'MP-1' } });
    expect(screen).toMatchObject({ priceMinor: 13900, costMinor: 5800, barcode: '0194252707299', reorderPoint: null, version: 2 });
    expect(await adminDb.productCompatibleModel.count({ where: { productId: screen.id } })).toBe(1);
    const fresh = await adminDb.product.findFirstOrThrow({ where: { shopId: shop.shopId, sku: 'NEW-9' } });
    expect(await adminDb.productCompatibleModel.findMany({ where: { productId: fresh.id }, select: { deviceType: true, brand: true, model: true } })).toEqual([{ deviceType: 'PHONE', brand: 'Samsung', model: null }]);
  });

  it('mapping and file problems: IMPORT_MAPPING_INVALID, CSV_INVALID, mapping without price is reported', async () => {
    const file = csvFile(['Title,Amount', 'x,1']);
    const auto = (await previewOf(shop.agent, file).expect(200)).body as ProductImportPreviewResponse;
    expect(auto.mappingProblems).toEqual(['Match a column to Price to continue']);
    expect(auto.rows).toEqual([]);
    expect((await shop.agent.post(`/api/products/import/${auto.previewId}/commit`).expect(400)).body.code).toBe('IMPORT_MAPPING_INVALID');
    expect((await previewOf(shop.agent, file, { mapping: '{nope' }).expect(400)).body.code).toBe('IMPORT_MAPPING_INVALID');
    const bad = JSON.stringify([{ index: 7, header: 'x', target: 'name' }, { index: 1, header: 'Amount', target: 'price' }]);
    expect((await previewOf(shop.agent, file, { mapping: bad }).expect(400)).body.code).toBe('IMPORT_MAPPING_INVALID');
    expect((await previewOf(shop.agent, csvFile(['name,price'])).expect(400)).body).toMatchObject({ code: 'CSV_INVALID', message: "This file can't be imported: there are no rows to import" });
    expect((await previewOf(shop.agent, Buffer.alloc(2 * 1024 * 1024 + 10, 'a')).expect(413)).body.code).toBe('FILE_TOO_LARGE');
  });

  it('stale: another product write after the preview → 409 STALE_RECORD; unknown preview → 410; other user → 404', async () => {
    const p = (await previewOf(shop.agent, csvFile(['name,price', 'Stale thing,1'])).expect(200)).body as ProductImportPreviewResponse;
    await adminDb.shopCounter.updateMany({ where: { shopId: shop.shopId, name: 'products' }, data: { value: { increment: 1 } } });
    expect((await shop.agent.post(`/api/products/import/${p.previewId}/commit`).expect(409)).body.code).toBe('STALE_RECORD');
    expect((await shop.agent.post('/api/products/import/00000000-0000-4000-8000-000000000000/commit').expect(410)).body.code).toBe('IMPORT_PREVIEW_EXPIRED');
    const manager = await addMember(app, adminDb, shop.shopId, 'MANAGER');
    await manager.agent.post(`/api/products/import/${p.previewId}/commit`).expect(404);
  });

  it('a row without SKU matching two products, a barcode of another product, and archiving a product on an open PO are errors', async () => {
    await product(shop, { name: 'Twin' });
    await product(shop, { name: 'twin' });
    const onPo = await product(shop, { name: 'On order' });
    const sup = await adminDb.supplier.create({ data: { shopId: shop.shopId, name: 'PO Co', createdByUserId: shop.userId } });
    const po = await adminDb.purchaseOrder.create({ data: { shopId: shop.shopId, number: 1, supplierId: sup.id, status: 'ORDERED', createdByUserId: shop.userId } });
    await adminDb.purchaseOrderLine.create({ data: { shopId: shop.shopId, purchaseOrderId: po.id, position: 0, productId: onPo.id, description: 'x', qtyOrdered: 2, unitCostMinor: 100, lineTotalMinor: 200 } });
    const p = (await previewOf(shop.agent, csvFile(['sku,name,price,barcode,active', ',Twin,1,,', 'Z-1,Other,1,0194252707299,', `${onPo.sku},On order,19.99,,no`])).expect(200))
      .body as ProductImportPreviewResponse;
    expect(p.rows.map((r) => r.outcome)).toEqual(['ERROR', 'ERROR', 'ERROR']);
    expect(p.rows[0]!.errors[0]!.message).toContain("'Twin' matches 2 products");
    expect(p.rows[1]!.errors[0]!.message).toContain('is already used by iPhone 13 screen (MP-1)');
    expect(p.rows[2]!.errors[0]!.message).toContain('is on an open purchase order');
  });

  it('cost column only with inventory.view_cost (service level: FD/tech never reach the route)', async () => {
    const csv = app.get(ProductCsvService);
    const actor = (role: Actor['role']): Actor => ({ userId: shop.userId, name: 'x', email: 'x', shopId: shop.shopId, role });
    expect(hasPermission('OWNER', 'inventory.view_cost')).toBe(true);
    expect((await csv.exportCsv(actor('OWNER'))).body).toMatch(/^\uFEFFsku,name,kind,category,barcode,price,cost,/);
    const noCost = await csv.exportCsv(actor('TECHNICIAN'));
    expect(hasPermission('TECHNICIAN', 'inventory.view_cost')).toBe(false);
    expect(noCost.body).toMatch(/^\uFEFFsku,name,kind,category,barcode,price,tax_class,/);
    expect(noCost.body).not.toContain('58.00');
    expect(csv.templateCsv(actor('TECHNICIAN'))).not.toContain(',cost,');
  });
});

describe('product CSV commit: review S4-2 / S4-3 / S4-6 / S4-9', () => {
  let shop: OwnerWithShop;
  beforeAll(async () => {
    shop = await ownerWithShop(app, { country: 'US', shopName: 'CSV Review' });
  });
  const commit = async (previewId: string) => (await shop.agent.post(`/api/products/import/${previewId}/commit`).expect(200)).body as ProductImportCommitResponse;
  const preview = async (lines: string[]) => (await previewOf(shop.agent, csvFile(lines)).expect(200)).body as ProductImportPreviewResponse;

  it('S4-6: purchasing changes after the preview (tracking on, preferred supplier, average cost, open PO line) fail those rows only', async () => {
    const sup = await adminDb.supplier.create({ data: { shopId: shop.shopId, name: 'Rev Supplier', createdByUserId: shop.userId } });
    const sup2 = await adminDb.supplier.create({ data: { shopId: shop.shopId, name: 'Rev Supplier 2', createdByUserId: shop.userId } });
    const untracked = await product(shop, { trackStock: false });
    const supplied = await product(shop, { preferredSupplierId: sup.id });
    const costed = await product(shop, { costMinor: 500 });
    const archived = await product(shop);
    const fine = await product(shop);
    const p = await preview([
      'sku,name,price,track_stock,supplier,cost,active',
      `${untracked.sku},${untracked.name},20.00,no,,,`,
      `${supplied.sku},${supplied.name},20.00,,Rev Supplier,,`,
      `${costed.sku},${costed.name},20.00,,,6.00,`,
      `${archived.sku},${archived.name},19.99,,,,no`,
      `${fine.sku},${fine.name},21.00,,,,`,
    ]);
    expect(p.counts).toMatchObject({ update: 5, error: 0 });
    // What a PO receipt / "Create POs from low stock" / a new PO line do, without moving the catalogue counter.
    await adminDb.product.update({ where: { id: untracked.id }, data: { trackStock: true } });
    await adminDb.product.update({ where: { id: supplied.id }, data: { preferredSupplierId: sup2.id } });
    await adminDb.product.update({ where: { id: costed.id }, data: { costMinor: 650 } });
    const po = await adminDb.purchaseOrder.create({ data: { shopId: shop.shopId, number: 501, supplierId: sup.id, status: 'DRAFT', createdByUserId: shop.userId } });
    await adminDb.purchaseOrderLine.create({ data: { shopId: shop.shopId, purchaseOrderId: po.id, position: 0, productId: archived.id, description: 'x', qtyOrdered: 1, unitCostMinor: 100, lineTotalMinor: 100 } });
    const out = await commit(p.previewId);
    expect(out).toMatchObject({ updated: 1, errors: 4 });
    expect(await adminDb.product.findUniqueOrThrow({ where: { id: untracked.id } })).toMatchObject({ trackStock: true, priceMinor: 1999 });
    expect(await adminDb.product.findUniqueOrThrow({ where: { id: supplied.id } })).toMatchObject({ preferredSupplierId: sup2.id });
    expect(await adminDb.product.findUniqueOrThrow({ where: { id: costed.id } })).toMatchObject({ costMinor: 650 });
    expect(await adminDb.product.findUniqueOrThrow({ where: { id: archived.id } })).toMatchObject({ archivedAt: null });
    expect(await adminDb.product.findUniqueOrThrow({ where: { id: fine.id } })).toMatchObject({ priceMinor: 2100 });
    const errs = ((await shop.agent.get(`/api/products/import/${p.previewId}/errors.csv`).buffer(true).parse(csvParser).expect(200)).body as string).replace(/^\uFEFF/, '');
    expect(errs).toContain(`Row 2: stock tracking of ${untracked.name} changed since the preview`);
    expect(errs).toContain(`Row 3: the preferred supplier of ${supplied.name} changed since the preview`);
    expect(errs).toContain(`Row 4: the average cost of ${costed.name} changed since the preview`);
    expect(errs).toContain(`Row 5: ${archived.name} is on an open purchase order`);
  });

  it('S4-9: cost changes on Update rows write one product.cost_changed audit per product (with the batch id)', async () => {
    const a = await product(shop, { costMinor: 100 });
    const b = await product(shop, { costMinor: 200 });
    const p = await preview(['sku,name,price,cost', `${a.sku},${a.name},19.99,1.50`, `${b.sku},${b.name},25.00,2.00`]);
    const out = await commit(p.previewId);
    expect(out.updated).toBe(2);
    const audits = (await auditOf(adminDb, shop.shopId, 'product.cost_changed')).filter((x) => x.entityId === a.id || x.entityId === b.id);
    expect(audits).toEqual([expect.objectContaining({ entityId: a.id, actorUserId: shop.userId, before: { costMinor: 100 }, after: { costMinor: 150, importBatchId: out.importBatchId } })]);
  });

  it('S4-2: Update rows lock their products once, sorted, so a sorted writer cannot deadlock with a file in reverse order', async () => {
    const [x, y] = await Promise.all([product(shop), product(shop)]);
    const [low, high] = [x, y].sort((m, n) => (m.id < n.id ? -1 : 1));
    const p = await preview(['sku,name,price', `${high!.sku},${high!.name},30.00`, `${low!.sku},${low!.name},31.00`]);
    const lock = (tx: Prisma.TransactionClient, id: string) => tx.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${id} FOR NO KEY UPDATE`;
    // A stock writer (sorted ids): low, then — while the import waits — high. File order would take high first.
    const res = await whileLockedThen(
      adminDb,
      (tx) => lock(tx, low!.id),
      () => shop.agent.post(`/api/products/import/${p.previewId}/commit`),
      (tx) => lock(tx, high!.id),
      { waitMs: 500, holdMs: 200 },
    );
    expect(res.status).toBe(200);
    expect((res.body as ProductImportCommitResponse).updated).toBe(2);
  });

  it('S4-3: a 5,000-row file (2,500 creates with opening stock and models, 2,500 updates) commits set-based in < 20 s', async () => {
    const big = await ownerWithShop(app, { country: 'US', shopName: 'CSV Big' });
    await adminDb.product.createMany({
      data: Array.from({ length: 2500 }, (_, i) => ({ shopId: big.shopId, name: `Bulk old ${i}`, sku: `BULK-OLD-${i}`, priceMinor: 1000, createdByUserId: big.userId, searchText: `bulk old ${i}` })),
    });
    const lines = ['sku,name,price,cost,opening_stock,compatible_models,supplier,category'];
    for (let i = 0; i < 2500; i++) lines.push(`BULK-NEW-${i},Bulk new ${i},9.99,4.00,3,PHONE:Apple:iPhone ${i % 20},Bulk Co,Bulk cat`);
    for (let i = 0; i < 2500; i++) lines.push(`BULK-OLD-${i},Bulk old ${i},12.00,,,PHONE:Samsung:Galaxy S${i % 10},,`);
    const p = (await previewOf(big.agent, csvFile(lines)).expect(200)).body as ProductImportPreviewResponse;
    expect(p.counts).toMatchObject({ create: 2500, update: 2500, error: 0 });
    const started = Date.now();
    const out = (await big.agent.post(`/api/products/import/${p.previewId}/commit`).expect(200)).body as ProductImportCommitResponse;
    const ms = Date.now() - started;
    expect(ms).toBeLessThan(20_000);
    expect(out).toMatchObject({ created: 2500, updated: 2500, errors: 0, movements: 2500, newSuppliers: 1, newCategories: 1 });
    expect(await adminDb.product.count({ where: { shopId: big.shopId } })).toBe(5000);
    expect(await adminDb.productCompatibleModel.count({ where: { shopId: big.shopId } })).toBe(5000);
    const sample = await adminDb.product.findFirstOrThrow({ where: { shopId: big.shopId, sku: 'BULK-OLD-7' } });
    expect(sample).toMatchObject({ priceMinor: 1200, version: 2, deviceType: 'PHONE', brand: 'Samsung', model: 'Galaxy S7' });
    expect(sample.searchText).toContain('galaxy');
    const fresh = await adminDb.product.findFirstOrThrow({ where: { shopId: big.shopId, sku: 'BULK-NEW-7' } });
    expect(fresh).toMatchObject({ costMinor: 400, trackStock: true });
    expect((await adminDb.stockLevel.findFirstOrThrow({ where: { productId: fresh.id } })).onHand).toBe(3);
    const ledger = await adminDb.stockMovement.aggregate({ where: { shopId: big.shopId }, _sum: { quantity: true } });
    expect(ledger._sum.quantity).toBe(7500);
  }, 120_000);
});

describe('review S4-4 / S4-9: movement export cap, integrity check scope, on-hand overflow', () => {
  it('S4-4: more than 15,000 matching movements → 422 EXPORT_TOO_LARGE; a narrower date range exports', async () => {
    const o = await ownerWithShop(app, { country: 'US', shopName: 'Export Cap' });
    const p = await product(o);
    const loc = await adminDb.location.findFirstOrThrow({ where: { shopId: o.shopId, isPrimary: true } });
    await adminDb.$executeRaw`
      INSERT INTO "stock_movements" ("id", "shopId", "locationId", "productId", "kind", "quantity", "onHandAfter", "createdAt")
      SELECT 'cap-' || g, ${o.shopId}, ${loc.id}, ${p.id}, 'IMPORT', 1, g, TIMESTAMP '2025-03-01 12:00:00' + g * INTERVAL '1 second'
        FROM generate_series(1, 15001) g`;
    const res = await o.agent.get('/api/stock-movements/export.csv').expect(422);
    expect(res.body).toMatchObject({ code: 'EXPORT_TOO_LARGE', message: 'This export has more than 15,000 rows. Choose a shorter date range and export again.' });
    const ok = await o.agent.get('/api/stock-movements/export.csv?from=2025-03-02').buffer(true).parse(csvParser).expect(200);
    expect((ok.body as string).replace(/^\uFEFF/, '').trim().split(/\r?\n/)).toHaveLength(1);
  });

  it('S4-9: app_stock_integrity_check is forced to the tenant shop inside a tenant transaction', async () => {
    const a = await ownerWithShop(app, { country: 'US', shopName: 'Integrity A' });
    const b = await ownerWithShop(app, { country: 'US', shopName: 'Integrity B' });
    const pb = await product(b);
    const locB = await adminDb.location.findFirstOrThrow({ where: { shopId: b.shopId, isPrimary: true } });
    const level = await adminDb.stockLevel.create({ data: { shopId: b.shopId, productId: pb.id, locationId: locB.id, onHand: 5 } });
    try {
      const asA = (shopId: string | null) =>
        tenantDb(appDb, { shopId: a.shopId, userId: a.userId }).tx((tx) => tx.$queryRaw<{ shopId: string }[]>`SELECT "shopId" FROM app_stock_integrity_check(${shopId}::text)`);
      expect(await asA(b.shopId)).toEqual([]);
      expect((await asA(null)).filter((r) => r.shopId === b.shopId)).toEqual([]);
      // Review S8: the app role without a tenant context is refused (the nightly job uses app_stock_integrity_check_all).
      await expect(appDb.$queryRaw`SELECT "productId" FROM app_stock_integrity_check(${b.shopId}::text)`).rejects.toThrow(/needs a tenant transaction/);
    } finally {
      await adminDb.stockLevel.delete({ where: { id: level.id } });
    }
  });

  it('S4-9: a stock write that would take on-hand past 99,999 is 400 VALIDATION_FAILED, not 500', async () => {
    const p = await product(us);
    await move(us, [{ productId: p.id, kind: 'IMPORT', quantity: 99_000 }]);
    const res = await us.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 5_000, reason: 'FOUND' }).expect(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', issues: [{ path: ['quantity'], message: 'Stock on hand must stay between -99,999 and 99,999' }] });
  });
});

describe('review S4-8: one on-order / covered-by-PO rule everywhere', () => {
  it('product detail, low-stock list, CSV export and the digest agree (open POs only; closed short and cancelled ignored)', async () => {
    const o = await ownerWithShop(app, { country: 'US', shopName: 'Coverage' });
    const p = await product(o, { name: 'Covered part', reorderPoint: 3, reorderQty: 2 });
    const sup = await adminDb.supplier.create({ data: { shopId: o.shopId, name: 'Cov Co', createdByUserId: o.userId } });
    const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m));
    const po = async (number: number, status: string, qtyOrdered: number, qtyReceived: number, createdAt: Date, closedShort = false) => {
      const row = await adminDb.purchaseOrder.create({ data: { shopId: o.shopId, number, supplierId: sup.id, status, closedShort, createdByUserId: o.userId, createdAt } });
      await adminDb.purchaseOrderLine.create({ data: { shopId: o.shopId, purchaseOrderId: row.id, position: 0, productId: p.id, description: 'x', qtyOrdered, qtyReceived, unitCostMinor: 100, lineTotalMinor: 100 * qtyOrdered } });
      return row;
    };
    await po(1, 'RECEIVED', 4, 1, at(1), true);
    await po(2, 'CANCELLED', 9, 0, at(2));
    const ordered = await po(3, 'ORDERED', 3, 1, at(3));
    await po(4, 'DRAFT', 2, 0, at(4));
    const detail = (await o.agent.get(`/api/products/${p.id}`).expect(200)).body as { stock: { onOrder: number; coveredByPoId: string | null; coveredByPoNumber: string | null } };
    expect(detail.stock).toMatchObject({ onOrder: 4, coveredByPoId: ordered.id, coveredByPoNumber: 'PO-0003' });
    const low = (await o.agent.get('/api/inventory/low-stock').expect(200)).body as { groups: { items: { productId: string; onOrder: number; coveredByPoId: string | null }[] }[] };
    expect(low.groups.flatMap((g) => g.items).find((i) => i.productId === p.id)).toMatchObject({ onOrder: 4, coveredByPoId: ordered.id });
    const csv = ((await o.agent.get('/api/products/export.csv').buffer(true).parse(csvParser).expect(200)).body as string).replace(/^\uFEFF/, '');
    expect(csv.split(/\r?\n/).find((l) => l.startsWith(`${p.sku},`))!.endsWith(',0,4')).toBe(true);
    const digest = await tenantDb(appDb, { shopId: o.shopId, userId: o.userId }).tx((tx) => lowStockRows(tx, o.shopId));
    expect(digest.low.find((r) => r.productId === p.id)).toMatchObject({ onHand: 0, onOrder: 4 });
  });
});

// ------------------------------------------------------------------------------------------------------- digest

describe('low-stock digest (§9 LS3)', () => {
  const sent: { message: EmailMessage; shopId: string; dedupeKey: string }[] = [];
  const deps = () => ({ prisma: appDb, appUrl: APP_URL, enqueue: async (message: EmailMessage, meta: { shopId: string; dedupeKey: string }) => void sent.push({ message, ...meta }) });
  let ny: OwnerWithShop;
  let nyManager: Member;
  let low: { id: string };

  beforeAll(async () => {
    ny = await ownerWithShop(app, { country: 'US', shopName: 'Digest <NY>', timezone: 'America/New_York' });
    nyManager = await addMember(app, adminDb, ny.shopId, 'MANAGER', 'Mo Manager');
    await addMember(app, adminDb, ny.shopId, 'TECHNICIAN', 'Ted Tech');
    const noDigest = await addMember(app, adminDb, ny.shopId, 'MANAGER', 'Quiet Manager');
    await adminDb.membership.update({ where: { id: noDigest.membershipId }, data: { lowStockDigest: false } });
    const sup = await adminDb.supplier.create({ data: { shopId: ny.shopId, name: 'Mobile Sentrix', createdByUserId: ny.userId } });
    low = await product(ny, { name: 'iPhone 13 screen', reorderPoint: 3, costMinor: 4321, preferredSupplierId: sup.id });
    const neg = await product(ny, { name: 'Battery', reorderPoint: null });
    await product(ny, { name: 'Plenty', reorderPoint: 1 });
    const untracked = await product(ny, { name: 'Untracked', trackStock: false, reorderPoint: 5 });
    void untracked;
    await move(ny, [
      { productId: low.id, kind: 'MANUAL_RECEIVE', quantity: 2, unitCostMinor: 4321 },
      { productId: neg.id, kind: 'ADJUSTMENT', quantity: -1, reason: 'DAMAGED' },
    ]);
    const plenty = await adminDb.product.findFirstOrThrow({ where: { shopId: ny.shopId, name: 'Plenty' } });
    await move(ny, [{ productId: plenty.id, kind: 'MANUAL_RECEIVE', quantity: 10, unitCostMinor: 100 }]);
  });

  it('hourly: nothing before 08:00 shop time; at 08:xx one email per owner/manager with digest on; no costs', async () => {
    sent.length = 0;
    // 2026-12-23 07:30 EST = 12:30Z.
    expect(await runLowStockDigestForShop(deps(), ny.shopId, new Date('2026-12-23T12:30:00Z'), 'hourly')).toEqual({ shopId: ny.shopId, sent: false, reason: 'too_early' });
    const r = await runLowStockDigestForShop(deps(), ny.shopId, new Date('2026-12-23T13:07:00Z'), 'hourly');
    expect(r).toEqual({ shopId: ny.shopId, sent: true, localDate: '2026-12-23', recipients: 2, products: 2 });
    expect(sent.map((s) => s.message.to).sort()).toEqual([ny.email, nyManager.email].sort());
    const m = sent[0]!.message;
    expect(m.subject).toBe('Digest NY: 2 products low on stock');
    expect(m.html).toContain('Used on tickets but not in stock (1)');
    expect(m.html).toContain('<strong>Battery</strong>');
    expect(m.html).toContain('On hand 2 · reorder at 3 · on order 0 · Mobile Sentrix');
    expect(m.html).not.toContain('Plenty');
    expect(m.html).not.toContain('Untracked');
    expect(m.html).toContain('Digest &lt;NY&gt;');
    expect(m.text).toContain('Wednesday, December 23, 2026');
    expect(`${m.html}${m.text}`).not.toMatch(/43\.21|4321|cost/i);
    expect(sent[0]!.shopId).toBe(ny.shopId);
    expect(sent[0]!.dedupeKey).toMatch(new RegExp(`^low-stock-digest-${ny.shopId}-2026-12-23-`));
    const settings = await adminDb.shopInventorySettings.findFirstOrThrow({ where: { shopId: ny.shopId } });
    expect(settings.lastDigestLocalDate?.toISOString().slice(0, 10)).toBe('2026-12-23');
    expect(settings.lastDigestAt?.toISOString()).toBe('2026-12-23T13:07:00.000Z');
    // Same local date again (hourly or catch-up): nothing.
    expect(await runLowStockDigestForShop(deps(), ny.shopId, new Date('2026-12-23T23:07:00Z'), 'hourly')).toMatchObject({ sent: false, reason: 'already_sent_today' });
    expect(await runLowStockDigestForShop(deps(), ny.shopId, new Date('2026-12-24T04:00:00Z'), 'catchup')).toMatchObject({ sent: false, reason: 'already_sent_today' });
  });

  it('noise rule: an unchanged list is not re-sent within 7 days; a change sends again the next day', async () => {
    sent.length = 0;
    expect(await runLowStockDigestForShop(deps(), ny.shopId, new Date('2026-12-24T13:07:00Z'), 'hourly')).toMatchObject({ sent: false, reason: 'unchanged' });
    expect(await runLowStockDigestForShop(deps(), ny.shopId, new Date('2026-12-30T14:07:00Z'), 'hourly')).toMatchObject({ sent: true, localDate: '2026-12-30' });
    await move(ny, [{ productId: low.id, kind: 'ADJUSTMENT', quantity: -1, reason: 'DAMAGED' }]);
    expect(await runLowStockDigestForShop(deps(), ny.shopId, new Date('2026-12-31T13:07:00Z'), 'hourly')).toMatchObject({ sent: true, localDate: '2026-12-31' });
    expect(sent).toHaveLength(4);
  });

  it('catch-up (daily cron): only when the last digest is ≥ 20 h old, any hour', async () => {
    expect(await runLowStockDigestForShop(deps(), ny.shopId, new Date('2027-01-01T06:00:00Z'), 'catchup')).toMatchObject({ sent: false, reason: 'too_recent' });
    await move(ny, [{ productId: low.id, kind: 'ADJUSTMENT', quantity: -1, reason: 'DAMAGED' }]);
    // 2027-01-01 05:00 EST (10:00Z) is 21 h after the last one: sent although it is before 08:00 local.
    expect(await runLowStockDigestForShop(deps(), ny.shopId, new Date('2027-01-01T10:00:00Z'), 'catchup')).toMatchObject({ sent: true, localDate: '2027-01-01' });
  });

  it('DST (America/New_York): hourly runs across both 2027 transitions send once per local date, at 08:xx local', async () => {
    const shop = await ownerWithShop(app, {
      country: 'US',
      shopName: 'DST',
      timezone: 'America/New_York',
    });
    // Sprint 6: read-only shops get no digest; keep this one paid for across the simulated 2027 dates.
    await adminDb.shopBilling.update({
      where: { shopId: shop.shopId },
      data: { status: 'COMPLIMENTARY', complimentaryUntil: null },
    });
    const p = await product(shop, { name: 'Low', reorderPoint: 5 });
    await move(shop, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1, unitCostMinor: 100 }]);
    for (const [from, to] of [
      ['2027-03-12T06:07:00Z', '2027-03-16T06:07:00Z'],
      ['2027-11-05T06:07:00Z', '2027-11-09T06:07:00Z'],
    ] as const) {
      const sends: { localDate: string; localTime: string }[] = [];
      for (let t = Date.parse(from); t < Date.parse(to); t += 3_600_000) {
        const now = new Date(t);
        const r = await runLowStockDigestForShop({ ...deps(), enqueue: async () => undefined }, shop.shopId, now, 'hourly');
        if (r.sent) {
          sends.push({ localDate: r.localDate, localTime: zonedParts(now, 'America/New_York').time.slice(0, 5) });
          // Change the list every day so the noise rule does not hide the next day's digest.
          await move(shop, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1, unitCostMinor: 100 }]);
          if ((await adminDb.stockLevel.findFirstOrThrow({ where: { productId: p.id } })).onHand > 4) await move(shop, [{ productId: p.id, kind: 'ADJUSTMENT', quantity: -3, reason: 'DAMAGED' }]);
        }
      }
      const dates = sends.map((s) => s.localDate);
      expect(new Set(dates).size).toBe(dates.length);
      expect(sends.map((s) => s.localTime)).toEqual(sends.map(() => '08:07'));
      const first = localDateInZone(new Date(Date.parse(from) + 13 * 3_600_000), 'America/New_York');
      expect(dates[0]).toBe(first);
      expect(dates).toHaveLength(4);
    }
  });

  it('a failing enqueue leaves the marker unset (sent next run); shop setting off → nothing', async () => {
    const shop = await ownerWithShop(app, { country: 'US', shopName: 'Fail', timezone: 'America/Chicago' });
    const p = await product(shop, { reorderPoint: 2 });
    await move(shop, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1, unitCostMinor: 100 }]);
    const now = new Date('2026-12-23T15:07:00Z');
    await expect(runLowStockDigestForShop({ ...deps(), enqueue: async () => Promise.reject(new Error('redis down')) }, shop.shopId, now, 'hourly')).rejects.toThrow('redis down');
    expect((await adminDb.shopInventorySettings.findFirstOrThrow({ where: { shopId: shop.shopId } })).lastDigestLocalDate).toBeNull();
    expect(await runLowStockDigestForShop(deps(), shop.shopId, now, 'hourly')).toMatchObject({ sent: true });
    await adminDb.shopInventorySettings.updateMany({ where: { shopId: shop.shopId }, data: { lowStockDigestEnabled: false, lastDigestLocalDate: null } });
    expect(await runLowStockDigestForShop(deps(), shop.shopId, now, 'hourly')).toMatchObject({ sent: false, reason: 'disabled' });
  });

  it('daily cron step `lowStockDigest` sends through the email provider (outbox); `stockIntegrityCheck` reports mismatches', async () => {
    const shop = await ownerWithShop(app, { country: 'US', shopName: 'Cron Digest' });
    const p = await product(shop, { name: 'Cron low', reorderPoint: 2 });
    await move(shop, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1, unitCostMinor: 100 }]);
    const out = await app.get(JobsService).runDaily();
    expect(out).toMatchObject({ lowStockDigest: expect.any(Number), stockIntegrityCheck: expect.any(Number) });
    expect(out.lowStockDigest).toBeGreaterThanOrEqual(1);
    const mails = await emailsTo(shop.email);
    expect(mails.filter((m) => m.subject === 'Cron Digest: 1 product low on stock')).toHaveLength(1);
    await app.get(JobsService).runDaily();
    expect((await emailsTo(shop.email)).filter((m) => m.subject.startsWith('Cron Digest'))).toHaveLength(1);
  });

  it('integrity check: a mismatch is logged and audited once per distinct finding (actor = System)', async () => {
    const shop = await ownerWithShop(app, { country: 'US', shopName: 'Integrity' });
    const p = await product(shop);
    await move(shop, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 3, unitCostMinor: 100 }]);
    await adminDb.stockLevel.updateMany({ where: { productId: p.id }, data: { onHand: 5 } });
    const logs: { obj: object; msg?: string }[] = [];
    const logger = { info: () => undefined, warn: () => undefined, error: (obj: object, msg?: string) => void logs.push({ obj, msg }) };
    const r1 = await runStockIntegrityCheck({ prisma: appDb, logger });
    expect(r1.mismatches).toBeGreaterThanOrEqual(1);
    expect(logs).toContainEqual({ obj: expect.objectContaining({ shopId: shop.shopId, productId: p.id, onHand: 5, ledger: 3 }), msg: 'ALERT stock-integrity-mismatch' });
    await runStockIntegrityCheck({ prisma: appDb, logger });
    const audits = await auditOf(adminDb, shop.shopId, 'stock.integrity_mismatch');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: null, entityType: 'Product', entityId: p.id, after: expect.objectContaining({ onHand: 5, ledger: 3 }) });
    await adminDb.stockLevel.updateMany({ where: { productId: p.id }, data: { onHand: 3 } });
  });
});

describe('staging: the digest shows on /dev/outbox (EMAIL_PROVIDER=disabled)', () => {
  it('to its addressee and the shop’s owners/managers', async () => {
    const base = testConfig();
    const staging = await createTestApp({ staging: true, email: { ...base.email, provider: 'disabled' } });
    try {
      const owner = await ownerWithShop(staging, { country: 'US', shopName: 'Staging Digest' });
      const p = await product(owner, { reorderPoint: 1 });
      await move(owner, [{ productId: p.id, kind: 'ADJUSTMENT', quantity: -1, reason: 'DAMAGED' }]);
      await staging.get(JobsService).runLowStockDigest(new Date(), 'catchup');
      const list = await owner.agent.get('/api/dev/outbox').expect(200);
      const items = (list.body as { items: { subject: string; to: string }[] }).items;
      expect(items).toContainEqual(expect.objectContaining({ subject: 'Staging Digest: 1 product low on stock', to: owner.email }));
      const stranger = agentFor(staging);
      await signUp(stranger, 'Stranger', uniqueEmail('stranger'));
      const theirs = (await stranger.get('/api/dev/outbox').expect(200)).body as { items: { subject: string }[] };
      expect(theirs.items.some((i) => i.subject.startsWith('Staging Digest'))).toBe(false);
    } finally {
      await staging.close();
    }
  });

  it('queue delivery: the digest is one email job per recipient with the shop id and a dedupe key', async () => {
    const queued = await createTestApp({ queueTransport: 'inline', emailDelivery: 'queue' });
    try {
      const owner = await ownerWithShop(queued, { country: 'US', shopName: 'Queued Digest' });
      const p = await product(owner, { reorderPoint: 1 });
      await move(owner, [{ productId: p.id, kind: 'ADJUSTMENT', quantity: -1, reason: 'DAMAGED' }]);
      const jobs = queued.get(JobsService);
      const transport = jobs.transport as InlineTransport;
      transport.take();
      await jobs.runLowStockDigest(new Date(), 'catchup');
      const emails = transport.take().filter((j) => (j.payload as { shopId?: string }).shopId === owner.shopId);
      expect(emails).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ shopId: owner.shopId, message: expect.objectContaining({ to: owner.email }) }), idempotencyKey: expect.stringMatching(/^low-stock-digest-/) }),
      ]);
    } finally {
      await queued.close();
    }
  });
});

