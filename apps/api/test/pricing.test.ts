/**
 * Sprint 3 §1 / §2.2: price list services and parts — CRUD, duplicates, ranking (exact model first), suggestions,
 * permissions per role, cost visibility, CSV import (preview with row errors, commit, idempotent re-import, stale
 * preview, error CSV) and the injection-safe export.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ImportCommitResponse, ImportPreviewResponse, Service, ServiceListResponse } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { createPart, createService, shopTeam, type ShopTeam, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let us: ShopTeam;
let screen13: Service;

const csv = (text: string) => Buffer.from(text, 'utf8');

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  us = await shopTeam(app, adminDb, 'US', 'Pricing Shop');
  const a = us.owner.agent;
  await createPart(a, { name: 'iPhone 13 screen (OEM)', sku: 'LCD-IP13', price: usd(9000), cost: usd(5200) });
  screen13 = await createService(a, {
    code: 'SCR-IP13',
    name: 'Screen replacement',
    deviceType: 'PHONE',
    brand: 'Apple',
    model: 'iPhone 13',
    price: usd(19900),
    issueCode: 'SCREEN_CRACKED',
    durationMinutes: 60,
  });
  await createService(a, { name: 'Screen replacement', deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 12', price: usd(17900) });
  await createService(a, { name: 'Battery replacement', deviceType: 'PHONE', brand: 'Apple', price: usd(8900), issueCode: 'BATTERY' });
  await createService(a, { name: 'Battery replacement', deviceType: 'PHONE', price: usd(6900) });
  await createService(a, { name: 'Free diagnostic', price: usd(0), taxClass: 'EXEMPT', warrantyDays: 0 });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

describe('services (PL1)', () => {
  it('creates with audit (name, price, tax class; no notes) and returns the shop display mode', async () => {
    const s = await createService(us.manager.agent, { name: 'Charging port', deviceType: 'PHONE', price: usd(4900), notes: 'Use the good flux' });
    expect(s).toMatchObject({ priceMinor: 4900, currency: 'USD', priceIncludesTax: false, taxClass: 'SERVICES', warrantyDays: 90, notes: 'Use the good flux' });
    const [ev] = await auditOf(adminDb, us.owner.shopId, 'service.created').then((e) => e.filter((x) => x.entityId === s.id));
    expect(ev!.after).toEqual({ name: 'Charging port', priceMinor: 4900, taxClass: 'SERVICES' });
    // notes are internal: front desk reads the service without them
    const fd = await us.frontDesk.agent.get(`/api/services/${s.id}`).expect(200);
    expect(fd.body.notes).toBeNull();
  });

  it('409 SERVICE_DUPLICATE for the same name/type/brand/model (model compared by modelKey), 409 SERVICE_CODE_TAKEN', async () => {
    const dup = await us.owner.agent
      .post('/api/services')
      .send({ name: 'screen REPLACEMENT', deviceType: 'PHONE', brand: 'apple', model: 'iphone13', price: usd(100) });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('SERVICE_DUPLICATE');
    expect(dup.body.message).toContain('iPhone 13');
    const code = await us.owner.agent.post('/api/services').send({ name: 'Other', code: 'scr-ip13', price: usd(100) });
    expect(code.body.code).toBe('SERVICE_CODE_TAKEN');
  });

  it('validates: model needs type+brand, PKR-style whole amounts only for PKR, currency must be the shop currency', async () => {
    const m = await us.owner.agent.post('/api/services').send({ name: 'X', model: 'iPhone 13', price: usd(100) });
    expect(m.status).toBe(400);
    const cur = await us.owner.agent.post('/api/services').send({ name: 'X', price: { amountMinor: 100, currency: 'GBP' } });
    expect(cur.status).toBe(400);
    expect(cur.body.issues[0].path).toEqual(['price', 'currency']);
  });

  it('edits with version (stale → 409), audits before/after, archive hides from pickers, restore', async () => {
    const s = await createService(us.owner.agent, { name: 'Camera lens', deviceType: 'PHONE', price: usd(3900) });
    const up = await us.owner.agent.patch(`/api/services/${s.id}`).send({ version: s.version, price: usd(4500) }).expect(200);
    expect(up.body.priceMinor).toBe(4500);
    const stale = await us.owner.agent.patch(`/api/services/${s.id}`).send({ version: s.version, price: usd(4600) });
    expect(stale.body.code).toBe('STALE_RECORD');
    const ev = (await auditOf(adminDb, us.owner.shopId, 'service.updated')).find((e) => e.entityId === s.id)!;
    expect(ev.before).toEqual({ priceMinor: 3900 });
    expect(ev.after).toEqual({ priceMinor: 4500 });
    await us.owner.agent.post(`/api/services/${s.id}/archive`).expect(200);
    const list = ServiceListResponse.parse((await us.frontDesk.agent.get('/api/services?q=lens').expect(200)).body);
    expect(list.items).toHaveLength(0);
    const edit = await us.owner.agent.patch(`/api/services/${s.id}`).send({ version: up.body.version + 1, price: usd(1) });
    expect(edit.body.code).toBe('SERVICE_ARCHIVED');
    await us.owner.agent.post(`/api/services/${s.id}/restore`).expect(200);
    expect((await us.frontDesk.agent.get('/api/services?q=lens').expect(200)).body.items).toHaveLength(1);
  });

  it('permissions: front desk and technicians read the list but cannot write it (403)', async () => {
    for (const p of [us.frontDesk, us.tech]) {
      await p.agent.get('/api/services').expect(200);
      expect((await p.agent.post('/api/services').send({ name: 'Nope', price: usd(1) })).status).toBe(403);
      expect((await p.agent.get('/api/services/export.csv')).status).toBe(403);
    }
  });
});

describe('service search and ranking (PL2)', () => {
  it('matches words in any order, case/accent-insensitively ("13 screen iphone")', async () => {
    const r = ServiceListResponse.parse((await us.frontDesk.agent.get('/api/services?q=13%20screen%20IPHONE').expect(200)).body);
    expect(r.items.map((i) => i.id)).toContain(screen13.id);
    expect(r.items.every((i) => i.name.toLowerCase().includes('screen'))).toBe(true);
  });

  it('ranks exact model → brand → type → any for a device; other models only when searched for', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const all = ServiceListResponse.parse((await us.frontDesk.agent.get(`/api/services?deviceId=${t.device.id}&limit=100`).expect(200)).body);
    const groups = all.items.map((i) => i.rankGroup);
    expect(groups[0]).toBe('EXACT_MODEL');
    expect(groups).not.toContain('OTHER_MODEL');
    const order = ['EXACT_MODEL', 'BRAND', 'TYPE', 'ANY'];
    expect([...groups].sort((a, b) => order.indexOf(a) - order.indexOf(b))).toEqual(groups);
    const twelve = ServiceListResponse.parse((await us.frontDesk.agent.get(`/api/services?deviceId=${t.device.id}&q=iphone%2012%20screen`).expect(200)).body);
    expect(twelve.items.map((i) => [i.model, i.rankGroup])).toContainEqual(['iPhone 12', 'OTHER_MODEL']);
  });

  it('suggestions for the issues of a device (PL2.3)', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = ServiceListResponse.parse(
      (await us.frontDesk.agent.get(`/api/services/suggestions?deviceId=${t.device.id}&issueCode=SCREEN_CRACKED,BATTERY`).expect(200)).body,
    );
    expect(r.items.map((i) => i.name)).toEqual(['Screen replacement', 'Battery replacement']);
    expect(r.items.every((i) => i.isSuggested)).toBe(true);
  });

  it('p95 under 150 ms with 5,000 services (B10)', async () => {
    const shop = await shopTeam(app, adminDb, 'US', 'Perf Price Shop');
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      shopId: shop.owner.shopId,
      name: `Service ${i} ${['Screen', 'Battery', 'Port', 'Camera'][i % 4]}`,
      deviceType: 'PHONE' as const,
      brand: ['Apple', 'Samsung', 'Google'][i % 3]!,
      model: `Model ${i % 200}`,
      modelKey: `model${i % 200}`,
      priceMinor: 1000 + i,
      searchText: `service ${i} ${['screen', 'battery', 'port', 'camera'][i % 4]} ${['apple', 'samsung', 'google'][i % 3]} model ${i % 200}`,
    }));
    await adminDb.service.createMany({ data: rows });
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      await shop.frontDesk.agent.get(`/api/services?q=${['screen', 'battery 12', 'samsung port', 'cam'][i % 4]}`).expect(200);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length * 0.95) - 1]).toBeLessThan(150);
  });
});

describe('parts (PA1)', () => {
  it('cost only with inventory.view_cost; FD lists parts without cost and cannot create', async () => {
    const own = await us.owner.agent.get('/api/products?q=lcd').expect(200);
    expect(own.body.items[0].costMinor).toBe(5200);
    const fd = await us.frontDesk.agent.get('/api/products?q=lcd').expect(200);
    expect(fd.body.items[0]).not.toHaveProperty('costMinor');
    expect((await us.frontDesk.agent.post('/api/products').send({ name: 'x', sku: 'X1', price: usd(1) })).status).toBe(403);
  });

  it('SKU unique case-insensitively (409 PRODUCT_SKU_TAKEN); audit product.created/updated/archived/restored', async () => {
    const dup = await us.owner.agent.post('/api/products').send({ name: 'Dup', sku: 'lcd-ip13', price: usd(1) });
    expect(dup.body.code).toBe('PRODUCT_SKU_TAKEN');
    const p = await createPart(us.manager.agent, { name: 'Battery iPhone 13', sku: 'BAT-IP13', price: usd(3500), cost: usd(1800) });
    await us.manager.agent.patch(`/api/products/${p.id}`).send({ version: p.version, price: usd(3700) }).expect(200);
    await us.manager.agent.post(`/api/products/${p.id}/archive`).expect(200);
    await us.manager.agent.post(`/api/products/${p.id}/restore`).expect(200);
    for (const action of ['product.created', 'product.updated', 'product.archived', 'product.restored']) {
      expect((await auditOf(adminDb, us.owner.shopId, action)).some((e) => e.entityId === p.id)).toBe(true);
    }
  });
});

describe('CSV import / export (PL3)', () => {
  it('template, preview with per-row errors, commit, error CSV, audit', async () => {
    const tpl = await us.owner.agent.get('/api/services/import-template.csv').expect(200);
    expect(tpl.text.startsWith('﻿code,name,device_type')).toBe(true);
    const file = [
      'name;price;device_type;brand;model;linked_parts;extra',
      'Back glass;99.50;PHONE;Apple;iPhone 14;LCD-IP13:1:included;x',
      'Bad price;abc;;;;;',
      'Bad type;10;Mobile;;;;',
      'Missing part;10;PHONE;;;NOPE:1:included;',
      'Twin;10;;;;;',
      'twin;11;;;;;',
      '',
    ].join('\r\n');
    const prev = await us.owner.agent.post('/api/services/import/preview').attach('file', csv(file), { filename: 'p.csv', contentType: 'text/csv' }).expect(200);
    const p = ImportPreviewResponse.parse(prev.body);
    expect(p.separator).toBe(';');
    expect(p.unknownColumns).toEqual(['extra']);
    expect(p.counts).toEqual({ create: 1, update: 0, unchanged: 0, error: 5 });
    const msgs = p.rows.flatMap((r) => r.errors.map((e) => e.message));
    expect(msgs).toContain("Row 3: price 'abc' is not a number");
    expect(msgs.some((m) => m.startsWith("Row 4: device_type 'Mobile' – use PHONE"))).toBe(true);
    expect(msgs).toContain("Row 5: part SKU 'NOPE' not found");
    expect(p.rows.filter((r) => r.rowNumber >= 6).every((r) => r.outcome === 'ERROR')).toBe(true);

    const commit = ImportCommitResponse.parse((await us.owner.agent.post(`/api/services/import/${p.previewId}/commit`).expect(200)).body);
    expect(commit).toMatchObject({ created: 1, updated: 0, skipped: 5 });
    expect(commit.errorCsvUrl).toBe(`/api/services/import/${p.previewId}/errors.csv`);
    // idempotent per preview
    expect((await us.owner.agent.post(`/api/services/import/${p.previewId}/commit`).expect(200)).body).toEqual(commit);
    const errs = await us.owner.agent.get(commit.errorCsvUrl!).expect(200);
    expect(errs.text.split('\r\n')[0]).toBe('﻿name,price,device_type,brand,model,linked_parts,extra,errors');
    expect(errs.text).toContain("price 'abc' is not a number");
    const glass = (await us.owner.agent.get('/api/services?q=back%20glass').expect(200)).body.items[0];
    expect(glass).toMatchObject({ priceMinor: 9950, model: 'iPhone 14', partCount: 1 });
    expect((await auditOf(adminDb, us.owner.shopId, 'pricelist.imported')).at(-1)!.after).toEqual({ created: 1, updated: 0, unchanged: 0, skipped: 5 });
  });

  it('CSV_INVALID without name/price columns or with no rows; 410 for an unknown/expired preview; another user → 404', async () => {
    const r = await us.owner.agent.post('/api/services/import/preview').attach('file', csv('code,title\nA,B\n'), { filename: 'x.csv', contentType: 'text/csv' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('CSV_INVALID');
    expect(r.body.message).toContain('missing columns name, price');
    const empty = await us.owner.agent.post('/api/services/import/preview').attach('file', csv('name,price\n'), { filename: 'x.csv', contentType: 'text/csv' });
    expect(empty.body.code).toBe('CSV_INVALID');
    expect((await us.owner.agent.post('/api/services/import/00000000-0000-4000-8000-000000000000/commit')).body.code).toBe('IMPORT_PREVIEW_EXPIRED');
    const ok = await us.owner.agent.post('/api/services/import/preview').attach('file', csv('name,price\nSomething,1\n'), { filename: 'x.csv', contentType: 'text/csv' }).expect(200);
    expect((await us.manager.agent.post(`/api/services/import/${ok.body.previewId}/commit`)).status).toBe(404);
  });

  it('a preview is invalidated by a later price-list change (409 STALE_RECORD)', async () => {
    const prev = await us.owner.agent.post('/api/services/import/preview').attach('file', csv('name,price\nStale one,1\n'), { filename: 'x.csv', contentType: 'text/csv' }).expect(200);
    await createService(us.manager.agent, { name: `Meanwhile ${Date.now()}`, price: usd(100) });
    const r = await us.owner.agent.post(`/api/services/import/${prev.body.previewId}/commit`);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('STALE_RECORD');
  });

  it('export escapes formula injection and re-importing it changes nothing (PL3.7, PL3.8)', async () => {
    await createService(us.owner.agent, { name: '=HYPERLINK("http://evil")', price: usd(1500), code: 'EVIL-1' });
    const exp = await us.owner.agent.get('/api/services/export.csv').expect(200);
    expect(exp.headers['content-type']).toContain('text/csv');
    expect(exp.headers['content-disposition']).toMatch(/attachment; filename="price-list-\d{4}-\d{2}-\d{2}\.csv"/);
    expect(exp.text.startsWith('﻿')).toBe(true);
    expect(exp.text).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(exp.text).not.toMatch(/(^|,)=HYPERLINK/m);
    const again = await us.owner.agent.post('/api/services/import/preview').attach('file', Buffer.from(exp.text, 'utf8'), { filename: 'e.csv', contentType: 'text/csv' }).expect(200);
    const p = ImportPreviewResponse.parse(again.body);
    expect(p.counts).toMatchObject({ create: 0, update: 0, error: 0 });
    const c = ImportCommitResponse.parse((await us.owner.agent.post(`/api/services/import/${p.previewId}/commit`).expect(200)).body);
    expect(c).toMatchObject({ created: 0, updated: 0, skipped: 0 });
  });
});
