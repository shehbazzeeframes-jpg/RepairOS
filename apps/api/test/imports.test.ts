/**
 * Sprint 7 §3 data import (real Postgres, app role + RLS, Redis previews, inline job transport):
 *  - customers + devices: template per market, auto-mapping, dry run (create / add device / fill / skip / merge /
 *    error), paged rows, dry-run CSV, background commit in 500-row chunks, resume, error CSV, never overwriting,
 *    fill-empty mode, consent provenance, passcode columns, Windows-1252 / BOM, formula escaping, size limits;
 *  - open tickets: status mapping (closed → skip), new numbers + externalRef search, no notifications, estimate line,
 *    deposit note + "Paid before RepairOS" method, already imported → skip;
 *  - the open-ticket gate: the per-shop `import.openTickets` flag, the dev/test env override, FLAGS_FORCE_OFF;
 *  - undo: allowed (deletes + counter reset), blocked (later ticket, used customer), expired, stale version;
 *  - one import per shop (409), idempotent commit, permissions, read-only, tenant isolation of the two new tables.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  type DataImportPreviewResponse,
  type DataImportPreviewRowsResponse,
  type ImportBatchDetail,
  type ImportBatchListResponse,
  MeResponse,
  type SalesSettings,
  type TicketDetail,
} from '@repairos/contracts';
import { PrismaClient, tenantDb } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setFlag } from '../src/account/support-actions';
import { ImportRunner } from '../src/imports/import-runner';
import type { ImportJob, InlineTransport } from '../src/jobs/transport';
import { JOB_TRANSPORT } from '../src/jobs/transport.provider';
import { addMember, auditOf, emailsTo, type Member, ownerWithShop, type OwnerWithShop } from './fixtures';
import { type Agent, createTestApp } from './helpers';
import { checkInNew, statuses } from './s2';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let transport: InlineTransport;
let runner: ImportRunner;
let us: OwnerWithShop;
let usManager: Member;
let usDesk: Member;
let usTech: Member;

const csv = (rows: readonly (readonly string[])[]) => rows.map((r) => r.map((c) => (/[",\n\r]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\r\n') + '\r\n';

function upload(agent: Agent, kind: string, body: string | Buffer, fields: Record<string, string> = {}, filename = `${kind}.csv`) {
  const req = agent.post(`/api/imports/${kind}/preview`);
  for (const [k, v] of Object.entries(fields)) req.field(k, v);
  return req.attach('file', Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'), { filename, contentType: 'text/csv' });
}

async function preview(agent: Agent, kind: string, body: string | Buffer, fields: Record<string, string> = {}): Promise<DataImportPreviewResponse> {
  const res = await upload(agent, kind, body, fields);
  if (res.status !== 200) throw new Error(`preview failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as DataImportPreviewResponse;
}

/** Runs queued import jobs the way the Vercel consumer does, until none are left. */
async function drain(opts: { budgetMs?: number; max?: number } = {}): Promise<string[]> {
  const results: string[] = [];
  for (let i = 0; i < (opts.max ?? 100); i++) {
    const jobs = transport.take().filter((j) => j.topic === 'repairos-import');
    if (!jobs.length) break;
    for (const j of jobs) results.push(await runner.run(j.payload as ImportJob, opts.budgetMs === undefined ? {} : { budgetMs: opts.budgetMs }));
  }
  return results;
}

async function commitAndRun(agent: Agent, previewId: string): Promise<ImportBatchDetail> {
  const res = await agent.post(`/api/imports/previews/${previewId}/commit`).expect(202);
  await drain();
  return (await agent.get(`/api/imports/${res.body.batchId}`).expect(200)).body as ImportBatchDetail;
}

let phoneSeq = 0;
/** Unique valid US numbers in national format. */
const phone = () => `(212) 2${String(100000 + ++phoneSeq).slice(-6, -4)}-${String(1000 + phoneSeq).slice(-4)}`;
const e164 = (national: string) => `+1${national.replace(/\D/g, '')}`;

beforeAll(async () => {
  app = await createTestApp({ queueTransport: 'inline' });
  transport = app.get(JOB_TRANSPORT) as InlineTransport;
  runner = app.get(ImportRunner);
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  us = await ownerWithShop(app, { country: 'US', shopName: 'Import US' });
  [usManager, usDesk, usTech] = await Promise.all([
    addMember(app, adminDb, us.shopId, 'MANAGER', 'Maria Manager'),
    addMember(app, adminDb, us.shopId, 'FRONT_DESK', 'Frank Desk'),
    addMember(app, adminDb, us.shopId, 'TECHNICIAN', 'Tina Tech'),
  ]);
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

// ------------------------------------------------------------------------------------------------ access, files

describe('templates, permissions and file rules', () => {
  it('data.import is Owner/Manager only; front desk and technicians get 403', async () => {
    await usManager.agent.get('/api/imports/customers/template.csv').expect(200);
    for (const m of [usDesk, usTech]) {
      await m.agent.get('/api/imports/customers/template.csv').expect(403);
      await upload(m.agent, 'customers', 'first_name\r\nA\r\n').expect(403);
      await m.agent.get('/api/imports').expect(403);
    }
  });

  it('templates: market example rows, BOM, file names; unknown kind 404', async () => {
    const res = await us.agent.get('/api/imports/customers/template.csv').expect(200);
    expect(res.headers['content-disposition']).toContain('repairos-customers-template.csv');
    expect(res.text.startsWith('\uFEFFfirst_name,last_name,company,phone')).toBe(true);
    expect(res.text).toContain('New York');
    const gb = await ownerWithShop(app, { country: 'GB', shopName: 'Import GB' });
    const t = await gb.agent.get('/api/imports/tickets/template.csv').expect(200);
    expect(t.headers['content-disposition']).toContain('repairos-tickets-template.csv');
    expect(t.text).toContain('14/12/2026 10:30');
    await us.agent.get('/api/imports/products/template.csv').expect(404);
  });

  it('limits: > 4 MB is 413 FILE_TOO_LARGE; > 2,000 ticket rows is 413 IMPORT_TOO_LARGE; empty / binary is 400', async () => {
    const big = Buffer.alloc(4 * 1024 * 1024 + 10, 'a');
    expect((await upload(us.agent, 'customers', big).expect(413)).body.code).toBe('FILE_TOO_LARGE');
    const rows = [['external_ref', 'problem'], ...Array.from({ length: 2001 }, (_, i) => [`R${i}`, 'Screen'])];
    const res = await upload(us.agent, 'tickets', csv(rows)).expect(413);
    expect(res.body).toMatchObject({ code: 'IMPORT_TOO_LARGE', details: { rowCount: 2001, maxRows: 2000 } });
    expect(res.body.message).toContain('2,001');
    expect((await upload(us.agent, 'customers', 'first_name\r\n').expect(400)).body.code).toBe('CSV_INVALID');
    expect((await upload(us.agent, 'customers', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00])).expect(400)).body.code).toBe('CSV_INVALID');
  });

  it('Windows-1252 is converted (flagged), BOM stripped, passcode columns never imported, formulas stay text', async () => {
    const latin1 = Buffer.from(`first_name;last_name;phone;PIN\r\nJos\xe9;Pe\xf1a;${phone()};1234\r\n`, 'latin1');
    const p = await preview(us.agent, 'customers', latin1);
    expect(p).toMatchObject({ encodingConverted: true, separator: ';', rowCount: 1 });
    expect(p.notices.map((n) => n.code)).toEqual(expect.arrayContaining(['ENCODING_CONVERTED', 'PASSCODE_IGNORED']));
    expect(p.columns[3]).toMatchObject({ header: 'PIN', field: null, neverImported: true, samples: [] });
    const rows = (await us.agent.get(`/api/imports/previews/${p.previewId}/rows?show=all`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(rows.rows[0]!.display.name).toBe('José Peña');
    // Mapping a passcode column by hand is still ignored.
    const forced = await preview(us.agent, 'customers', latin1, { mapping: JSON.stringify([{ index: 0, header: 'first_name', field: 'first_name' }, { index: 3, header: 'PIN', field: 'notes' }]) });
    expect(forced.mapping[3]!.field).toBe('IGNORE');

    const bom = `\uFEFFfirst_name,last_name,phone,notes\r\n=cmd|' /C calc'!A0,Smith,${phone()},+SUM(1)\r\n`;
    const b = await preview(us.agent, 'customers', bom);
    expect(b.encodingConverted).toBe(false);
    expect(b.columns[0]!.header).toBe('first_name');
    const result = await us.agent.get(`/api/imports/previews/${b.previewId}/result.csv`).expect(200);
    expect(result.headers['content-disposition']).toMatch(/repairos-customers-dry-run-\d{4}-\d{2}-\d{2}\.csv/);
    expect(result.text).toContain("'=cmd");
    expect(result.text).toContain("'+SUM(1)");
  });

  it('bad mapping JSON or an unknown field is 400 IMPORT_MAPPING_INVALID; a mapping without name or phone cannot commit', async () => {
    expect((await upload(us.agent, 'customers', 'first_name\r\nA\r\n', { mapping: '{nope' }).expect(400)).body.code).toBe('IMPORT_MAPPING_INVALID');
    expect((await upload(us.agent, 'customers', 'first_name\r\nA\r\n', { mapping: JSON.stringify([{ index: 0, header: 'x', field: 'external_ref' }]) }).expect(400)).body.code).toBe(
      'IMPORT_MAPPING_INVALID',
    );
    const p = await preview(us.agent, 'customers', 'notes\r\nhello\r\n');
    expect(p.canCommit).toBe(false);
    expect(p.mappingProblems).toContain('Match a name or a phone column to continue.');
    expect((await us.agent.post(`/api/imports/previews/${p.previewId}/commit`).expect(400)).body.code).toBe('IMPORT_MAPPING_INVALID');
    expect((await us.agent.post('/api/imports/previews/00000000-0000-4000-8000-000000000000/commit').expect(410)).body.code).toBe('IMPORT_PREVIEW_EXPIRED');
  });
});

// ------------------------------------------------------------------------------------------------ customers

describe('customer + device import (IM3)', () => {
  it('dry run → commit → background run: create, merge, add device, skip existing, errors; nothing overwritten', async () => {
    const existing = await checkInNew(us.agent, { firstName: 'Existing', lastName: 'Person', phone: '+12122000001', imei: null });
    const p1 = phone();
    const file = csv([
      ['First Name', 'Surname', 'Mobile', 'E-mail', 'Accepts Marketing', 'Customer ID', 'Device Type', 'Brand', 'Model', 'IMEI', 'Passcode'],
      ['Jane', 'Smith', p1, 'jane@example.com', 'yes', 'C-1', 'iPhone', 'Apple', 'iPhone 13', '356938035643809', '0000'],
      ['', '', e164(p1), '', '', '', 'tablet', 'Apple', 'iPad Air', '', ''],
      ['Other', 'Name', '(212) 200-0001', '', '', '', 'laptop', 'Dell', 'XPS 13', '', ''],
      ['Bad', 'Phone', '12345', '', '', '', '', '', '', '', ''],
      ['Excel', 'Imei', phone(), '', '', '', 'phone', 'Samsung', 'S22', '3.56938E+14', ''],
      ['Existing', 'Person', phone(), '', '', '', '', '', '', '', ''],
    ]);
    const p = await preview(us.agent, 'customers', file);
    expect(p.mapping.map((m) => m.field)).toEqual(['first_name', 'last_name', 'phone', 'email', 'marketing_consent', 'external_id', 'device_type', 'device_brand', 'device_model', 'imei', 'IGNORE']);
    expect(p.counts).toMatchObject({ create: 2, merge: 1, addDevice: 1, error: 2, importable: 4 });
    expect(p.canCommit).toBe(true);

    const problems = (await us.agent.get(`/api/imports/previews/${p.previewId}/rows`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(problems.rows.map((r) => r.outcome)).toEqual(expect.arrayContaining(['ERROR', 'ERROR']));
    const excel = problems.rows.find((r) => r.messages.some((m) => m.code === 'IMEI_EXCEL'))!;
    expect(excel.messages[0]!.text).toContain('Excel shortened this number');
    const all = (await us.agent.get(`/api/imports/previews/${p.previewId}/rows?show=all`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(all.total).toBe(6);
    expect(all.rows[1]).toMatchObject({ outcome: 'MERGE', mergeWithRow: 2, addsDevice: true });
    expect(all.rows[2]).toMatchObject({ outcome: 'ADD_DEVICE', existingCustomer: { id: existing.customer.id } });
    expect(all.rows[5]!.messages.map((m) => m.code)).toContain('POSSIBLE_DUPLICATE');
    const search = (await us.agent.get(`/api/imports/previews/${p.previewId}/rows?show=all&q=jane`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(search.total).toBe(1);
    await us.agent.get(`/api/imports/previews/${p.previewId}/rows?show=all&limit=2`).expect(200).expect((r) => expect(r.body.nextCursor).toBe('2'));

    const before = await adminDb.customer.findUniqueOrThrow({ where: { id: existing.customer.id } });
    const commit = await us.agent.post(`/api/imports/previews/${p.previewId}/commit`).expect(202);
    expect(commit.body).toMatchObject({ status: 'QUEUED' });
    const me = MeResponse.parse((await us.agent.get('/api/me').expect(200)).body);
    expect(me.runningImport).toEqual({ batchId: commit.body.batchId, kind: 'customers', status: 'QUEUED', startedByMe: true });
    expect(MeResponse.parse((await usManager.agent.get('/api/me').expect(200)).body).runningImport?.startedByMe).toBe(false);
    expect(MeResponse.parse((await usDesk.agent.get('/api/me').expect(200)).body).runningImport).toBeUndefined();
    await drain();
    const b = (await us.agent.get(`/api/imports/${commit.body.batchId}`).expect(200)).body as ImportBatchDetail;
    expect(b).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', rowCount: 6, progressRows: 6, createdCount: 2, mergedCount: 1, errorCount: 2, devicesCreatedCount: 3, createdByName: 'Olivia Owner' });
    expect(b.undo.allowed).toBe(true);
    expect(b.mapping[0]).toEqual({ index: 0, header: 'First Name', field: 'First name' });
    expect(MeResponse.parse((await us.agent.get('/api/me').expect(200)).body).runningImport).toBeUndefined();

    // Created: Jane with 2 devices, consent with provenance; the existing customer only got a device.
    const jane = await adminDb.customer.findFirstOrThrow({ where: { shopId: us.shopId, externalId: 'C-1' }, include: { devices: true, consentEvents: true, phones: true } });
    expect(jane).toMatchObject({ importBatchId: b.id, displayName: 'Jane Smith', email: 'jane@example.com' });
    expect(jane.devices.map((d) => d.model).sort()).toEqual(['iPad Air', 'iPhone 13']);
    expect(jane.devices.every((d) => d.passcodeCiphertext === null && d.importBatchId === b.id)).toBe(true);
    expect(jane.consentEvents).toHaveLength(2);
    expect(jane.consentEvents).toEqual(
      expect.arrayContaining([expect.objectContaining({ channel: 'SMS', state: 'GRANTED', source: 'IMPORT', purpose: 'MARKETING' }), expect.objectContaining({ channel: 'EMAIL', source: 'IMPORT' })]),
    );
    expect(jane.marketingSmsAt).not.toBeNull();
    const after = await adminDb.customer.findUniqueOrThrow({ where: { id: existing.customer.id }, include: { devices: true } });
    expect(after).toMatchObject({ firstName: before.firstName, lastName: before.lastName, version: before.version, importBatchId: null });
    expect(after.devices.map((d) => d.model).sort()).toEqual(['XPS 13', 'iPhone 13'].sort());

    // Customers list filter, detail fields, audit (counts only), finished email.
    const list = (await us.agent.get(`/api/customers?importBatchId=${b.id}`).expect(200)).body as { items: { id: string }[] };
    expect(list.items).toHaveLength(2);
    const detail = (await us.agent.get(`/api/customers/${jane.id}`).expect(200)).body;
    expect(detail).toMatchObject({ externalId: 'C-1', importBatchId: b.id });
    const [audit] = await auditOf(adminDb, us.shopId, 'customers.imported');
    expect(audit).toMatchObject({ entityType: 'Shop', entityId: us.shopId, after: { batchId: b.id, rowCount: 6, created: 2, devices: 3, merged: 1, errors: 2 } });
    expect(JSON.stringify(audit!.after)).not.toContain('Jane');
    const mails = await emailsTo(us.email);
    expect(mails.some((m) => m.subject === 'Your import is done: 2 customers')).toBe(true);

    // Error CSV: value-free reasons only.
    const errors = await us.agent.get(`/api/imports/${b.id}/errors.csv`).expect(200);
    expect(errors.headers['content-disposition']).toMatch(/repairos-customers-import-errors-/);
    expect(errors.text).toContain('Phone');
    expect(errors.text).not.toContain('12345');

    // Re-importing the same file creates nothing new.
    const again = await preview(us.agent, 'customers', file);
    expect(again.counts.create).toBe(0);
  });

  it('fill empty fields only: adds missing email / address, never changes names; Skip mode leaves the customer as is', async () => {
    const c = await checkInNew(us.agent, { firstName: 'Fill', lastName: 'Me', phone: '+12122000002', imei: null });
    const file = csv([
      ['first_name', 'last_name', 'phone', 'email', 'city'],
      ['Changed', 'Name', '(212) 200-0002', 'fill@example.com', 'Albany'],
    ]);
    const skip = await preview(us.agent, 'customers', file);
    expect(skip.counts).toMatchObject({ skip: 1, importable: 0 });
    expect(skip.canCommit).toBe(false);
    const fill = await preview(us.agent, 'customers', file, { existingMode: 'FILL_EMPTY' });
    expect(fill.counts).toMatchObject({ fill: 1, importable: 1 });
    const b = await commitAndRun(us.agent, fill.previewId);
    expect(b).toMatchObject({ status: 'COMPLETED', updatedCount: 1, createdCount: 0 });
    const after = await adminDb.customer.findUniqueOrThrow({ where: { id: c.customer.id } });
    expect(after).toMatchObject({ firstName: 'Fill', lastName: 'Me', email: 'fill@example.com', city: 'Albany', importBatchId: null });
    expect(after.version).toBe(2);
    // Undo deletes nothing and keeps the fill ("updates are not undone").
    expect(b.undo.deletes).toEqual({ customers: 0, devices: 0, tickets: 0 });
  });

  it('"Check again" re-runs the stored file with a new matching (new previewId, no upload)', async () => {
    const p = await preview(us.agent, 'customers', csv([['Name', 'Tel'], ['Mary Ann Smith', phone()]]));
    expect(p.mapping.map((m) => m.field)).toEqual(['full_name', 'phone']);
    expect(p.notices.map((n) => n.code)).toContain('FULL_NAME_SPLIT');
    const again = (await us.agent.post(`/api/imports/previews/${p.previewId}/check`).send({ mapping: [{ index: 0, header: 'Name', field: 'company' }, { index: 1, header: 'Tel', field: 'phone' }] }).expect(200))
      .body as DataImportPreviewResponse;
    expect(again.previewId).not.toBe(p.previewId);
    const rows = (await us.agent.get(`/api/imports/previews/${again.previewId}/rows?show=all`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(rows.rows[0]!.display.name).toBe('Mary Ann Smith');
  });

  it('chunks of 500, resumable: a FAILED batch continues from the last committed chunk', async () => {
    const rows = [['first_name', 'last_name', 'external_id'], ...Array.from({ length: 1100 }, (_, i) => [`Bulk${i}`, 'Row', `BULK-${i}`])];
    const p = await preview(us.agent, 'customers', csv(rows));
    expect(p.counts.create).toBe(1100);
    const { body } = await us.agent.post(`/api/imports/previews/${p.previewId}/commit`).expect(202);
    // One chunk per delivery (budget 0), then the batch "crashes".
    const [job] = transport.take().filter((j) => j.topic === 'repairos-import');
    expect(await runner.run(job!.payload as ImportJob, { budgetMs: 0 })).toBe('requeued');
    transport.take();
    let b = (await us.agent.get(`/api/imports/${body.batchId}`).expect(200)).body as ImportBatchDetail;
    expect(b).toMatchObject({ status: 'RUNNING', progressRows: 500 });
    await adminDb.importBatch.update({ where: { id: body.batchId }, data: { status: 'FAILED' } });
    expect((await us.agent.post(`/api/imports/${body.batchId}/undo`).expect(409)).body.code).toBe('IMPORT_UNDO_BLOCKED');
    b = (await us.agent.post(`/api/imports/${body.batchId}/resume`).expect(202)).body as ImportBatchDetail;
    expect(b.status).toBe('QUEUED');
    expect((await us.agent.post(`/api/imports/${body.batchId}/resume`).expect(409)).body.code).toBe('IMPORT_IN_PROGRESS');
    await drain();
    b = (await us.agent.get(`/api/imports/${body.batchId}`).expect(200)).body as ImportBatchDetail;
    expect(b).toMatchObject({ status: 'COMPLETED', progressRows: 1100, createdCount: 1100 });
    expect(await adminDb.customer.count({ where: { importBatchId: body.batchId } })).toBe(1100);
    expect((await us.agent.post(`/api/imports/${body.batchId}/resume`).expect(409)).body.code).toBe('IMPORT_RESUME_NOT_ALLOWED');
    // Undo: hard-deletes the 1,100 customers.
    const undo = (await us.agent.post(`/api/imports/${body.batchId}/undo`).send({ version: b.version }).expect(202)).body as ImportBatchDetail;
    expect(undo.status).toBe('UNDOING');
    await drain();
    expect(await adminDb.customer.count({ where: { importBatchId: body.batchId } })).toBe(0);
    const done = (await us.agent.get(`/api/imports/${body.batchId}`).expect(200)).body as ImportBatchDetail;
    expect(done).toMatchObject({ status: 'UNDONE', undoneBy: { userId: us.userId } });
    const [audit] = await auditOf(adminDb, us.shopId, 'import.undone');
    expect(audit!.after).toMatchObject({ batchId: body.batchId, kind: 'customers', customers: 1100 });
  });

  it('one import per shop at a time (409), the same preview or key commits once, a key reused for another preview is 422', async () => {
    const a = await preview(us.agent, 'customers', csv([['first_name', 'phone'], ['Queue', phone()]]));
    const b = await preview(us.agent, 'customers', csv([['first_name', 'phone'], ['Second', phone()]]));
    const key = '4b5b8b16-62c8-4f84-a28c-7c2a2f4a1d11';
    const first = await us.agent.post(`/api/imports/previews/${a.previewId}/commit`).set('Idempotency-Key', key).expect(202);
    const repeat = await us.agent.post(`/api/imports/previews/${a.previewId}/commit`).set('Idempotency-Key', key).expect(202);
    expect(repeat.body.batchId).toBe(first.body.batchId);
    expect((await us.agent.post(`/api/imports/previews/${b.previewId}/commit`).set('Idempotency-Key', key).expect(422)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await usManager.agent.post(`/api/imports/previews/${b.previewId}/commit`).expect(409)).body.code).toBe('IMPORT_IN_PROGRESS');
    await drain();
    await usManager.agent.post(`/api/imports/previews/${b.previewId}/commit`).expect(202);
    await drain();
    const list = (await us.agent.get('/api/imports?kind=customers&limit=2').expect(200)).body as ImportBatchListResponse;
    expect(list.items).toHaveLength(2);
    expect(list.nextCursor).not.toBeNull();
    const next = (await us.agent.get(`/api/imports?kind=customers&limit=2&cursor=${list.nextCursor}`).expect(200)).body as ImportBatchListResponse;
    expect(next.items[0]!.id).not.toBe(list.items[1]!.id);
  });
});

// ------------------------------------------------------------------------------------------------ tickets

describe('open ticket import (IM4)', () => {
  let shop: OwnerWithShop;
  let open: string;
  let waiting: string;

  beforeAll(async () => {
    shop = await ownerWithShop(app, { country: 'US', shopName: 'Import Tickets' });
    const s = await statuses(shop.agent);
    open = Object.values(s).find((x) => x.category === 'OPEN')!.id;
    waiting = Object.values(s).find((x) => x.category === 'WAITING')!.id;
  });

  const ticketFile = (refs: { ref: string; status?: string; phone?: string; deposit?: string; estimate?: string }[]) =>
    csv([
      ['Ticket #', 'Created', 'Due date', 'Status', 'Customer', 'Mobile', 'Device', 'Brand', 'Issue', 'Internal note', 'Estimate', 'Deposit', 'Priority', 'Pattern'],
      ...refs.map((r) => [r.ref, '12/14/2026 10:30', '12/20/2026', r.status ?? 'In repair', 'Tom Jones', r.phone ?? phone(), 'iPhone 12', 'Apple', 'Cracked screen', 'Screen ordered', r.estimate ?? '', r.deposit ?? '', 'urgent', 'L-shape']),
    ]);

  it('status mapping (closed values only Skip), new numbers, externalRef search, no notifications, deposit + estimate', async () => {
    const file = ticketFile([
      { ref: '#4512', deposit: '20.00', estimate: '199.00' },
      { ref: '4513', status: 'Awaiting Parts' },
      { ref: '4514', status: 'Picked up' },
      { ref: '4515', status: '' },
    ]);
    const first = await preview(shop.agent, 'tickets', file);
    expect(first.statusValues!.find((v) => v.value === 'Picked up')).toMatchObject({ closedOnly: true, mappedTo: 'SKIP' });
    expect(first.statusValues!.find((v) => v.key === '')!.mappedTo).toBe(open);
    const statusMapping = JSON.stringify({ 'in repair': open, 'awaiting parts': waiting, 'picked up': open, '': open });
    const bad = await preview(shop.agent, 'tickets', file, { statusMapping });
    expect(bad.mappingProblems.join(' ')).toContain('only repairs still in the shop');
    const p = await preview(shop.agent, 'tickets', file, { statusMapping: JSON.stringify({ 'in repair': open, 'awaiting parts': waiting, '': open }) });
    expect(p.counts).toMatchObject({ createWithCustomer: 3, skip: 1, error: 0 });
    expect(p.columns.find((c) => c.header === 'Pattern')).toMatchObject({ neverImported: true });
    expect(p.notices.map((n) => n.code)).toEqual(expect.arrayContaining(['ESTIMATE_TAX', 'DEPOSIT_NOTE', 'NO_NOTIFICATIONS', 'PASSCODE_IGNORED']));
    const settings = await adminDb.shopTicketSettings.findFirstOrThrow({ where: { shopId: shop.shopId } });
    expect(p.ticketNumberPreview).toMatchObject({ from: settings.nextNumber, to: settings.nextNumber + 2 });
    const outboxBefore = await adminDb.notificationOutbox.count({ where: { shopId: shop.shopId } });

    const b = await commitAndRun(shop.agent, p.previewId);
    expect(b).toMatchObject({ status: 'COMPLETED', createdCount: 3, customersCreatedCount: 3, skippedCount: 1, ticketNumbers: { from: settings.nextNumber, to: settings.nextNumber + 2 } });
    expect(await adminDb.notificationOutbox.count({ where: { shopId: shop.shopId } })).toBe(outboxBefore);
    const tickets = await adminDb.ticket.findMany({ where: { importBatchId: b.id }, orderBy: { number: 'asc' }, include: { events: true, notes: true } });
    const items = await adminDb.ticketItem.findMany({ where: { ticketId: tickets[0]!.id } });
    expect(tickets.map((t) => t.externalRef)).toEqual(['4512', '4513', '4515']);
    expect(tickets.every((t) => t.events.length === 1 && t.events[0]!.type === 'imported')).toBe(true);
    expect(tickets[0]!.originalCheckedInAt?.toISOString()).toBe('2026-12-14T15:30:00.000Z');
    expect(tickets[0]!.priority).toBe('URGENT');
    expect(items).toEqual([expect.objectContaining({ kind: 'CUSTOM', description: 'Estimate from previous system', unitPriceMinor: 19900, taxClass: 'SERVICES', importBatchId: b.id })]);
    expect(tickets[0]!.notes.map((n) => n.body)).toEqual(expect.arrayContaining(['Screen ordered', expect.stringContaining('Deposit paid in previous system: $20.00')]));
    expect(tickets[1]!.statusId).toBe(waiting);

    const detail = (await shop.agent.get(`/api/tickets/${tickets[0]!.id}`).expect(200)).body as TicketDetail;
    expect(detail).toMatchObject({ externalRef: '4512', importBatchId: b.id, intakeRecorded: false, importedDeposit: { amountMinor: 2000, currency: 'USD' }, originalCheckedInAt: '2026-12-14T15:30:00.000Z' });
    const timeline = (await shop.agent.get(`/api/tickets/${tickets[0]!.id}/timeline`).expect(200)).body;
    expect(timeline.items[0]).toMatchObject({ type: 'imported', data: { externalRef: '4512' } });

    // Global search / scan: the old number, with or without "#".
    for (const q of ['#4512', '4512']) {
      const s = (await shop.agent.get(`/api/search?q=${encodeURIComponent(q)}`).expect(200)).body;
      expect(s.tickets[0]).toMatchObject({ id: tickets[0]!.id, externalRef: '4512' });
      expect(s.exactMatch).toEqual({ kind: 'ticket', ticketId: tickets[0]!.id });
    }
    const list = (await shop.agent.get(`/api/tickets?view=all&importBatchId=${b.id}`).expect(200)).body;
    expect(list.items).toHaveLength(3);

    // "Paid before RepairOS": created once, switched on, can be switched off but not renamed or removed.
    const ss = (await shop.agent.get('/api/shop/sales-settings').expect(200)).body as SalesSettings;
    const method = ss.otherPaymentMethods.find((m) => m.systemKey === 'PAID_BEFORE_REPAIROS')!;
    expect(method).toMatchObject({ label: 'Paid before RepairOS', active: true });
    const others = ss.otherPaymentMethods.filter((m) => m.id !== method.id).map(({ id, label, active }) => ({ id, label, active }));
    await shop.agent.patch('/api/shop/sales-settings').send({ version: ss.version, otherPaymentMethods: [...others, { id: method.id, label: 'Renamed', active: true }] }).expect(400);
    await shop.agent.patch('/api/shop/sales-settings').send({ version: ss.version, otherPaymentMethods: others }).expect(400);
    await shop.agent.patch('/api/shop/sales-settings').send({ version: ss.version, otherPaymentMethods: [...others, { id: method.id, label: method.label, active: false }] }).expect(200);

    // Reports: imported repairs are not check-ins.
    const [audit] = await auditOf(adminDb, shop.shopId, 'tickets.imported');
    expect(audit!.after).toMatchObject({ created: 3, customersCreated: 3, skipped: 1, numberFrom: settings.nextNumber, numberTo: settings.nextNumber + 2 });

    // The same file again: already imported → Skip "already imported (T-…)".
    const again = await preview(shop.agent, 'tickets', file, { statusMapping: JSON.stringify({ 'in repair': open, 'awaiting parts': waiting, '': open }) });
    expect(again.counts).toMatchObject({ skip: 4, importable: 0 });
    const rows = (await shop.agent.get(`/api/imports/previews/${again.previewId}/rows?show=all`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(rows.rows[0]).toMatchObject({ skipReason: 'ALREADY_IMPORTED', existingTicket: { id: tickets[0]!.id } });

    // Undo is blocked once a ticket was numbered after the batch.
    await checkInNew(shop.agent, { imei: null });
    const blocked = await shop.agent.post(`/api/imports/${b.id}/undo`).expect(409);
    expect(blocked.body.code).toBe('IMPORT_UNDO_BLOCKED');
    expect(blocked.body.details.blockers.map((x: { code: string }) => x.code)).toContain('LATER_TICKET');
  });

  it('tickets for existing customers reuse them; undo deletes the tickets, resets the counter and keeps the customers', async () => {
    const c = await checkInNew(shop.agent, { firstName: 'Repeat', lastName: 'Client', phone: '+12122000003', imei: null });
    const settings = await adminDb.shopTicketSettings.findFirstOrThrow({ where: { shopId: shop.shopId } });
    const p = await preview(shop.agent, 'tickets', ticketFile([{ ref: 'X-1', phone: '(212) 200-0003' }]), { statusMapping: JSON.stringify({ 'in repair': open }) });
    expect(p.counts).toMatchObject({ create: 1, createWithCustomer: 0 });
    const b = await commitAndRun(shop.agent, p.previewId);
    const t = await adminDb.ticket.findFirstOrThrow({ where: { importBatchId: b.id } });
    expect(t).toMatchObject({ customerId: c.customer.id, number: settings.nextNumber });
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: c.customer.id } })).openTicketCount).toBe(2);
    expect(b.undo).toMatchObject({ allowed: true, deletes: { customers: 0, devices: 1, tickets: 1 } });

    // Stale version → 409 STALE_RECORD; then undo.
    expect((await shop.agent.post(`/api/imports/${b.id}/undo`).send({ version: b.version - 1 }).expect(409)).body.code).toBe('STALE_RECORD');
    await shop.agent.post(`/api/imports/${b.id}/undo`).send({ version: b.version }).expect(202);
    await drain();
    expect(await adminDb.ticket.count({ where: { importBatchId: b.id } })).toBe(0);
    expect((await adminDb.shopTicketSettings.findFirstOrThrow({ where: { shopId: shop.shopId } })).nextNumber).toBe(settings.nextNumber);
    expect(await adminDb.customer.findUniqueOrThrow({ where: { id: c.customer.id } })).toMatchObject({ openTicketCount: 1 });
    const [audit] = await auditOf(adminDb, shop.shopId, 'import.undone');
    expect(audit!.after).toMatchObject({ kind: 'tickets', tickets: 1, devices: 1, customers: 0, counterResetTo: settings.nextNumber });
  });

  it('undo is blocked once a created record was used, and expires after 7 days', async () => {
    const p = await preview(shop.agent, 'tickets', ticketFile([{ ref: 'Y-1' }]), { statusMapping: JSON.stringify({ 'in repair': open }) });
    const b = await commitAndRun(shop.agent, p.previewId);
    const t = await adminDb.ticket.findFirstOrThrow({ where: { importBatchId: b.id } });
    await shop.agent.post(`/api/tickets/${t.id}/notes`).send({ body: 'Called the customer' }).expect(201);
    const d = (await shop.agent.get(`/api/imports/${b.id}`).expect(200)).body as ImportBatchDetail;
    expect(d.undo.allowed).toBe(false);
    expect(d.undo.blockers[0]).toMatchObject({ code: 'TICKETS_CHANGED', count: 1, examples: [{ id: t.id, href: `/tickets/${t.id}` }] });
    await adminDb.importBatch.update({ where: { id: b.id }, data: { completedAt: new Date(Date.now() - 8 * 86_400_000) } });
    const expired = await shop.agent.post(`/api/imports/${b.id}/undo`).expect(409);
    expect(expired.body.code).toBe('IMPORT_UNDO_EXPIRED');
  });

  it('reports: imported repairs are not check-ins and not in turnaround (definition says so)', async () => {
    const r = await ownerWithShop(app, { shopName: 'Import reports' });
    const s = await statuses(r.agent);
    const ready = Object.values(s).find((x) => x.category === 'READY')!.id;
    await checkInNew(r.agent, { imei: null });
    const p = await preview(r.agent, 'tickets', csv([['external_ref', 'problem', 'customer_name', 'status'], ['R-1', 'Screen', 'A B', 'Ready'], ['R-2', 'Screen', 'C D', 'Ready']]), {
      statusMapping: JSON.stringify({ ready }),
    });
    await commitAndRun(r.agent, p.previewId);
    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const to = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const body = (await r.agent.get(`/api/reports/tickets?from=${from}&to=${to < today ? today : to}&preset=custom`).expect(200)).body;
    expect(body.totals.checkedIn).toBe(1);
    expect(body.turnaround.count).toBe(0);
  });

  it('dates: future check-in is an error, the other date order is an error, past due is a warning', async () => {
    const file = csv([
      ['external_ref', 'problem', 'customer_name', 'checked_in_at', 'due_at'],
      ['D1', 'Screen', 'A B', '2099-01-01', ''],
      ['D2', 'Screen', 'A B', '25/12/2026', ''],
      ['D3', 'Screen', 'A B', '', '2020-01-01'],
    ]);
    const p = await preview(shop.agent, 'tickets', file);
    const rows = (await shop.agent.get(`/api/imports/previews/${p.previewId}/rows?show=all`).expect(200)).body as DataImportPreviewRowsResponse;
    expect(rows.rows[0]!.messages[0]).toMatchObject({ level: 'error', code: 'DATE_FUTURE' });
    expect(rows.rows[1]!.messages[0]).toMatchObject({ level: 'error', code: 'DATE_ORDER' });
    expect(rows.rows[2]).toMatchObject({ outcome: 'CREATE_WITH_CUSTOMER' });
    expect(rows.rows[2]!.messages[0]).toMatchObject({ level: 'warning', code: 'DUE_PAST' });
  });
});

// ------------------------------------------------------------------------------------------------ feature flag gate

describe('open-ticket import gate: the import.openTickets flag per shop (env override off)', () => {
  let off: NestExpressApplication;
  let offTransport: InlineTransport;
  let offRunner: ImportRunner;
  const ticketCsv = (ref: string) => csv([['external_ref', 'problem', 'customer_name'], [ref, 'Screen', 'Gate Test']]);

  beforeAll(async () => {
    off = await createTestApp({ queueTransport: 'inline', importOpenTickets: false });
    offTransport = off.get(JOB_TRANSPORT) as InlineTransport;
    offRunner = off.get(ImportRunner);
  });
  afterAll(async () => {
    await off?.close();
  });

  async function offDrain(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const jobs = offTransport.take().filter((j) => j.topic === 'repairos-import');
      if (!jobs.length) return;
      for (const j of jobs) await offRunner.run(j.payload as ImportJob);
    }
  }

  const flag = (shopId: string, mode: 'on' | 'off' | 'clear') =>
    setFlag(appDb, { shop: shopId, flag: 'import.openTickets', [mode]: true, note: 'imports gate test' });

  it('flag off and env off: every ticket route is a 404, including the preview and batch routes of a TICKETS batch', async () => {
    const o = await ownerWithShop(off, { shopName: 'Gate off' });
    // Make a TICKETS batch and a pending TICKETS preview while the flag is on, then turn it off.
    await flag(o.shopId, 'on');
    const p1 = await preview(o.agent, 'tickets', ticketCsv('G-1'));
    const res = await o.agent.post(`/api/imports/previews/${p1.previewId}/commit`).expect(202);
    await offDrain();
    const batchId = res.body.batchId as string;
    expect(((await o.agent.get(`/api/imports/${batchId}`).expect(200)).body as ImportBatchDetail).status).toBe('COMPLETED');
    const p2 = await preview(o.agent, 'tickets', ticketCsv('G-2'));

    await flag(o.shopId, 'clear');
    await o.agent.get('/api/imports/tickets/template.csv').expect(404);
    await upload(o.agent, 'tickets', ticketCsv('G-3')).expect(404);
    await o.agent.post(`/api/imports/previews/${p2.previewId}/check`).send({}).expect(404);
    await o.agent.get(`/api/imports/previews/${p2.previewId}/rows`).expect(404);
    await o.agent.get(`/api/imports/previews/${p2.previewId}/result.csv`).expect(404);
    await o.agent.post(`/api/imports/previews/${p2.previewId}/commit`).expect(404);
    // Committing the already-committed preview again would answer with its batch: also a 404 now.
    await o.agent.post(`/api/imports/previews/${p1.previewId}/commit`).expect(404);
    await o.agent.get(`/api/imports/${batchId}`).expect(404);
    await o.agent.get(`/api/imports/${batchId}/errors.csv`).expect(404);
    await o.agent.post(`/api/imports/${batchId}/resume`).expect(404);
    await o.agent.post(`/api/imports/${batchId}/undo`).send({}).expect(404);
    // An explicit `--off` row behaves the same; customer imports are unaffected.
    await flag(o.shopId, 'off');
    await o.agent.get('/api/imports/tickets/template.csv').expect(404);
    await o.agent.get(`/api/imports/${batchId}`).expect(404);
    await o.agent.get('/api/imports/customers/template.csv').expect(200);
    await o.agent.get('/api/imports/nonsense/template.csv').expect(404);
  });

  it('flags:set on for one shop turns ticket imports on there and not in another shop', async () => {
    const a = await ownerWithShop(off, { shopName: 'Gate pilot' });
    const b = await ownerWithShop(off, { shopName: 'Gate other' });
    await a.agent.get('/api/imports/tickets/template.csv').expect(404);
    await flag(a.shopId, 'on');
    await a.agent.get('/api/imports/tickets/template.csv').expect(200);
    const p = await preview(a.agent, 'tickets', ticketCsv('P-1'));
    expect(p.canCommit).toBe(true);
    await b.agent.get('/api/imports/tickets/template.csv').expect(404);
    await upload(b.agent, 'tickets', ticketCsv('P-2')).expect(404);
    expect(((await a.agent.get('/api/me').expect(200)).body as MeResponse).flags?.['import.openTickets']).toBe(true);
    expect(((await b.agent.get('/api/me').expect(200)).body as MeResponse).flags?.['import.openTickets']).toBe(false);
  });

  it('FLAGS_FORCE_OFF wins over the shop flag and the env override', async () => {
    const forced = await createTestApp({ queueTransport: 'inline', importOpenTickets: true, flags: { forceOff: ['import.openTickets'], forceOn: ['import.openTickets'] } });
    try {
      const o = await ownerWithShop(forced, { shopName: 'Gate forced off' });
      await flag(o.shopId, 'on');
      await o.agent.get('/api/imports/tickets/template.csv').expect(404);
      await upload(o.agent, 'tickets', ticketCsv('F-1')).expect(404);
      await o.agent.get('/api/imports/customers/template.csv').expect(200);
      expect(((await o.agent.get('/api/me').expect(200)).body as MeResponse).flags?.['import.openTickets']).toBe(false);
    } finally {
      await forced.close();
    }
  });

  it('env override on (development/test default) without a flag row: ticket imports work', async () => {
    const o = await ownerWithShop(app, { shopName: 'Gate env' });
    await o.agent.get('/api/imports/tickets/template.csv').expect(200);
  });
});

// ------------------------------------------------------------------------------------------------ billing, isolation

describe('read-only shops and tenant isolation', () => {
  it('read-only: upload, commit and undo are 402; history stays readable', async () => {
    const ro = await ownerWithShop(app, { shopName: 'Import RO' });
    const p = await preview(ro.agent, 'customers', csv([['first_name', 'phone'], ['Ro', phone()]]));
    const b = await commitAndRun(ro.agent, p.previewId);
    await adminDb.shopBilling.update({ where: { shopId: ro.shopId }, data: { trialEndsAt: new Date(Date.now() - 60_000) } });
    expect((await upload(ro.agent, 'customers', csv([['first_name'], ['X']])).expect(402)).body.code).toBe('SHOP_READ_ONLY');
    expect((await ro.agent.post(`/api/imports/${b.id}/undo`).expect(402)).body.code).toBe('SHOP_READ_ONLY');
    const d = (await ro.agent.get(`/api/imports/${b.id}`).expect(200)).body as ImportBatchDetail;
    expect(d.undo.blockers.map((x) => x.code)).toContain('READ_ONLY');
    await ro.agent.get('/api/imports').expect(200);
    await ro.agent.get('/api/imports/customers/template.csv').expect(200);
  });

  it('import_batches and import_batch_rows: another shop sees nothing (API 404, RLS empty, writes refused)', async () => {
    const a = await ownerWithShop(app, { shopName: 'Iso A' });
    const z = await ownerWithShop(app, { shopName: 'Iso B' });
    const p = await preview(a.agent, 'customers', csv([['first_name', 'phone'], ['Iso', phone()]]));
    const b = await commitAndRun(a.agent, p.previewId);
    await z.agent.get(`/api/imports/${b.id}`).expect(404);
    await z.agent.get(`/api/imports/${b.id}/errors.csv`).expect(404);
    expect((await z.agent.post(`/api/imports/${b.id}/undo`).expect(404)).status).toBe(404);
    expect((await z.agent.get(`/api/imports/previews/${p.previewId}/rows`).expect(410)).body.code).toBe('IMPORT_PREVIEW_EXPIRED');
    expect(((await z.agent.get('/api/imports').expect(200)).body as ImportBatchListResponse).items).toHaveLength(0);

    const zDb = tenantDb(appDb, { shopId: z.shopId, userId: z.userId });
    expect(await zDb.client.importBatch.count()).toBe(0);
    expect(await zDb.client.importBatchRow.count()).toBe(0);
    expect(await zDb.client.importBatch.count({ where: { id: b.id } })).toBe(0);
    await expect(
      zDb.tx((tx) =>
        tx.importBatch.create({
          data: { shopId: a.shopId, kind: 'CUSTOMERS', fileName: 'x.csv', previewId: 'p-iso', rowCount: 0, mapping: [], createdByUserId: a.userId },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      zDb.tx((tx) => tx.importBatchRow.create({ data: { shopId: a.shopId, batchId: b.id, rowKey: 'r99', rowNumber: 99, position: 99, outcome: 'ERROR' } })),
    ).rejects.toThrow();
    const aDb = tenantDb(appDb, { shopId: a.shopId, userId: a.userId });
    expect(await aDb.client.importBatch.count()).toBe(1);
    expect(await aDb.client.importBatchRow.count({ where: { batchId: b.id } })).toBe(1);
    // History is never deleted by the app role.
    await expect(aDb.tx((tx) => tx.importBatch.deleteMany({ where: { id: b.id } }))).rejects.toThrow();
  });

  it('daily purge: rows of batches finished more than 7 days ago are deleted, batches stay', async () => {
    const a = await ownerWithShop(app, { shopName: 'Purge' });
    const p = await preview(a.agent, 'customers', csv([['first_name', 'phone'], ['Old', phone()]]));
    const b = await commitAndRun(a.agent, p.previewId);
    await adminDb.importBatch.update({ where: { id: b.id }, data: { completedAt: new Date(Date.now() - 8 * 86_400_000) } });
    const [r] = await appDb.$queryRaw<{ n: number }[]>`SELECT app_purge_import_batch_rows(7) AS "n"`;
    expect(Number(r!.n)).toBeGreaterThanOrEqual(1);
    expect(await adminDb.importBatchRow.count({ where: { batchId: b.id } })).toBe(0);
    expect(await adminDb.importBatch.count({ where: { id: b.id } })).toBe(1);
  });
});
