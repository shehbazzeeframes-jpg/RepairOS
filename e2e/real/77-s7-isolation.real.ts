import { expect, test } from '@playwright/test';
import { ok } from './support/sprint2';
import { sql } from './support/stack';
import { commit, csvBuf, json, ownerShop, previewOk, waitBatch } from './support/sprint7qa';

/** Sprint 7 QA (real stack): tenant isolation on the new Sprint 7 endpoints (S2): shop A's owner with shop B's ids. */

test('ISO-01 imports: another shop\'s batch and preview ids are 404 / expired; lists and filters stay empty; B unchanged', async () => {
  const A = await ownerShop('US', 'isoA');
  const B = await ownerShop('GB', 'isoB');
  const t = Date.now().toString().slice(-4);
  const pB = await previewOk(B.ctx, 'customers', csvBuf([['first_name', 'phone'], ['Bea', `07911 1${t}1`], ['Ben', `07911 1${t}2`]]));
  const bB = await waitBatch(B.ctx, (await (await commit(B.ctx, pB.previewId)).json()).batchId);
  const pB2 = await previewOk(B.ctx, 'customers', csvBuf([['first_name', 'phone'], ['Bo', `07911 1${t}3`]]));
  const tB = await previewOk(B.ctx, 'tickets', csvBuf([['external_ref', 'status', 'customer_name', 'customer_phone', 'problem'], [`B${t}`, 'In repair', 'Bea', `07911 1${t}4`, 'Screen']]));
  const before = sql(`select count(*) || '|' || max(version) from import_batches where "shopId"='${B.shop.id}'`);

  const results: string[] = [];
  const expectStatus = async (label: string, p: Promise<{ status(): number; text(): Promise<string> }>, allowed: number[]) => {
    const r = await p;
    results.push(`${r.status()} ${label}`);
    expect(allowed, `${label}: ${r.status()} ${(await r.text()).slice(0, 200)}`).toContain(r.status());
  };
  await expectStatus('GET batch', A.ctx.get(`/api/imports/${bB.id}`), [404]);
  await expectStatus('GET errors.csv', A.ctx.get(`/api/imports/${bB.id}/errors.csv`), [404]);
  for (const action of ['undo', 'resume', 'retry', 'cancel']) {
    await expectStatus(`POST ${action}`, A.ctx.post(`/api/imports/${bB.id}/${action}`, { headers: json, data: {} }), [404]);
  }
  // Previews: the notes document 410 IMPORT_PREVIEW_EXPIRED for another shop's preview id (never its rows).
  await expectStatus('GET preview rows', A.ctx.get(`/api/imports/previews/${pB2.previewId}/rows`), [404, 410]);
  await expectStatus('GET result.csv', A.ctx.get(`/api/imports/previews/${pB2.previewId}/result.csv`), [404, 410]);
  await expectStatus('POST check', A.ctx.post(`/api/imports/previews/${pB2.previewId}/check`, { headers: json, data: {} }), [404, 410]);
  await expectStatus('POST commit', A.ctx.post(`/api/imports/previews/${pB2.previewId}/commit`, { headers: { ...json, 'Idempotency-Key': crypto.randomUUID() }, data: {} }), [404, 410]);
  await expectStatus('POST commit ticket preview', A.ctx.post(`/api/imports/previews/${tB.previewId}/commit`, { headers: { ...json, 'Idempotency-Key': crypto.randomUUID() }, data: {} }), [404, 410]);
  test.info().annotations.push({ type: 'results', description: results.join(' | ') });

  const listA = await ok(A.ctx, 'GET', '/api/imports');
  expect(listA.items.map((i: { id: string }) => i.id)).not.toContain(bB.id);
  const custA = await ok(A.ctx, 'GET', `/api/customers?importBatchId=${bB.id}`);
  expect(custA.items).toHaveLength(0);
  const tkA = await ok(A.ctx, 'GET', `/api/tickets?importBatchId=${bB.id}&view=all`);
  expect(tkA.items).toHaveLength(0);
  // B's own preview still commits (A's attempts didn't consume it), and nothing of B changed.
  expect(sql(`select count(*) || '|' || max(version) from import_batches where "shopId"='${B.shop.id}'`)).toBe(before);
  expect(sql(`select count(*) from import_batches where "shopId"='${A.shop.id}'`)).toBe('0');
  const own = await commit(B.ctx, pB2.previewId);
  expect(own.status()).toBe(202);
});

test('ISO-02 X-Shop-Id of another shop → 409; foreign shop id on active-shop → 403/404', async () => {
  const A = await ownerShop('US', 'isoC');
  const B = await ownerShop('US', 'isoD');
  const r = await A.ctx.get('/api/imports', { headers: { 'x-shop-id': B.shop.id } });
  expect(r.status()).toBe(409);
  const s = await A.ctx.post('/api/me/active-shop', { headers: json, data: { shopId: B.shop.id } });
  expect([403, 404]).toContain(s.status());
  const sup = await A.ctx.post('/api/support/requests', {
    headers: { ...json, 'x-shop-id': B.shop.id },
    data: { topic: 'QUESTION', message: 'Cross shop support attempt', context: { path: '/', appVersion: 'qa', browser: 'x' } },
  });
  expect(sup.status()).toBe(409);
  expect(sql(`select count(*) from support_requests where "shopId"='${B.shop.id}'`)).toBe('0');
});

test('ISO-03 the app role sees no Sprint 7 tenant rows without a shop context (RLS + FORCE)', async () => {
  const appUrl = /^APP_DATABASE_URL=(.*)$/m.exec((await import('node:fs')).readFileSync(new URL('../../.env', import.meta.url), 'utf8'))![1]!.trim();
  const { execFileSync } = await import('node:child_process');
  for (const table of ['import_batches', 'import_batch_rows', 'support_requests', 'shop_onboarding_skips', 'shop_feature_flags']) {
    const n = execFileSync('psql', [appUrl, '-qtAc', `select count(*) from ${table}`], { encoding: 'utf8' }).trim();
    expect(n, table).toBe('0');
  }
  // And the owner role sees there are rows (the test isn't vacuous).
  expect(Number(sql('select count(*) from import_batches'))).toBeGreaterThan(0);
});
