import { expect, test } from '@playwright/test';
import { auditEvents, signInContext } from './support/stack';
import { call, freshShop, member, ok, type Json } from './support/sprint2';
import { createProduct, createService, price, shot3 } from './support/sprint3';

/**
 * Sprint 3 §1 price list (PL1–PL4) and §2.2 parts (PA1), on the real stack.
 * PL-01 UI create/edit/archive · PL-02 duplicate + audit · PL-03 search by model words + ranking · PL-04 CSV import
 * with row errors + error CSV + commit + idempotent re-import · PL-05 export (BOM, formula injection) · PL-06 per role
 * (O/M manage, FD/T read only, cost hidden) · PL-07 parts.
 */

test('PL-01 owner creates, edits, archives and restores a service in Settings → Price list', async ({ page }) => {
  const s = await freshShop('US', 'PL1');
  await signInContext(page, s.owner.email);
  await page.goto('/settings/price-list');
  await expect(page.getByRole('heading', { level: 1, name: 'Price list' })).toBeVisible();
  await expect(page.getByText(/excl\. sales tax/).first()).toBeVisible();
  // Empty state copy (PL screens).
  await expect(page.getByRole('heading', { name: /Add your first service or import a spreadsheet/i })).toBeVisible();

  await page.getByRole('button', { name: 'New service' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'New service' });
  await dlg.getByRole('textbox', { name: 'Name' }).fill('Free diagnostic QA');
  await dlg.getByRole('textbox', { name: /Price/ }).fill('0');
  await dlg.getByRole('button', { name: 'Save service' }).click();
  await expect(dlg).toBeHidden();
  const row = page.getByRole('row', { name: /Free diagnostic QA/ });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Free'); // price 0 is shown as "Free"

  await page.getByRole('button', { name: 'New service' }).first().click();
  await dlg.getByRole('textbox', { name: 'Name' }).fill('Battery swap QA');
  await dlg.getByRole('textbox', { name: /Price/ }).fill('79.5');
  await dlg.getByRole('button', { name: 'Save service' }).click();
  await expect(dlg).toBeHidden();
  await expect(page.getByRole('row', { name: /Battery swap QA/ })).toContainText('$79.50');

  // Edit the price.
  await page.getByRole('link', { name: 'Battery swap QA' }).click();
  const edit = page.getByRole('dialog');
  await edit.getByRole('textbox', { name: /Price/ }).fill('89');
  await edit.getByRole('button', { name: /Save/ }).click();
  await expect(edit).toBeHidden();
  await expect(page.getByRole('row', { name: /Battery swap QA/ })).toContainText('$89.00');

  // Archive through the row menu → hidden from the list (and pickers), visible with Show archived; restore.
  await page.getByRole('button', { name: 'Actions for Battery swap QA' }).click();
  await page.getByRole('menuitem', { name: /Archive/ }).click();
  const confirm = page.getByRole('dialog');
  if (await confirm.isVisible().catch(() => false)) await confirm.getByRole('button', { name: /Archive/ }).click();
  await expect(page.getByRole('row', { name: /Battery swap QA/ })).toBeHidden();
  const list = (await ok(s.owner.ctx, 'GET', '/api/services?q=battery')).items as Json[];
  expect(list.map((x) => x.name)).not.toContain('Battery swap QA');
  await page.getByRole('switch', { name: 'Show archived' }).click();
  await expect(page.getByRole('row', { name: /Battery swap QA/ })).toBeVisible();
  await page.screenshot({ path: shot3('pl-01-price-list'), fullPage: true });
  await page.getByRole('button', { name: 'Actions for Battery swap QA' }).click();
  await page.getByRole('menuitem', { name: /Restore/ }).click();
  await expect
    .poll(async () => ((await ok(s.owner.ctx, 'GET', '/api/services?q=battery')).items as Json[]).map((x) => x.name))
    .toContain('Battery swap QA');

  const actions = (await auditEvents(s.owner.ctx)).map((e) => e.action);
  for (const a of ['service.created', 'service.updated', 'service.archived', 'service.restored']) expect(actions).toContain(a);
});

test('PL-02 duplicate service → 409 SERVICE_DUPLICATE; model needs type+brand; PKR whole rupees; edit never changes ticket lines', async () => {
  const s = await freshShop('US', 'PL2');
  const body = { name: 'Screen replacement', deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13', price: price(12900, 'USD') };
  const svc = await createService(s.owner.ctx, body);
  const dup = await call(s.owner.ctx, 'POST', '/api/services', { ...body, model: 'iphone13 ' });
  expect(dup.status, 'modelKey normalised: "iphone13 " = "iPhone 13"').toBe(409);
  expect(dup.body.code).toBe('SERVICE_DUPLICATE');
  expect(dup.body.message).toMatch(/already exists for/i);
  const noBrand = await call(s.owner.ctx, 'POST', '/api/services', { name: 'X', model: 'iPhone 13', price: price(100, 'USD') });
  expect(noBrand.status).toBe(400);

  const pk = await freshShop('PK', 'PL2pk');
  const paisa = await call(pk.owner.ctx, 'POST', '/api/services', { name: 'Paisa', price: price(499950, 'PKR') });
  expect(paisa.status, 'PKR must be whole rupees').toBe(400);

  // Price change never alters existing lines (B8).
  const { checkIn } = await import('./support/sprint2');
  const t = await checkIn(s.owner.ctx);
  const v0 = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/items`)).itemsVersion;
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: v0, item: { kind: 'SERVICE', serviceId: svc.id } });
  await ok(s.owner.ctx, 'PATCH', `/api/services/${svc.id}`, { version: svc.version, price: price(15900, 'USD') });
  const after = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/items`);
  expect(after.items[0].unitPriceMinor).toBe(12900);
  const ev = (await auditEvents(s.owner.ctx)).find((e) => e.action === 'service.updated')!;
  const audit = await ok(s.owner.ctx, 'GET', `/api/audit-events/${ev.id}`);
  expect(JSON.stringify(audit)).toMatch(/12900/);
  expect(JSON.stringify(audit)).toMatch(/15900/);
});

test('PL-03 search matches model words in any order, case/accent-insensitive; exact model ranks first', async () => {
  const s = await freshShop('US', 'PL3');
  await createService(s.owner.ctx, { name: 'Screen replacement', deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13', price: price(12900, 'USD') });
  await createService(s.owner.ctx, { name: 'Screen replacement', deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 12', price: price(11900, 'USD') });
  await createService(s.owner.ctx, { name: 'Screen replacement', deviceType: 'PHONE', brand: 'Apple', price: price(14900, 'USD') });
  await createService(s.owner.ctx, { name: 'Écran diagnostic', price: price(0, 'USD') });
  const q = async (text: string) => ((await ok(s.owner.ctx, 'GET', `/api/services?q=${encodeURIComponent(text)}`)).items as Json[]);
  const r1 = await q('13 screen iphone');
  expect(r1.map((x) => `${x.name}|${x.model}`)).toContain('Screen replacement|iPhone 13');
  expect(r1.some((x) => x.model === 'iPhone 12'), 'another model only when searched explicitly').toBe(false);
  expect((await q('ECRAN')).map((x) => x.name)).toContain('Écran diagnostic');
  expect((await q('ecran')).length).toBe(1);

  // Ranking for a ticket's device: exact model → same brand any model → any.
  const { checkIn } = await import('./support/sprint2');
  const t = await checkIn(s.owner.ctx);
  const ranked = (await ok(s.owner.ctx, 'GET', `/api/services?q=screen&deviceId=${t.device.id}`)).items as Json[];
  expect(ranked[0]).toMatchObject({ model: 'iPhone 13' });
  expect(ranked[1]).toMatchObject({ model: null, brand: 'Apple' });
});

const CSV_HEADER = 'code,name,device_type,brand,model,price,tax_class,tax_rate_name,duration_minutes,warranty_days,issue_code,linked_parts,active';

test('PL-04 CSV import: template, preview with per-row errors, error CSV download, commit, idempotent re-import', async () => {
  const s = await freshShop('US', 'PL4');
  await createProduct(s.owner.ctx, { name: 'iPhone 13 screen', sku: 'SCR-13', price: price(6000, 'USD') });
  const tpl = await s.owner.ctx.get('/api/services/import-template.csv');
  expect(tpl.status()).toBe(200);
  const tplText = await tpl.text();
  expect(tplText.replace(/^﻿/, '').split(/\r?\n/)[0]).toBe(CSV_HEADER);

  // Semicolon-separated, BOM, an unknown column, one duplicate pair, bad price, bad type, unknown SKU, Excel quotes.
  const rows = [
    `${CSV_HEADER.replace(/,/g, ';')};colour`,
    'SR-13;Screen replacement;PHONE;Apple;iPhone 13;129.00;SERVICES;;60;90;SCREEN_CRACKED;SCR-13:1:included;true;red',
    ';"Battery; swap";PHONE;Apple;;79;SERVICES;;;90;;;true;',
    ';Bad price;PHONE;Apple;;abc;SERVICES;;;90;;;true;',
    ';Bad type;Mobile;Apple;;10;SERVICES;;;90;;;true;',
    ';Unknown part;PHONE;Apple;;10;SERVICES;;;90;;BAT-13:1:included;true;',
    ';Twice;;;;5;SERVICES;;;90;;;true;',
    ';Twice;;;;6;SERVICES;;;90;;;true;',
    '',
    '',
  ];
  const csv = '﻿' + rows.join('\r\n');
  const prev = await s.owner.ctx.post('/api/services/import/preview', {
    multipart: { file: { name: 'prices.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') } },
  });
  const pv = (await prev.json()) as Json;
  expect(prev.status(), JSON.stringify(pv)).toBe(200);
  expect(pv.separator).toBe(';');
  expect(pv.unknownColumns).toEqual(['colour']);
  expect(pv.counts).toMatchObject({ create: 2, error: 5 });
  const errs = (pv.rows as Json[]).filter((r) => r.outcome === 'ERROR');
  const msgs = errs.flatMap((r) => (r.errors as Json[]).map((e) => e.message)).join('\n');
  expect(msgs).toMatch(/price 'abc' is not a number/);
  expect(msgs).toMatch(/device_type 'Mobile'/);
  expect(msgs).toMatch(/BAT-13/);
  expect(errs.filter((r) => r.name === 'Twice')).toHaveLength(2);
  expect((pv.rows as Json[]).find((r) => r.name === 'Battery; swap')?.outcome).toBe('CREATE');

  const commit = await ok(s.owner.ctx, 'POST', `/api/services/import/${pv.previewId}/commit`);
  expect(commit).toMatchObject({ created: 2, updated: 0, skipped: 5 });
  expect(commit.errorCsvUrl).toBeTruthy();
  const errCsv = await s.owner.ctx.get(`/api/services/import/${pv.previewId}/errors.csv`);
  expect(errCsv.status()).toBe(200);
  expect(errCsv.headers()['content-type']).toMatch(/text\/csv/);
  const errText = await errCsv.text();
  expect(errText.split(/\r?\n/).filter(Boolean)).toHaveLength(6); // header + 5 error rows
  expect(errText.split(/\r?\n/)[0]).toMatch(/errors/);
  expect(errText).toMatch(/Bad price/);

  const svc = ((await ok(s.owner.ctx, 'GET', '/api/services?q=screen')).items as Json[])[0]!;
  expect(svc).toMatchObject({ code: 'SR-13', priceMinor: 12900, issueCode: 'SCREEN_CRACKED', durationMinutes: 60 });
  expect(svc.parts?.[0] ?? (await ok(s.owner.ctx, 'GET', `/api/services/${svc.id}`)).parts[0]).toMatchObject({ quantity: 1, chargeMode: 'INCLUDED' });
  expect((await auditEvents(s.owner.ctx)).map((e) => e.action)).toContain('pricelist.imported');

  // PL3.8: importing the export of the same shop → 0 created, 0 updated.
  const exp = await s.owner.ctx.get('/api/services/export.csv');
  const again = await s.owner.ctx.post('/api/services/import/preview', {
    multipart: { file: { name: 'export.csv', mimeType: 'text/csv', buffer: Buffer.from(await exp.body()) } },
  });
  const pv2 = (await again.json()) as Json;
  expect(pv2.counts, JSON.stringify(pv2.rows)).toMatchObject({ create: 0, update: 0, error: 0 });

  // Missing required column fails the whole file.
  const bad = await s.owner.ctx.post('/api/services/import/preview', {
    multipart: { file: { name: 'x.csv', mimeType: 'text/csv', buffer: Buffer.from('code,device_type\nA,PHONE\n') } },
  });
  expect(bad.status()).toBe(400);
  expect((await bad.json()).code).toBe('CSV_INVALID');

  // Stale preview: a second preview is invalidated when another import commits (STALE_RECORD).
  const p1 = (await (await s.owner.ctx.post('/api/services/import/preview', {
    multipart: { file: { name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from(`${CSV_HEADER}\n,Alpha,,,,1,SERVICES,,,90,,,true\n`) } },
  })).json()) as Json;
  const p2 = (await (await s.owner.ctx.post('/api/services/import/preview', {
    multipart: { file: { name: 'b.csv', mimeType: 'text/csv', buffer: Buffer.from(`${CSV_HEADER}\n,Beta,,,,1,SERVICES,,,90,,,true\n`) } },
  })).json()) as Json;
  await ok(s.owner.ctx, 'POST', `/api/services/import/${p1.previewId}/commit`);
  const stale = await call(s.owner.ctx, 'POST', `/api/services/import/${p2.previewId}/commit`);
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('STALE_RECORD');
});

test('PL-04b import wizard in the UI shows the preview and offers the error CSV', async ({ page }) => {
  const s = await freshShop('US', 'PL4b');
  await signInContext(page, s.owner.email);
  await page.goto('/settings/price-list');
  await page.getByRole('button', { name: 'Import' }).first().click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toBeVisible();
  const csv = `${CSV_HEADER}\n,Good row,,,,10,SERVICES,,,90,,,true\n,Bad row,,,,abc,SERVICES,,,90,,,true\n`;
  await dlg.locator('input[type=file]').setInputFiles({ name: 'p.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(dlg.getByText(/price 'abc' is not a number/)).toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: shot3('pl-04-import-preview') });
  await dlg.getByRole('button', { name: /Import 1 valid row/ }).click();
  const dl = page.waitForEvent('download');
  await dlg.getByRole('button', { name: /error/i }).or(dlg.getByRole('link', { name: /error/i })).first().click();
  const file = await dl;
  expect(file.suggestedFilename()).toMatch(/\.csv$/);
});

test('PL-05 export: UTF-8 BOM, archived rows, formula-injection cells prefixed with an apostrophe', async () => {
  const s = await freshShop('US', 'PL5');
  await createService(s.owner.ctx, { name: '=HYPERLINK("http://evil")', price: price(1000, 'USD') });
  await createService(s.owner.ctx, { name: '+SUM(1,2)', price: price(1000, 'USD') });
  await createService(s.owner.ctx, { name: '@cmd', price: price(1000, 'USD') });
  const minus = await createService(s.owner.ctx, { name: '-2+3', price: price(1000, 'USD'), notes: 'x' });
  await ok(s.owner.ctx, 'POST', `/api/services/${minus.id}/archive`);
  const res = await s.owner.ctx.get('/api/services/export.csv');
  expect(res.status()).toBe(200);
  expect(res.headers()['content-disposition']).toMatch(/attachment; filename="price-list-\d{4}-\d{2}-\d{2}\.csv"/);
  const bytes = await res.body();
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const text = bytes.toString('utf8');
  expect(text).toContain(`'=HYPERLINK`);
  expect(text).toContain(`'+SUM(1,2)`);
  expect(text).toContain(`'@cmd`);
  expect(text).toContain(`'-2+3`);
  const lines = text.split(/\r?\n/).filter(Boolean);
  expect(lines.find((l) => l.includes(`'-2+3`))).toMatch(/,false$/);
  for (const l of lines.slice(1)) expect(l, `no cell starts with a formula char: ${l}`).not.toMatch(/(^|,)"?[=+@]/);
});

test('PL-06 per role: O/M manage the price list; FD/T read it (pickers) but cannot create, import or export; cost hidden', async ({ page }) => {
  const s = await freshShop('US', 'PL6');
  const mgr = await member(s, 'MANAGER');
  const fd = await member(s, 'FRONT_DESK');
  const tech = await member(s, 'TECHNICIAN');
  const svc = await createService(mgr.ctx, { name: 'Mgr service', price: price(1000, 'USD') });
  const part = await createProduct(mgr.ctx, { name: 'Mgr part', sku: 'MGR-1', price: price(500, 'USD'), cost: price(200, 'USD') });
  expect(part.costMinor).toBe(200);
  for (const u of [fd, tech]) {
    expect((await call(u.ctx, 'GET', '/api/services')).status).toBe(200);
    expect((await call(u.ctx, 'GET', `/api/services/${svc.id}`)).status).toBe(200);
    expect((await call(u.ctx, 'POST', '/api/services', { name: 'nope', price: price(1, 'USD') })).status).toBe(403);
    expect((await call(u.ctx, 'PATCH', `/api/services/${svc.id}`, { version: svc.version, name: 'x' })).status).toBe(403);
    expect((await call(u.ctx, 'POST', `/api/services/${svc.id}/archive`)).status).toBe(403);
    expect((await call(u.ctx, 'GET', '/api/services/export.csv')).status).toBe(403);
    expect((await call(u.ctx, 'GET', '/api/services/import-template.csv')).status).toBe(403);
    const imp = await u.ctx.post('/api/services/import/preview', { multipart: { file: { name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from(`${CSV_HEADER}\n`) } } });
    expect(imp.status()).toBe(403);
    const p = await ok(u.ctx, 'GET', `/api/products/${part.id}`);
    expect(p).not.toHaveProperty('costMinor');
    expect((await call(u.ctx, 'POST', '/api/products', { name: 'n', sku: 'N-1', price: price(1, 'USD') })).status).toBe(403);
  }
  // Nav: FD has no Price list in Settings; direct URL shows no-access.
  await signInContext(page, fd.email);
  await page.goto('/settings');
  await expect(page.getByRole('link', { name: 'Price list' })).toHaveCount(0);
  await page.goto('/settings/price-list');
  await expect(page.getByRole('button', { name: 'New service' })).toHaveCount(0);
  await expect(page.getByText(/don.t have access|not allowed|no access|permission/i).first()).toBeVisible();
});

test('PL-07 parts: create/edit/archive, SKU unique case-insensitive, audit, cost needs view_cost', async () => {
  const s = await freshShop('US', 'PL7');
  const p = await createProduct(s.owner.ctx, { name: 'Battery 13', sku: 'BAT-13', price: price(3000, 'USD'), cost: price(1200, 'USD'), deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' });
  const dup = await call(s.owner.ctx, 'POST', '/api/products', { name: 'Other', sku: 'bat-13', price: price(1, 'USD') });
  expect(dup.status).toBe(409);
  expect(dup.body.code).toBe('PRODUCT_SKU_TAKEN');
  const upd = await ok(s.owner.ctx, 'PATCH', `/api/products/${p.id}`, { version: p.version, price: price(3500, 'USD') });
  expect(upd.priceMinor).toBe(3500);
  await ok(s.owner.ctx, 'POST', `/api/products/${p.id}/archive`);
  expect(((await ok(s.owner.ctx, 'GET', '/api/products?q=battery')).items as Json[]).length).toBe(0);
  await ok(s.owner.ctx, 'POST', `/api/products/${p.id}/restore`);
  const actions = (await auditEvents(s.owner.ctx)).map((e) => e.action);
  for (const a of ['product.created', 'product.updated', 'product.archived', 'product.restored']) expect(actions).toContain(a);
});
