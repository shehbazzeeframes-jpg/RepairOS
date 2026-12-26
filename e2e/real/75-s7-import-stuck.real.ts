import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { ok } from './support/sprint2';
import { sql } from './support/stack';
import { commit, csvBuf, json, newCtx, ownerShop, previewOk, signIn, STRONG, waitBatch } from './support/sprint7qa';

/**
 * Sprint 7 QA (real stack): stuck import batches (review S5). Two phases, because a stuck batch needs a lost job:
 *   1. start the API with IMPORT_WORKER=0 and run with REAL_IMPORT_WORKER_OFF=1 → the batch stays QUEUED; we age it
 *      in the DB, then check retry / cancel / resume and IMPORT_IN_PROGRESS;
 *   2. restart the API with the import worker on and run with REAL_IMPORT_PHASE2=1 → the re-sent jobs finish the batch
 *      exactly once (no duplicate customers although the job was sent three times).
 */

const STATE = new URL('../test-results/s7-stuck-state.json', import.meta.url).pathname;
const age = (id: string, minutes: number) => sql(`update import_batches set "updatedAt" = now() - interval '${minutes} minutes' where id='${id}'`);

test('IMS-01 phase 1 (worker off): stuck → retry / cancel / resume; one import per shop', async () => {
  test.skip(process.env.REAL_IMPORT_WORKER_OFF !== '1', 'needs the API started with IMPORT_WORKER=0');
  const { ctx, email, shop } = await ownerShop('US', 'ims01');
  const rows = [['first_name', 'phone']];
  for (let i = 0; i < 1200; i++) rows.push([`S${i}`, `+1 347 55${String(i).padStart(5, '0')}`]);
  const p = await previewOk(ctx, 'customers', csvBuf(rows));
  const c = await commit(ctx, p.previewId);
  expect(c.status()).toBe(202);
  const { batchId } = await c.json();
  let d = await ok(ctx, 'GET', `/api/imports/${batchId}`);
  expect(d).toMatchObject({ status: 'QUEUED', stuck: false, canRetry: false, canCancel: false });
  // Not stuck yet → 409 IMPORT_NOT_STUCK.
  const early = await ctx.post(`/api/imports/${batchId}/retry`, { headers: json, data: {} });
  expect(early.status()).toBe(409);
  expect((await early.json()).code).toBe('IMPORT_NOT_STUCK');
  // A second import while this one is queued → 409 IMPORT_IN_PROGRESS.
  const p2 = await previewOk(ctx, 'customers', csvBuf([['first_name', 'phone'], ['Other', '(347) 560-0001']]));
  const busy = await commit(ctx, p2.previewId);
  expect(busy.status()).toBe(409);
  expect((await busy.json())).toMatchObject({ code: 'IMPORT_IN_PROGRESS', details: { batchId } });
  // me.runningImport tells a second tab where to go.
  const me1 = await ok(ctx, 'GET', '/api/me');
  expect(me1.runningImport).toMatchObject({ batchId, status: 'QUEUED', startedByMe: true });

  age(batchId, 11);
  d = await ok(ctx, 'GET', `/api/imports/${batchId}`);
  expect(d).toMatchObject({ stuck: true, canRetry: true, canCancel: true });
  const retry = await ctx.post(`/api/imports/${batchId}/retry`, { headers: json, data: {} });
  expect(retry.status(), await retry.text()).toBe(202);
  // Retrying touches the batch, so it is not stuck right after.
  d = await ok(ctx, 'GET', `/api/imports/${batchId}`);
  expect(d.stuck).toBe(false);

  age(batchId, 11);
  const cancel = await ctx.post(`/api/imports/${batchId}/cancel`, { headers: json, data: {} });
  expect(cancel.status(), await cancel.text()).toBe(202);
  d = await ok(ctx, 'GET', `/api/imports/${batchId}`);
  expect(d).toMatchObject({ status: 'FAILED', canResume: true });
  expect(d.lastError).toMatch(/stuck/i);
  // Cancel freed the shop: me.runningImport is gone.
  expect((await ok(ctx, 'GET', '/api/me')).runningImport ?? null).toBeNull();
  const resume = await ctx.post(`/api/imports/${batchId}/resume`, { headers: json, data: {} });
  expect(resume.status(), await resume.text()).toBe(202);
  expect((await resume.json()).status).toBe('QUEUED');
  // Resume of a non-FAILED batch → 409.
  const resume2 = await ctx.post(`/api/imports/${batchId}/resume`, { headers: json, data: {} });
  expect(resume2.status()).toBe(409);
  const audits = sql(`select string_agg(action, ',' order by "createdAt") from audit_logs where "shopId"='${shop.id}' and action like 'import.%'`);
  expect(audits).toContain('import.retried');
  expect(audits).toContain('import.cancelled');
  mkdirSync(new URL('../test-results/', import.meta.url).pathname, { recursive: true });
  writeFileSync(STATE, JSON.stringify({ email, batchId, shopId: shop.id }));
});

test('IMS-02 phase 2 (worker back on): the re-sent jobs finish the batch exactly once', async () => {
  test.skip(process.env.REAL_IMPORT_PHASE2 !== '1' || !existsSync(STATE), 'run after IMS-01 with the import worker on');
  const { email, batchId, shopId } = JSON.parse(readFileSync(STATE, 'utf8'));
  const ctx = await newCtx();
  expect((await signIn(ctx, email, STRONG)).status()).toBe(200);
  const d = await waitBatch(ctx, batchId, ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'], 90_000);
  expect(d.status).toBe('COMPLETED');
  expect(d.createdCount).toBe(1200);
  expect(sql(`select count(*) from customers where "shopId"='${shopId}' and "importBatchId"='${batchId}'`)).toBe('1200');
  expect(sql(`select count(*) from customer_phones where "shopId"='${shopId}'`)).toBe('1200');
});
