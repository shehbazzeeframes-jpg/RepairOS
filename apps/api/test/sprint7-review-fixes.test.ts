/**
 * Sprint 7 code review fixes (docs/reviews/sprint7-code-review.md), real Postgres + RLS, inline job transport:
 *  - S3: a ticket file naming the same new customer twice (phone / email, transitively, across chunks) creates ONE
 *    customer; the dry run shows it;
 *  - S4: one pilot code, parallel POST /api/shops → exactly one complimentary shop;
 *  - S5: lost import jobs (commit re-sends; stuck → retry / cancel with audit; the sweeper re-enqueues, puts back or
 *    resumes), undo in chunks (records used mid-way are kept);
 *  - N6: "Paid before RepairOS" only against an imported deposit and never above it (deposit + checkout);
 *  - N7: errors.csv after the 7-day purge is 410 IMPORT_ERRORS_PURGED, the detail says so, resume is refused;
 *  - early access: a failed send leaves `emailedAt` null with 1 attempt; the daily retry sends it once;
 *  - tenant isolation of the new routes and of the sweeper's cross-shop function.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  type DataImportPreviewResponse,
  type DataImportPreviewRowsResponse,
  type ImportBatchDetail,
  ImportBatchDetail as ImportBatchDetailSchema,
  type ImportBatchListResponse,
  type SalesSettings,
} from '@repairos/contracts';
import { IMPORT_UNDO_RESTORED_MESSAGE, PrismaClient, tenantDb } from '@repairos/db';
import type { EmailProvider } from '@repairos/email';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPilotCode } from '../src/beta/pilot-codes';
import { EMAIL_PROVIDER } from '../src/email/email.service';
import { ImportRunner } from '../src/imports/import-runner';
import { JobsService } from '../src/jobs/jobs.service';
import type { ImportJob, InlineTransport } from '../src/jobs/transport';
import { JOB_TRANSPORT } from '../src/jobs/transport.provider';
import { addMember, auditOf, emailsTo, ownerWithShop, type OwnerWithShop } from './fixtures';
import { agentFor, APP_URL, createTestApp, signUp, testConfig, uniqueEmail } from './helpers';
import { openSession, sell, setStatus, key } from './s5';

const SUPPORT = 'support-review@repairos.test';
let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let transport: InlineTransport;
let runner: ImportRunner;
let jobs: JobsService;

const csv = (rows: readonly (readonly string[])[]) => rows.map((r) => r.map((c) => (/[",\n\r]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\r\n') + '\r\n';

async function preview(agent: OwnerWithShop['agent'], kind: string, body: string, fields: Record<string, string> = {}): Promise<DataImportPreviewResponse> {
  const req = agent.post(`/api/imports/${kind}/preview`);
  for (const [k, v] of Object.entries(fields)) req.field(k, v);
  const res = await req.attach('file', Buffer.from(body, 'utf8'), { filename: `${kind}.csv`, contentType: 'text/csv' });
  if (res.status !== 200) throw new Error(`preview failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as DataImportPreviewResponse;
}

/** Import jobs recorded so far for these batches (others' jobs, e.g. the sweeper's for other test files, are dropped). */
function importJobs(batchIds: readonly string[]): ImportJob[] {
  return transport
    .take()
    .filter((j) => j.topic === 'repairos-import')
    .map((j) => j.payload as ImportJob)
    .filter((j) => batchIds.includes(j.batchId));
}

async function drain(batchIds: readonly string[], opts: { budgetMs?: number } = {}): Promise<string[]> {
  const results: string[] = [];
  for (let i = 0; i < 200; i++) {
    const js = importJobs(batchIds);
    if (!js.length) break;
    for (const j of js) results.push(await runner.run(j, opts.budgetMs === undefined ? {} : { budgetMs: opts.budgetMs }));
  }
  return results;
}

async function commit(agent: OwnerWithShop['agent'], previewId: string): Promise<string> {
  return (await agent.post(`/api/imports/previews/${previewId}/commit`).expect(202)).body.batchId as string;
}

async function commitAndRun(agent: OwnerWithShop['agent'], previewId: string): Promise<ImportBatchDetail> {
  const id = await commit(agent, previewId);
  await drain([id]);
  return (await agent.get(`/api/imports/${id}`).expect(200)).body as ImportBatchDetail;
}

const detail = async (agent: OwnerWithShop['agent'], id: string) => (await agent.get(`/api/imports/${id}`).expect(200)).body as ImportBatchDetail;
/** Moves the batch's `updatedAt` back (as if nothing had happened to it for `minutes`). */
const age = (id: string, minutes: number) => adminDb.$executeRaw`UPDATE "import_batches" SET "updatedAt" = "updatedAt" - make_interval(mins => ${minutes}::int) WHERE "id" = ${id}`;

let seq = 0;
/** Unique valid US numbers in national format (another exchange than imports.test.ts). */
const phone = () => `(646) 3${String(10 + (++seq % 90)).padStart(2, '0')}-${String(1000 + seq).slice(-4)}`;
const e164 = (national: string) => `+1${national.replace(/\D/g, '')}`;

beforeAll(async () => {
  app = await createTestApp({ queueTransport: 'inline', supportEmail: SUPPORT });
  transport = app.get(JOB_TRANSPORT) as InlineTransport;
  runner = app.get(ImportRunner);
  jobs = app.get(JobsService);
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

// ------------------------------------------------------------------------------------------------ S3

describe('S3: rows naming the same new customer share one customer', () => {
  const header = ['external_ref', 'customer_name', 'customer_phone', 'customer_email', 'device_brand', 'device_model', 'problem'];

  it('same phone (and, through it, the same email): the dry run counts one new customer; the commit makes 1 customer, 3 tickets, 3 devices', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S3 dedupe' });
    const ph = phone();
    const p = await preview(
      shop.agent,
      'tickets',
      csv([
        header,
        ['D-1', 'Jo Dup', ph, '', 'Apple', 'iPhone 12', 'Screen'],
        ['D-2', 'Jo Dup', ph, 'jo.dup@example.com', 'Samsung', 'Galaxy S21', 'Battery'],
        ['D-3', 'Joanna Dup', '', 'JO.DUP@example.com', 'Google', 'Pixel 7', 'Charging port'],
        ['D-4', 'Someone Else', phone(), '', 'Apple', 'iPad Air', 'Glass'],
      ]),
    );
    expect(p.counts).toMatchObject({ createWithCustomer: 2, create: 2, error: 0, importable: 4 });
    const rows = (await shop.agent.get(`/api/imports/previews/${p.previewId}/rows?show=all`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(rows.rows.map((r) => [r.outcome, r.mergeWithRow])).toEqual([
      ['CREATE_WITH_CUSTOMER', null],
      ['CREATE', 2],
      ['CREATE', 2],
      ['CREATE_WITH_CUSTOMER', null],
    ]);
    expect(rows.rows[2]!.messages.map((m) => m.code)).toContain('NAME_CONFLICT');
    expect(rows.rows[1]!.messages.map((m) => m.code)).not.toContain('NAME_CONFLICT');

    const b = await commitAndRun(shop.agent, p.previewId);
    expect(b).toMatchObject({ status: 'COMPLETED', createdCount: 4, customersCreatedCount: 2 });
    const tickets = await adminDb.ticket.findMany({ where: { importBatchId: b.id }, orderBy: { externalRef: 'asc' }, select: { externalRef: true, customerId: true, deviceId: true } });
    const jo = tickets[0]!.customerId;
    expect(tickets.slice(0, 3).every((t) => t.customerId === jo)).toBe(true);
    expect(tickets[3]!.customerId).not.toBe(jo);
    expect(new Set(tickets.map((t) => t.deviceId)).size).toBe(4);
    expect(await adminDb.customerPhone.count({ where: { shopId: shop.shopId, e164: e164(ph) } })).toBe(1);
    expect(await adminDb.customer.count({ where: { importBatchId: b.id } })).toBe(2);
    expect(await adminDb.device.count({ where: { customerId: jo } })).toBe(3);
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: jo } })).openTicketCount).toBe(3);
  });

  it('across chunks: row 2 and row 502 (another 500-row chunk) share the customer', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S3 chunks' });
    const ph = phone();
    const rows = [
      header,
      ['C-0', 'Chunk Head', ph, '', 'Apple', 'iPhone 13', 'Screen'],
      ...Array.from({ length: 499 }, (_, i) => [`C-${i + 1}`, `Filler ${i}`, '', `filler${i}.${seq}@example.com`, 'Apple', 'iPhone 11', 'Screen']),
      ['C-500', 'Chunk Head', ph, '', 'Samsung', 'Galaxy A52', 'Battery'],
    ];
    const p = await preview(shop.agent, 'tickets', csv(rows));
    expect(p.counts).toMatchObject({ createWithCustomer: 500, create: 1 });
    const id = await commit(shop.agent, p.previewId);
    // One chunk per delivery: the second row of the customer is applied in a later transaction.
    const results = await drain([id], { budgetMs: 0 });
    expect(results.filter((r) => r === 'requeued').length).toBeGreaterThanOrEqual(1);
    const [head, tail] = await Promise.all(['C-0', 'C-500'].map((ref) => adminDb.ticket.findFirstOrThrow({ where: { importBatchId: id, externalRef: ref } })));
    expect(tail!.customerId).toBe(head!.customerId);
    expect(await adminDb.customerPhone.count({ where: { shopId: shop.shopId, e164: e164(ph) } })).toBe(1);
    expect((await detail(shop.agent, id)).customersCreatedCount).toBe(500);
  });

  it('the runner dedupes on its own too (a batch committed before the fix has no customerHeadRow)', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S3 runner' });
    const ph = phone();
    const p = await preview(shop.agent, 'tickets', csv([header, ['R-1', 'Old Batch', ph, '', 'Apple', 'iPhone X', 'Screen'], ['R-2', 'Old Batch', ph, '', 'Apple', 'iPhone XR', 'Screen']]));
    const id = await commit(shop.agent, p.previewId);
    await adminDb.$executeRaw`UPDATE "import_batch_rows" SET "payload" = "payload" - 'customerHeadRow' WHERE "batchId" = ${id} AND "payload" IS NOT NULL`;
    await drain([id]);
    expect(await adminDb.customer.count({ where: { importBatchId: id } })).toBe(1);
    expect(await adminDb.customerPhone.count({ where: { shopId: shop.shopId, e164: e164(ph) } })).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------ S4

describe('S4: a pilot code makes one complimentary shop, even with parallel creates', () => {
  it('3 parallel POST /api/shops with one pending code: exactly one shop is COMPLIMENTARY with the code', async () => {
    const coded = await createTestApp({ signupMode: 'code', shopCreatePerHour: 10, billing: { ...testConfig().billing, provider: 'none' } });
    try {
      const future = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
      const { code, id: codeId } = await createPilotCode(appDb, { uses: '1', expires: future, complimentaryDays: '366', note: 'S4 race' });
      const agent = agentFor(coded);
      const { userId } = await signUp(agent, 'Race Owner', uniqueEmail('race'), { pilotCode: code });
      const res = await Promise.all([1, 2, 3].map((i) => agent.post('/api/shops').send({ name: `Race ${i}`, country: 'US' })));
      expect(res.map((r) => r.status)).toEqual([201, 201, 201]);
      const ids = res.map((r) => r.body.id as string);
      const billing = await adminDb.shopBilling.findMany({ where: { shopId: { in: ids } } });
      expect(billing.filter((b) => b.status === 'COMPLIMENTARY')).toHaveLength(1);
      expect(billing.filter((b) => b.status === 'TRIALING')).toHaveLength(2);
      const shops = await adminDb.shop.findMany({ where: { id: { in: ids } }, select: { id: true, pilotCodeId: true } });
      const withCode = shops.filter((s) => s.pilotCodeId === codeId);
      expect(withCode).toHaveLength(1);
      expect(billing.find((b) => b.status === 'COMPLIMENTARY')!.shopId).toBe(withCode[0]!.id);
      expect((await adminDb.user.findUniqueOrThrow({ where: { id: userId } })).pendingPilotCodeId).toBeNull();
      expect(await adminDb.platformAuditLog.count({ where: { userId, action: 'pilot_code.redeemed' } })).toBe(1);
      expect(await adminDb.auditLog.count({ where: { shopId: { in: ids }, action: 'billing.complimentary_set' } })).toBe(1);
    } finally {
      await coded.close();
    }
  });
});

// ------------------------------------------------------------------------------------------------ S5

describe('S5: stuck imports have a way out', () => {
  const people = (n: number) => csv([['first_name', 'last_name', 'phone'], ...Array.from({ length: n }, (_, i) => [`Stuck${i}`, 'Person', phone()])]);

  it('a failed enqueue after the commit still answers 202; committing again re-sends the job', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S5 enqueue' });
    const p = await preview(shop.agent, 'customers', people(2));
    const spy = vi.spyOn(transport, 'sendImport').mockRejectedValueOnce(new Error('queue down'));
    let id: string;
    try {
      id = await commit(shop.agent, p.previewId);
    } finally {
      spy.mockRestore();
    }
    expect(importJobs([id])).toHaveLength(0);
    expect((await detail(shop.agent, id)).status).toBe('QUEUED');
    const again = await shop.agent.post(`/api/imports/previews/${p.previewId}/commit`).expect(202);
    expect(again.body).toEqual({ batchId: id, status: 'QUEUED' });
    expect(importJobs([id])).toEqual([{ shopId: shop.shopId, batchId: id, op: 'run' }]);
    await runner.run({ shopId: shop.shopId, batchId: id, op: 'run' });
    expect((await detail(shop.agent, id)).status).toBe('COMPLETED');
  });

  it('retry: only once stuck (10 minutes); sends the job again; audited', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S5 retry' });
    const id = await commit(shop.agent, (await preview(shop.agent, 'customers', people(2))).previewId);
    importJobs([id]); // the job is lost
    let d = await detail(shop.agent, id);
    expect(d).toMatchObject({ status: 'QUEUED', stuck: false, canRetry: false, canCancel: false });
    const early = await shop.agent.post(`/api/imports/${id}/retry`).expect(409);
    expect(early.body).toMatchObject({ code: 'IMPORT_NOT_STUCK', details: { batchId: id, stuckAfterMinutes: 10 } });
    await age(id, 11);
    d = await detail(shop.agent, id);
    expect(d).toMatchObject({ stuck: true, canRetry: true, canCancel: true });
    expect(ImportBatchDetailSchema.parse(d).stuck).toBe(true);
    d = (await shop.agent.post(`/api/imports/${id}/retry`).expect(202)).body as ImportBatchDetail;
    expect(d).toMatchObject({ status: 'QUEUED', stuck: false });
    const [audit] = await auditOf(adminDb, shop.shopId, 'import.retried');
    expect(audit).toMatchObject({ actorUserId: shop.userId, entityType: 'Shop', after: { batchId: id, kind: 'customers', status: 'QUEUED', op: 'run' } });
    await drain([id]);
    expect((await detail(shop.agent, id)).status).toBe('COMPLETED');
    // Nothing to retry or cancel once it finished.
    expect((await shop.agent.post(`/api/imports/${id}/retry`).expect(409)).body.code).toBe('IMPORT_NOT_STUCK');
    expect((await shop.agent.post(`/api/imports/${id}/cancel`).expect(409)).body.code).toBe('IMPORT_NOT_STUCK');
  });

  it('cancel a stuck QUEUED batch: FAILED (frees the shop), resumable, audited; front desk cannot', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S5 cancel' });
    const desk = await addMember(app, adminDb, shop.shopId, 'FRONT_DESK', 'Fran Desk');
    const id = await commit(shop.agent, (await preview(shop.agent, 'customers', people(3))).previewId);
    importJobs([id]);
    await age(id, 11);
    await desk.agent.post(`/api/imports/${id}/cancel`).expect(403);
    await desk.agent.post(`/api/imports/${id}/retry`).expect(403);
    const d = (await shop.agent.post(`/api/imports/${id}/cancel`).expect(202)).body as ImportBatchDetail;
    expect(d).toMatchObject({ status: 'FAILED', canResume: true, stuck: false, lastError: expect.stringContaining('stuck') });
    const [audit] = await auditOf(adminDb, shop.shopId, 'import.cancelled');
    expect(audit).toMatchObject({ before: { status: 'QUEUED' }, after: { batchId: id, outcome: 'FAILED' } });
    expect((await shop.agent.post(`/api/imports/${id}/resume`).expect(202)).body.status).toBe('QUEUED');
    await drain([id]);
    expect(await detail(shop.agent, id)).toMatchObject({ status: 'COMPLETED', createdCount: 3 });
  });

  it('undo runs in chunks; a customer used while it runs is kept (audit and lastError say so)', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S5 undo chunks' });
    const rows = [['first_name', 'last_name', 'external_id'], ...Array.from({ length: 1100 }, (_, i) => [`Undo${i}`, 'Chunk', `UC-${i}`])];
    const b = await commitAndRun(shop.agent, (await preview(shop.agent, 'customers', csv(rows))).previewId);
    expect(b).toMatchObject({ status: 'COMPLETED', customersCreatedCount: 1100 });
    await shop.agent.post(`/api/imports/${b.id}/undo`).send({ version: b.version }).expect(202);
    const [job] = importJobs([b.id]);
    // Step 1 (budget 0: one step per delivery): blockers checked, deletes may start; nothing deleted yet.
    expect(await runner.run(job!, { budgetMs: 0 })).toBe('requeued');
    expect((await adminDb.importBatch.findUniqueOrThrow({ where: { id: b.id } })).undoStartedAt).not.toBeNull();
    expect(await adminDb.customer.count({ where: { importBatchId: b.id } })).toBe(1100);
    // Step 2: the first 1,000.
    importJobs([b.id]);
    expect(await runner.run(job!, { budgetMs: 0 })).toBe('requeued');
    const left = await adminDb.customer.findMany({ where: { importBatchId: b.id }, select: { id: true } });
    expect(left).toHaveLength(100);
    expect((await detail(shop.agent, b.id)).status).toBe('UNDOING');
    // Someone edits one of the remaining customers mid-undo.
    await adminDb.customer.update({ where: { id: left[0]!.id }, data: { version: { increment: 1 }, notes: 'Called today' } });
    await drain([b.id]);
    const done = await detail(shop.agent, b.id);
    expect(done).toMatchObject({ status: 'UNDONE', lastError: expect.stringContaining('1 customer used while the undo ran') });
    expect(await adminDb.customer.findMany({ where: { importBatchId: b.id }, select: { id: true } })).toEqual([{ id: left[0]!.id }]);
    const [audit] = await auditOf(adminDb, shop.shopId, 'import.undone');
    expect(audit!.after).toMatchObject({ batchId: b.id, kind: 'customers', customers: 1099, keptCustomers: 1, keptDevices: 0 });
  });

  it('cancel a stuck undo: before deleting → back to COMPLETED; after deleting started → UNDONE, keeping the rest', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S5 cancel undo' });
    const a = await commitAndRun(shop.agent, (await preview(shop.agent, 'customers', people(2))).previewId);
    await shop.agent.post(`/api/imports/${a.id}/undo`).send({ version: a.version }).expect(202);
    importJobs([a.id]);
    expect((await shop.agent.post(`/api/imports/${a.id}/cancel`).expect(409)).body.details.stuckAfterMinutes).toBe(15);
    await age(a.id, 16);
    expect((await shop.agent.post(`/api/imports/${a.id}/cancel`).expect(202)).body).toMatchObject({ status: 'COMPLETED', undo: { allowed: true } });
    expect((await auditOf(adminDb, shop.shopId, 'import.cancelled'))[0]!.after).toMatchObject({ outcome: 'RESTORED' });
    expect(await adminDb.customer.count({ where: { importBatchId: a.id } })).toBe(2);

    const b = await commitAndRun(shop.agent, (await preview(shop.agent, 'customers', people(3))).previewId);
    await shop.agent.post(`/api/imports/${b.id}/undo`).send({ version: b.version }).expect(202);
    const [job] = importJobs([b.id]);
    expect(await runner.run(job!, { budgetMs: 0 })).toBe('requeued'); // started, nothing deleted yet
    importJobs([b.id]);
    await age(b.id, 16);
    const d = (await shop.agent.post(`/api/imports/${b.id}/cancel`).expect(202)).body as ImportBatchDetail;
    expect(d).toMatchObject({ status: 'UNDONE', lastError: expect.stringContaining('3 customers and 0 devices were kept') });
    expect((await auditOf(adminDb, shop.shopId, 'import.cancelled')).at(-1)!.after).toMatchObject({ batchId: b.id, outcome: 'UNDONE_PARTLY', keptCustomers: 3 });
    // The job that was still queued finds nothing to do.
    expect(await runner.run(job!)).toBe('stopped');
  });

  it('the sweeper (daily / hourly cron): re-enqueues stale QUEUED, puts back an undo that never started, resumes a started one', async () => {
    const shop = await ownerWithShop(app, { shopName: 'S5 sweeper' });
    const other = await ownerWithShop(app, { shopName: 'S5 sweeper 2' });
    const third = await ownerWithShop(app, { shopName: 'S5 sweeper 3' });
    const fresh = await ownerWithShop(app, { shopName: 'S5 sweeper fresh' });
    // 1. A QUEUED batch whose job was lost.
    const queued = await commit(shop.agent, (await preview(shop.agent, 'customers', people(2))).previewId);
    // 2. An undo whose job was lost before it started.
    const u = await commitAndRun(other.agent, (await preview(other.agent, 'customers', people(2))).previewId);
    await other.agent.post(`/api/imports/${u.id}/undo`).send({ version: u.version }).expect(202);
    // 3. An undo killed after it started.
    const s = await commitAndRun(third.agent, (await preview(third.agent, 'customers', people(2))).previewId);
    await third.agent.post(`/api/imports/${s.id}/undo`).send({ version: s.version }).expect(202);
    const [sJob] = importJobs([s.id]);
    expect(await runner.run(sJob!, { budgetMs: 0 })).toBe('requeued');
    // 4. A batch that is merely recent.
    const recent = await commit(fresh.agent, (await preview(fresh.agent, 'customers', people(1))).previewId);
    const all = [queued, u.id, s.id, recent];
    importJobs(all);
    await age(queued, 11);
    await age(u.id, 16);
    await age(s.id, 16);

    const r = await jobs.runImportSweep();
    expect(r.requeued + r.resumed + r.restored).toBeGreaterThanOrEqual(3);
    const sent = importJobs(all);
    expect(sent).toEqual(
      expect.arrayContaining([
        { shopId: shop.shopId, batchId: queued, op: 'run' },
        { shopId: third.shopId, batchId: s.id, op: 'undo' },
      ]),
    );
    expect(sent.some((j) => j.batchId === recent || j.batchId === u.id)).toBe(false);
    expect(await detail(other.agent, u.id)).toMatchObject({ status: 'COMPLETED', lastError: IMPORT_UNDO_RESTORED_MESSAGE, undo: { allowed: true } });
    expect((await auditOf(adminDb, shop.shopId, 'import.recovered'))[0]).toMatchObject({ actorUserId: null, after: { batchId: queued, action: 'REQUEUED' } });
    expect((await auditOf(adminDb, other.shopId, 'import.recovered'))[0]!.after).toMatchObject({ batchId: u.id, action: 'UNDO_RESTORED' });
    expect((await auditOf(adminDb, third.shopId, 'import.recovered'))[0]!.after).toMatchObject({ batchId: s.id, action: 'UNDO_RESUMED' });
    for (const j of sent) await runner.run(j);
    expect((await detail(shop.agent, queued)).status).toBe('COMPLETED');
    expect((await detail(third.agent, s.id)).status).toBe('UNDONE');
    expect(await adminDb.customer.count({ where: { importBatchId: s.id } })).toBe(0);
    // A second sweep finds nothing of these.
    await jobs.runImportSweep();
    expect(importJobs(all)).toHaveLength(0);
    // The daily cron runs it as a step.
    expect(await jobs.runDaily()).toMatchObject({ importSweep: expect.any(Number), earlyAccessEmailRetry: expect.any(Number) });
    importJobs(all);
  });

  it('isolation: another shop gets 404 on retry / cancel; the cross-shop list refuses a tenant transaction', async () => {
    const a = await ownerWithShop(app, { shopName: 'S5 iso A' });
    const z = await ownerWithShop(app, { shopName: 'S5 iso B' });
    const id = await commit(a.agent, (await preview(a.agent, 'customers', people(1))).previewId);
    importJobs([id]);
    await age(id, 11);
    await z.agent.post(`/api/imports/${id}/retry`).expect(404);
    await z.agent.post(`/api/imports/${id}/cancel`).expect(404);
    expect((await detail(a.agent, id)).status).toBe('QUEUED');
    const zDb = tenantDb(appDb, { shopId: z.shopId, userId: z.userId });
    await expect(zDb.tx((tx) => tx.$queryRaw`SELECT * FROM app_stale_import_batches(10, 15, 100)`)).rejects.toThrow(/not a tenant transaction/);
    // Without a context it lists ids only, from every shop.
    const listed = await appDb.$queryRaw<{ id: string; shopId: string; status: string; undoStarted: boolean }[]>`SELECT * FROM app_stale_import_batches(10, 15, 500)`;
    expect(listed.find((x) => x.id === id)).toEqual({ id, shopId: a.shopId, status: 'QUEUED', undoStarted: false });
    await a.agent.post(`/api/imports/${id}/cancel`).expect(202);
  });
});

// ------------------------------------------------------------------------------------------------ N6

describe('N6: "Paid before RepairOS" only against an imported deposit, never above it', () => {
  it('deposits and checkout: 409 PAID_BEFORE_NOT_ALLOWED { maxMinor } without a deposit or above what is left', async () => {
    const shop = await ownerWithShop(app, { shopName: 'N6 paid before' });
    const p = await preview(
      shop.agent,
      'tickets',
      csv([
        ['external_ref', 'customer_name', 'customer_phone', 'device_brand', 'device_model', 'problem', 'estimate', 'deposit_paid'],
        ['PB-1', 'Dee Posit', phone(), 'Apple', 'iPhone 12', 'Screen', '199.00', '20.00'],
        ['PB-2', 'No Deposit', phone(), 'Apple', 'iPhone 11', 'Battery', '80.00', ''],
      ]),
    );
    const b = await commitAndRun(shop.agent, p.previewId);
    expect(b.status).toBe('COMPLETED');
    const [withDeposit, without] = await Promise.all(['PB-1', 'PB-2'].map((ref) => adminDb.ticket.findFirstOrThrow({ where: { importBatchId: b.id, externalRef: ref } })));
    const ss = (await shop.agent.get('/api/shop/sales-settings').expect(200)).body as SalesSettings;
    const paidBefore = ss.otherPaymentMethods.find((m) => m.systemKey === 'PAID_BEFORE_REPAIROS')!;
    const sessionId = await openSession(adminDb, shop.agent, shop.shopId);
    const deposit = (ticketId: string, amountMinor: number) =>
      shop.agent.post(`/api/tickets/${ticketId}/deposits`).set('Idempotency-Key', key()).send({ sessionId, tender: { method: 'OTHER', otherMethodId: paidBefore.id, amountMinor } });

    const none = await deposit(without!.id, 500).expect(409);
    expect(none.body).toMatchObject({ code: 'PAID_BEFORE_NOT_ALLOWED', details: { maxMinor: 0 } });
    const over = await deposit(withDeposit!.id, 2500).expect(409);
    expect(over.body).toMatchObject({ code: 'PAID_BEFORE_NOT_ALLOWED', details: { maxMinor: 2000 } });
    expect(over.body.message).toContain('$20.00');
    await deposit(withDeposit!.id, 1500).expect(201);
    expect((await deposit(withDeposit!.id, 600).expect(409)).body.details).toEqual({ maxMinor: 500 });
    // Other methods are not limited.
    await shop.agent.post(`/api/tickets/${without!.id}/deposits`).set('Idempotency-Key', key()).send({ sessionId, tender: { method: 'CASH', amountMinor: 500, tenderedMinor: 500 } }).expect(201);

    // Checkout of the imported ticket: the remaining $5.00 at most.
    expect((await setStatus(shop.agent, withDeposit!.id, 'Ready for pickup')).status).toBe(200);
    const cart = { ticketIds: [withDeposit!.id] };
    const tenders = (pb: number) => (toPay: number) => [
      { method: 'OTHER', otherMethodId: paidBefore.id, amountMinor: pb },
      { method: 'CASH', amountMinor: toPay - pb, tenderedMinor: toPay - pb },
    ];
    const tooMuch = await sell(shop.agent, sessionId, cart, { pay: tenders(600) });
    expect(tooMuch.res.status).toBe(409);
    expect(tooMuch.res.body).toMatchObject({ code: 'PAID_BEFORE_NOT_ALLOWED', details: { maxMinor: 500 } });
    const ok = await sell(shop.agent, sessionId, cart, { pay: tenders(500) });
    expect(ok.res.status).toBe(201);
    const used = await adminDb.payment.aggregate({ _sum: { amountMinor: true }, where: { shopId: shop.shopId, otherMethodId: paidBefore.id } });
    expect(used._sum.amountMinor).toBe(2000);
  });
});

// ------------------------------------------------------------------------------------------------ N7

describe('N7: error details after the 7-day purge', () => {
  it('errors.csv is 410 IMPORT_ERRORS_PURGED, the detail and list say so, a purged FAILED batch cannot resume', async () => {
    const shop = await ownerWithShop(app, { shopName: 'N7 purge' });
    const p = await preview(shop.agent, 'customers', csv([['first_name', 'phone', 'email'], ['Good', phone(), ''], ['', 'not a phone', '']]));
    const errorRows = (await shop.agent.get(`/api/imports/previews/${p.previewId}/rows?show=errors`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(errorRows.total).toBeGreaterThanOrEqual(1);
    const b = await commitAndRun(shop.agent, p.previewId);
    expect(b).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', errorsPurged: false, errorsNote: null, errorCsvUrl: `/api/imports/${b.id}/errors.csv` });
    expect((await shop.agent.get(`/api/imports/${b.id}/errors.csv`).expect(200)).text).toContain('Error');

    await adminDb.importBatch.update({ where: { id: b.id }, data: { completedAt: new Date(Date.now() - 8 * 86_400_000) } });
    await appDb.$queryRaw`SELECT app_purge_import_batch_rows(7) AS "n"`;
    const gone = await shop.agent.get(`/api/imports/${b.id}/errors.csv`).expect(410);
    expect(gone.body).toMatchObject({ code: 'IMPORT_ERRORS_PURGED', details: { purgedAt: expect.any(String) } });
    expect(gone.body.message).toContain('no longer available');
    const d = await detail(shop.agent, b.id);
    expect(d).toMatchObject({ errorsPurged: true, errorCsvUrl: null, errorCount: 1, errorsNote: expect.stringContaining('no longer available') });
    const list = (await shop.agent.get('/api/imports').expect(200)).body as ImportBatchListResponse;
    expect(list.items.find((x) => x.id === b.id)).toMatchObject({ errorsPurged: true, errorCsvUrl: null });

    // A FAILED batch left alone for 7 days: its pending rows are gone too, so it can't be resumed.
    const f = await commit(shop.agent, (await preview(shop.agent, 'customers', csv([['first_name', 'phone'], ['Later', phone()]]))).previewId);
    importJobs([f]);
    await adminDb.$executeRaw`UPDATE "import_batches" SET "status" = 'FAILED', "updatedAt" = now() - interval '8 days' WHERE "id" = ${f}`;
    await appDb.$queryRaw`SELECT app_purge_import_batch_rows(7) AS "n"`;
    expect((await detail(shop.agent, f)).canResume).toBe(false);
    expect((await shop.agent.post(`/api/imports/${f}/resume`).expect(409)).body.code).toBe('IMPORT_RESUME_NOT_ALLOWED');
  });
});

// ------------------------------------------------------------------------------------------------ early access

describe('Early access: emailedAt means sent; unsent requests are retried daily', () => {
  const send = (body: Record<string, unknown>, ip: string) => request(app.getHttpServer()).post('/api/early-access').set('Origin', APP_URL).set('X-Forwarded-For', ip).send(body);
  const body = (email: string, shopName: string) => ({ name: 'Erin', shopName, email, country: 'GB', staffCount: '2-5' });

  it('a sent request has emailedAt and 1 attempt; a failed send keeps emailedAt null; the daily retry sends it once', async () => {
    const okEmail = uniqueEmail('ea-ok');
    await send(body(okEmail, 'EA Sent Repairs'), '198.51.100.21').expect(204);
    expect(await adminDb.earlyAccessRequest.findFirstOrThrow({ where: { email: okEmail } })).toMatchObject({ emailedAt: expect.any(Date), emailAttempts: 1 });

    const provider = app.get<EmailProvider>(EMAIL_PROVIDER);
    const spy = vi.spyOn(provider, 'send').mockRejectedValueOnce(new Error('provider down'));
    const email = uniqueEmail('ea-fail');
    try {
      await send(body(email, 'EA Retry Repairs'), '198.51.100.22').expect(204);
    } finally {
      spy.mockRestore();
    }
    const row = await adminDb.earlyAccessRequest.findFirstOrThrow({ where: { email } });
    expect(row).toMatchObject({ emailedAt: null, emailAttempts: 1 });
    // Too young for the retry (it may still be sending): left alone.
    await jobs.runEarlyAccessEmailRetry();
    expect((await adminDb.earlyAccessRequest.findUniqueOrThrow({ where: { id: row.id } })).emailAttempts).toBe(1);
    await adminDb.earlyAccessRequest.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - 3_600_000) } });
    const r = await jobs.runEarlyAccessEmailRetry();
    expect(r.sent).toBeGreaterThanOrEqual(1);
    expect(await adminDb.earlyAccessRequest.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ emailedAt: expect.any(Date), emailAttempts: 2 });
    const mails = (await emailsTo(SUPPORT)).filter((m) => m.subject.includes('EA Retry Repairs'));
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain(email);
    await jobs.runEarlyAccessEmailRetry();
    expect((await emailsTo(SUPPORT)).filter((m) => m.subject.includes('EA Retry Repairs'))).toHaveLength(1);
  });
});
