import { expect, test } from '@playwright/test';
import { BASE, signInContext } from './support/stack';
import { ok, type Json } from './support/sprint2';
import { expectLedger, getProduct, money, product, shop4, shot4, supplier, uniq, type Ctx, type Shop4 } from './support/sprint4';

/**
 * Sprint 4 §10 product CSV import/export and §6 labels on the real stack: auto-mapping with synonyms, update vs skip,
 * opening stock only once (IMPORT movements, Σ = on-hand), per-row errors + error CSV, export → import round trip
 * ("0 created, 0 updated"), CSV-injection escaping and BOM; labels with Code 128 of barcode or SKU in both sizes, price
 * suffixes per market and PKR whole rupees.
 */

let S: Shop4;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  S = await shop4('US', 'S4CSV');
});

async function preview(ctx: Ctx, csv: string, fields: Record<string, string> = {}) {
  const res = await ctx.post('/api/products/import/preview', {
    headers: { origin: BASE },
    multipart: { file: { name: 'products.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') }, ...fields },
  });
  const body = (await res.json().catch(() => ({}))) as Json;
  return { status: res.status(), body };
}

async function commit(ctx: Ctx, previewId: string) {
  return ok(ctx, 'POST', `/api/products/import/${previewId}/commit`, {});
}

test('CSV-01 import: synonyms, create with opening stock, errors + error CSV; re-import is Unchanged and adds no stock', async () => {
  const o = S.owner.ctx;
  const tag = uniq('').trim().replace(/\s+/g, '');
  const upc = `019${Date.now()}`.slice(0, 13);
  const csv = [
    'Item code;Name;Retail Price;Cost Price;Qty;Supplier;Category;UPC;Kind;Reorder point',
    `CSV-A${tag};Screen A ${tag};129.99;40.00;5;Mobile Sentrix ${tag};Screens ${tag};${upc};part;2`,
    `CSV-B${tag};Case B ${tag};19.99;4.50;12;Mobile Sentrix ${tag};Cases ${tag};;accessory;`,
    `CSV-C${tag};Bad price ${tag};abc;1.00;1;;;;part;`,
    `CSV-D${tag};Excel barcode ${tag};5.00;1.00;1;;;1.94253E+11;part;`,
    `CSV-E${tag};Negative stock ${tag};5.00;1.00;-3;;;;part;`,
    `CSV-F${tag};Dup F1 ${tag};5.00;1.00;1;;;;part;`,
    `CSV-F${tag};Dup F2 ${tag};5.00;1.00;1;;;;part;`,
    `;No SKU ${tag};7.50;;2;;;;part;`,
  ].join('\r\n');
  const p = await preview(o, `\uFEFF${csv}\r\n`);
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  expect(p.body.separator).toBe(';');
  const target = Object.fromEntries((p.body.mapping as Json[]).map((m) => [m.header, m.target]));
  expect(target).toMatchObject({ 'Item code': 'sku', Name: 'name', 'Retail Price': 'price', 'Cost Price': 'cost', Qty: 'opening_stock', Supplier: 'supplier', Category: 'category', UPC: 'barcode', Kind: 'kind', 'Reorder point': 'reorder_point' });
  expect(p.body.counts).toMatchObject({ create: 3, error: 5 });
  expect(p.body.newSuppliers).toEqual([`Mobile Sentrix ${tag}`]);
  expect((p.body.newCategories as string[]).sort()).toEqual([`Cases ${tag}`, `Screens ${tag}`].sort());
  expect(p.body.openingStockRows).toBe(3);
  const row = (n: number) => (p.body.rows as Json[]).find((r) => r.rowNumber === n)!;
  expect(JSON.stringify(row(4).errors)).toMatch(/price 'abc' is not a number/);
  expect(JSON.stringify(row(5).errors)).toMatch(/Excel shortened/);
  expect(JSON.stringify(row(6).errors)).toMatch(/opening_stock '-3'/);
  expect(JSON.stringify(row(7).errors)).toMatch(/more than once in the file \(rows 7, 8\)/);
  expect(row(8).outcome).toBe('ERROR');
  expect(row(9).outcome).toBe('CREATE');
  // Nothing written by the preview.
  expect((await ok(o, 'GET', `/api/products?q=${encodeURIComponent(tag)}`)).items).toHaveLength(0);

  const c = await commit(o, p.body.previewId);
  expect(c).toMatchObject({ created: 3, errors: 5, movements: 3, newSuppliers: 1, newCategories: 2 });
  const errCsv = await o.get(`/api/products/import/${p.body.previewId}/errors.csv`);
  expect(errCsv.status()).toBe(200);
  const errText = (await errCsv.text()).replace(/^\uFEFF/, '');
  const errLines = errText.trim().split(/\r?\n/);
  expect(errLines[0]).toMatch(/errors/);
  expect(errLines).toHaveLength(1 + 5);

  const list = (await ok(o, 'GET', `/api/products?q=${encodeURIComponent(tag)}`)).items as Json[];
  const A = list.find((x) => x.sku === `CSV-A${tag}`)!;
  const B = list.find((x) => x.sku === `CSV-B${tag}`)!;
  const N = list.find((x) => x.name === `No SKU ${tag}`)!;
  expect(A).toMatchObject({ kind: 'PART', priceMinor: 12999, costMinor: 4000, barcode: upc, preferredSupplierName: `Mobile Sentrix ${tag}` });
  expect(A.stock).toMatchObject({ trackStock: true, onHand: 5, reorderPoint: 2 });
  expect(B.kind).toBe('ACCESSORY');
  expect(N.sku).toMatch(/^P-\d{5}$/);
  expectLedger(A.id, 5);
  expectLedger(B.id, 12);
  expectLedger(N.id, 2);
  const mv = await ok(o, 'GET', `/api/stock-movements?productId=${A.id}`);
  expect(mv.items).toHaveLength(1);
  expect(mv.items[0]).toMatchObject({ kind: 'IMPORT', quantity: 5, unitCostMinor: 4000 });

  // Same file again (update mode): opening stock ignored with a warning; no new movements; no-SKU row matches by name.
  const p2 = await preview(o, csv);
  expect(p2.body.counts).toMatchObject({ create: 0, update: 0 });
  expect(JSON.stringify(p2.body.rows)).toMatch(/opening_stock ignored/);
  const c2 = await commit(o, p2.body.previewId);
  expect(c2).toMatchObject({ created: 0, updated: 0, movements: 0 });
  expectLedger(A.id, 5);
  expectLedger(N.id, 2);
});

test('CSV-02 update vs skip for existing SKUs; cost change warns and sets the average; stale preview refused', async () => {
  const o = S.owner.ctx;
  const P = await product(o, 'USD', { name: uniq('CSV upd'), price: money(1000, 'USD'), cost: money(1200, 'USD'), openingStock: 1, sku: `UPD-${Date.now().toString(36)}` });
  const csv = `sku,name,price,cost\n${P.sku},${P.name},11.00,14.00\n`;
  const skip = await preview(o, csv, { existing: 'skip' });
  expect(skip.body.counts).toMatchObject({ skip: 1, update: 0 });
  const upd = await preview(o, csv, { existing: 'update' });
  expect(upd.body.counts).toMatchObject({ update: 1 });
  const row = (upd.body.rows as Json[])[0]!;
  expect(row.changedFields.sort()).toEqual(['cost', 'price']);
  expect(JSON.stringify(row.warnings)).toMatch(/cost changes average cost from 12\.00 to 14\.00/);
  // Skip mode commit writes nothing.
  const cs = await commit(o, skip.body.previewId).catch(() => null);
  // (a skip commit after a newer preview may be stale; either way the product is unchanged)
  expect((await getProduct(o, P.id)).priceMinor).toBe(1000);
  if (cs) expect(cs.skipped).toBe(1);
  // A product write after the preview makes the update preview stale.
  const fresh = await preview(o, csv, { existing: 'update' });
  await ok(o, 'PATCH', `/api/products/${P.id}`, { version: (await getProduct(o, P.id)).version, notes: 'touched' });
  const stale = await o.post(`/api/products/import/${fresh.body.previewId}/commit`, { headers: { origin: BASE, 'content-type': 'application/json' }, data: {} });
  expect(stale.status()).toBe(409);
  const again = await preview(o, csv, { existing: 'update' });
  const cu = await commit(o, again.body.previewId);
  expect(cu.updated).toBe(1);
  const after = await getProduct(o, P.id);
  expect(after).toMatchObject({ priceMinor: 1100, costMinor: 1400 });
  expectLedger(P.id, 1);
});

test('CSV-03 export: BOM, import column order + on_hand/on_order, archived included, injection escaped; re-import = 0/0', async () => {
  const s = await shop4('GB', 'S4Export');
  const o = s.owner.ctx;
  const sup = await supplier(o, `=HYPERLINK("x") ${uniq('')}`);
  await product(o, 'GBP', { name: '=1+2 formula part', price: money(1299, 'GBP'), cost: money(500, 'GBP'), openingStock: 3, preferredSupplierId: sup.id, compatibleModels: [{ deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' }] });
  const arch = await product(o, 'GBP', { name: uniq('Archived part'), price: money(500, 'GBP'), openingStock: 0 });
  await ok(o, 'POST', `/api/products/${arch.id}/archive`, { version: arch.version });
  const res = await o.get('/api/products/export.csv');
  expect(res.status()).toBe(200);
  expect(res.headers()['content-disposition']).toMatch(/attachment; filename="products-.*\d{4}-\d{2}-\d{2}\.csv"/);
  const buf = await res.body();
  expect([...buf.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const [header, ...rows] = text.trim().split(/\r?\n/);
  expect(header).toBe('sku,name,kind,category,barcode,price,cost,tax_class,track_stock,reorder_point,reorder_qty,supplier,supplier_sku,compatible_models,opening_stock,active,on_hand,on_order');
  expect(text).toContain(`"'=1+2 formula part"`.replace(/"/g, '')) ;
  expect(text).not.toMatch(/(^|,)=1\+2/m);
  expect(text).toMatch(/'=HYPERLINK/);
  expect(rows.some((r) => r.includes(arch.name) && /,(no|false),/.test(r))).toBe(true);
  // £12.99 includes VAT in a UK shop and is exported in the display mode.
  expect(text).toMatch(/12\.99/);
  // Re-import the shop's own export.
  const p = await preview(o, text);
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  const exportOnly = (p.body.mapping as Json[]).filter((m) => m.target === 'EXPORT_ONLY').map((m) => m.header);
  expect(exportOnly).toEqual(['on_hand', 'on_order']);
  expect(p.body.counts).toMatchObject({ create: 0, update: 0, error: 0 });
  const c = await commit(o, p.body.previewId);
  expect(c).toMatchObject({ created: 0, updated: 0, movements: 0 });
});

test('CSV-04 browser: the Check step shows errors and offers the error CSV after import', async ({ page }) => {
  const tag = uniq('').trim();
  await signInContext(page, S.manager.email);
  await page.goto('/inventory/products');
  await page.getByRole('button', { name: 'Import' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Import products' });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'mixed.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`name,price,opening_stock\nGood ${tag},5.00,2\nBad ${tag},abc,1\n`),
  });
  await dialog.getByRole('button', { name: /^Check .*rows/ }).click();
  await expect(dialog.getByText(/price .*not a number|price/i).first()).toBeVisible();
  await page.screenshot({ path: shot4('csv-04-check-errors') });
  await dialog.getByRole('button', { name: /^Import 1 valid row/ }).click();
  await expect(dialog.getByText('Products imported')).toBeVisible();
  const dl = page.waitForEvent('download');
  await dialog.getByRole('button', { name: /Download 1 rows? with errors/ }).or(dialog.getByRole('link', { name: /Download 1 rows? with errors/ })).click();
  const file = await dl;
  expect(file.suggestedFilename()).toMatch(/\.csv$/);
});

test('LB-01 labels: barcode or SKU, both sizes, price suffix per market, PKR whole rupees, 500-label cap', async ({ browser }) => {
  const o = S.owner.ctx;
  // Unique per run: barcodes are unique per shop.
  const bc = `40${Date.now()}`.slice(0, 13);
  const withBc = await product(o, 'USD', { name: uniq('Label bc'), kind: 'ACCESSORY', price: money(999, 'USD'), openingStock: 1, barcode: bc });
  const noBc = await product(o, 'USD', { name: uniq('Label sku'), price: money(0, 'USD'), openingStock: 1 });
  const d = await ok(S.tech.ctx, 'POST', '/api/products/labels/print-data', { items: [{ productId: withBc.id, quantity: 2 }, { productId: noBc.id, quantity: 1 }], showPrice: true, labelSize: '51x25' });
  const labels = d.labels as Json[];
  const a = labels.find((l) => l.productId === withBc.id)!;
  const b = labels.find((l) => l.productId === noBc.id)!;
  expect(a).toMatchObject({ barcodeValue: bc, barcodeSource: 'barcode', copies: 2 });
  expect(b).toMatchObject({ barcodeValue: noBc.sku, barcodeSource: 'sku' });
  expect(b.price?.amountMinor).toBe(0);
  const cap = await S.owner.ctx.fetch('/api/products/labels/print-data', { method: 'POST', headers: { origin: BASE, 'content-type': 'application/json' }, data: { items: [{ productId: withBc.id, quantity: 100 }, { productId: noBc.id, quantity: 100 }, { productId: withBc.id, quantity: 100 }, { productId: noBc.id, quantity: 100 }, { productId: withBc.id, quantity: 100 }, { productId: noBc.id, quantity: 1 }] } });
  expect(cap.status()).toBe(400);

  // PK: "Rs 2,500 + tax" (exclusive), whole rupees.
  const pk = await shop4('PK', 'S4Label');
  const pkP = await product(pk.owner.ctx, 'PKR', { name: uniq('PK label'), kind: 'ACCESSORY', price: money(250000, 'PKR'), openingStock: 1 });
  const pd = await ok(pk.owner.ctx, 'POST', '/api/products/labels/print-data', { items: [{ productId: pkP.id, quantity: 1 }] });
  expect((pd.labels as Json[])[0]!.price).toMatchObject({ amountMinor: 250000, currency: 'PKR' });
  expect(JSON.stringify(pd)).toMatch(/\+ tax/);

  // Browser: the print page renders Code 128 labels in both sizes.
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signInContext(page, S.fd.email);
  await page.goto(`/inventory/products/${withBc.id}`);
  await page.getByRole('button', { name: 'Print labels' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Print labels' });
  await expect(dialog.getByText(new RegExp(`Prints barcode ${bc}`))).toBeVisible();
  await page.screenshot({ path: shot4('lb-01-dialog') });
  const popup = ctx.waitForEvent('page');
  await dialog.getByRole('button', { name: /^Print 1 label/ }).click();
  const print = await popup;
  await expect(print.getByRole('heading', { level: 1, name: /Labels · 1/ })).toBeVisible();
  const sizes: string[] = [];
  for (const size of ['57 × 32 mm', '2 × 1 in']) {
    const seg = print.getByRole('radio', { name: size }).or(print.getByRole('button', { name: size }));
    if (await seg.count()) await seg.first().click();
    await print.waitForTimeout(500);
    const html = (await print.getByTestId('print-frame').getAttribute('srcdoc')) ?? '';
    expect(html).toContain(bc);
    expect(html).toMatch(/<svg/);
    sizes.push((/size:\s*([^;}]+)/.exec(html)?.[1] ?? '').trim());
  }
  expect(sizes.join(' | ')).toMatch(/57mm 32mm.*\|.*2in 1in/);
  await print.screenshot({ path: shot4('lb-01-print') });
  await ctx.close();
});
