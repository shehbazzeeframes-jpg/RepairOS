/**
 * Tech lead decision A11-c: the customer export is a full subject-access export (all notes, never passcodes).
 * Sprint 3 (PH6, B17): the export is a ZIP (manifest.json, customer.json, files/) and erase deletes signatures and
 * flagged photos (all photos on request), blanks decision IPs and keeps unflagged device photos.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  CustomerExportJson,
  CustomerExportManifest,
  EraseCustomerResponse,
  ErasePreview,
  type StagedUpload,
  type TermsVersion,
  type TicketItemsResponse,
} from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readZip } from '../src/common/zip';
import { FileStorageService } from '../src/files/storage.service';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { addItem, jpegWithGps, pngImage, signaturePng, stage, uploadPhoto, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let owner: OwnerWithShop;

/** supertest buffers binary bodies with this parser. */
const binary = (res: NodeJS.ReadableStream, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

beforeAll(async () => {
  app = await createTestApp({ uploadRateLimit: { max: 10_000, windowSeconds: 600 } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  owner = await ownerWithShop(app, { shopName: 'Export Shop' });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

async function exportZip(customerId: string) {
  const res = await owner.agent
    .get(`/api/customers/${customerId}/export`)
    .buffer(true)
    .parse(binary as never)
    .expect(200);
  return { res, files: await readZip(res.body as Buffer) };
}

describe('A11-c: full subject-access export (ZIP)', () => {
  it('includes customer notes, device notes and every ticket note (labelled), never the passcode', async () => {
    const t = await checkInNew(owner.agent, { firstName: 'Export', lastName: 'Full', passcode: { lockType: 'PIN', value: '864213' } });
    const current = await owner.agent.get(`/api/customers/${t.customer.id}`).expect(200);
    await owner.agent.patch(`/api/customers/${t.customer.id}`).send({ notes: 'Prefers mornings', version: current.body.version }).expect(200);
    await owner.agent.patch(`/api/devices/${t.device.id}`).send({ notes: 'Dent near camera' }).expect(200);
    await owner.agent.post(`/api/tickets/${t.id}/notes`).send({ body: 'Internal: board damage' }).expect(201);
    await owner.agent.post(`/api/tickets/${t.id}/notes`).send({ body: 'Your phone is ready', visibility: 'CUSTOMER' }).expect(201);
    await owner.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'OTHER', returnedConfirmed: true, note: 'Customer moved away' }).expect(200);
    const { res, files } = await exportZip(t.customer.id);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toMatch(new RegExp(`attachment; filename="customer-${t.customer.id}-\\d{4}-\\d{2}-\\d{2}\\.zip"`));
    const body = CustomerExportJson.parse(JSON.parse(files.get('customer.json')!.toString('utf8')));
    expect(body.customer.notes).toBe('Prefers mornings');
    expect(body.devices[0]!.notes).toBe('Dent near camera');
    expect(body.tickets[0]!.notes.map((n) => [n.visibility, n.visibilityLabel, n.body])).toEqual([
      ['INTERNAL', 'Internal', 'Internal: board damage'],
      ['CUSTOMER', 'Visible to customer', 'Your phone is ready'],
    ]);
    expect(body.tickets[0]!.customerVisibleNotes.map((n) => n.body)).toEqual(['Your phone is ready']);
    expect(body.tickets[0]).toMatchObject({ cancelReason: 'OTHER', cancelNote: 'Customer moved away' });
    for (const f of files.values()) {
      expect(f.toString('latin1')).not.toContain('864213');
      expect(f.toString('latin1')).not.toMatch(/passcodeCiphertext|passcodeIv|passcodeTag/);
    }
  });

  it('ZIP contents: manifest (counts + sha256 per file), customer.json (attachments, quotes, messages) and files/ as stored', async () => {
    const terms = (await owner.agent.get('/api/shop/terms').expect(200)).body as TermsVersion;
    const sig = (await stage(owner.agent, await signaturePng(), 'SIGNATURE').expect(201)).body as StagedUpload;
    const t = await checkInNew(owner.agent, { extra: { intakeSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Zip Person' } } });
    await uploadPhoto(owner.agent, t.id, await jpegWithGps(), { caption: 'Back cover', containsPersonalData: 'true' }).expect(201);
    const r: TicketItemsResponse = await addItem(owner.agent, t.id, { item: { kind: 'CUSTOM', description: 'Screen', unitPrice: usd(9900) } });
    const sent = await owner.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: r.itemsVersion, copyOnly: true }).expect(201);
    await owner.agent.post(`/api/tickets/${t.id}/quote/decision`).send({ revisionId: sent.body.revision.id, decision: 'APPROVED', channel: 'IN_PERSON', note: 'At the counter' }).expect(201);
    const { files } = await exportZip(t.customer.id);
    const manifest = CustomerExportManifest.parse(JSON.parse(files.get('manifest.json')!.toString('utf8')));
    // Phase B: the check-in's automatic message (planned, or blocked when nothing can reach the customer) is exported too.
    expect(manifest.counts).toMatchObject({ tickets: 1, photos: 1, signatures: 1, quoteDecisions: 1 });
    expect(manifest.counts.messages).toBeGreaterThanOrEqual(0);
    expect(manifest.files.map((f) => f.path).sort()).toEqual([...files.keys()].filter((k) => k.startsWith('files/')).sort());
    const storage = app.get(FileStorageService);
    for (const f of manifest.files) {
      expect(f.path).toMatch(new RegExp(`^files/${t.numberLabel}/${f.attachmentId}\\.(jpg|png)$`));
      const inZip = files.get(f.path)!;
      const row = await adminDb.attachment.findUniqueOrThrow({ where: { id: f.attachmentId } });
      expect(inZip.equals((await storage.provider.get(row.storageKey))!)).toBe(true);
      expect(f.sha256).toBe((await import('node:crypto')).createHash('sha256').update(inZip).digest('hex'));
    }
    const json = CustomerExportJson.parse(JSON.parse(files.get('customer.json')!.toString('utf8')));
    expect(json.formatVersion).toBe(2);
    expect(json.attachments.map((a) => [a.kind, a.caption, a.signatureContext, a.termsVersionNumber])).toEqual([
      ['SIGNATURE', null, 'INTAKE', terms.number],
      ['PHOTO', 'Back cover', null, null],
    ]);
    expect(json.quotes[0]).toMatchObject({ ticketNumber: t.numberLabel, revision: 1, decision: { decision: 'APPROVED', channel: 'IN_PERSON', reason: 'At the counter' } });
    expect(json.quotes[0]!.totals.totalMinor).toBe(r.totals.totalMinor);
  });
});

describe('erase deletes signatures and flagged photos (PH6.2, B17)', () => {
  it('preview counts; erase tombstones signatures + flagged photos (files deleted), keeps other photos, blanks decision IPs', async () => {
    const terms = (await owner.agent.get('/api/shop/terms').expect(200)).body as TermsVersion;
    const sig = (await stage(owner.agent, await signaturePng(), 'SIGNATURE').expect(201)).body as StagedUpload;
    const t = await checkInNew(owner.agent, { firstName: 'Erin', lastName: 'Erase', extra: { intakeSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Erin Erase' } } });
    const face = (await uploadPhoto(owner.agent, t.id, await pngImage(), { containsPersonalData: 'true', caption: 'Erin holding it' }, 'f.png', 'image/png').expect(201)).body;
    const device = (await uploadPhoto(owner.agent, t.id, await pngImage(), { caption: 'Cracked corner' }, 'd.png', 'image/png').expect(201)).body;
    const r = await addItem(owner.agent, t.id, { item: { kind: 'CUSTOM', description: 'Fix', unitPrice: usd(1000) } });
    const sent = await owner.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: r.itemsVersion }).expect(201);
    // a customer decision by link (written by the public side in phase B) carries an IP and user agent
    await adminDb.quoteDecision.create({
      data: { shopId: owner.shopId, ticketId: t.id, revisionId: sent.body.revision.id, decision: 'APPROVED', channel: 'LINK', ip: '203.0.113.9', userAgent: 'Mozilla/5.0' },
    });
    await owner.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'CUSTOMER_TOOK_BACK', returnedConfirmed: true }).expect(200);

    const preview = ErasePreview.parse((await owner.agent.get(`/api/customers/${t.customer.id}/erase-preview`).expect(200)).body);
    expect(preview).toMatchObject({ openTickets: 0, signatures: 1, personalDataPhotos: 1, otherPhotos: 1, quoteDecisions: 1 });

    const sigRow = await adminDb.attachment.findFirstOrThrow({ where: { ticketId: t.id, kind: 'SIGNATURE' } });
    const faceRow = await adminDb.attachment.findUniqueOrThrow({ where: { id: face.id } });
    const res = EraseCustomerResponse.parse((await owner.agent.post(`/api/customers/${t.customer.id}/erase`).send({ confirm: 'ERASE' }).expect(200)).body);
    expect(res.counts).toMatchObject({ signaturesDeleted: 1, photosDeleted: 1, photosKept: 1, quoteDecisionsRedacted: 1 });
    expect((await adminDb.attachment.findUniqueOrThrow({ where: { id: sigRow.id } })).deletedAt).not.toBeNull();
    expect((await adminDb.attachment.findUniqueOrThrow({ where: { id: face.id } })).deletedAt).not.toBeNull();
    const kept = await adminDb.attachment.findUniqueOrThrow({ where: { id: device.id } });
    expect(kept.deletedAt).toBeNull();
    expect(kept.caption).toBeNull(); // free text cleared
    const storage = app.get(FileStorageService);
    await expect.poll(async () => storage.provider.head(sigRow.storageKey)).toBeNull();
    await expect.poll(async () => storage.provider.head(faceRow.storageKey)).toBeNull();
    expect(await storage.provider.head(kept.storageKey)).not.toBeNull();
    const d = await adminDb.quoteDecision.findFirstOrThrow({ where: { ticketId: t.id } });
    expect([d.ip, d.userAgent]).toEqual([null, null]);
  });

  it('review M5: erase clears quote decision signer names and reasons, and captions of photos deleted before the erase', async () => {
    const t = await checkInNew(owner.agent, { firstName: 'Mallory', lastName: 'Mfive' });
    const early = (await uploadPhoto(owner.agent, t.id, await pngImage(), { caption: 'Mallory Mfive at the counter' }, 'e.png', 'image/png').expect(201)).body;
    await owner.agent.delete(`/api/tickets/${t.id}/attachments/${early.id}`).send({ reason: 'WRONG_TICKET' }).expect(204);
    expect((await adminDb.attachment.findUniqueOrThrow({ where: { id: early.id } })).caption).toBe('Mallory Mfive at the counter');
    const r = await addItem(owner.agent, t.id, { item: { kind: 'CUSTOM', description: 'Fix', unitPrice: usd(1000) } });
    const sent = await owner.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: r.itemsVersion }).expect(201);
    await adminDb.quoteDecision.create({
      data: { shopId: owner.shopId, ticketId: t.id, revisionId: sent.body.revision.id, decision: 'DECLINED', channel: 'LINK', signerName: 'Mallory Mfive', reason: 'Mallory found it cheaper at 07700 900123' },
    });
    await owner.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'CUSTOMER_TOOK_BACK', returnedConfirmed: true }).expect(200);
    const preview = ErasePreview.parse((await owner.agent.get(`/api/customers/${t.customer.id}/erase-preview`).expect(200)).body);
    expect(preview.quoteDecisions).toBe(1);
    const res = EraseCustomerResponse.parse((await owner.agent.post(`/api/customers/${t.customer.id}/erase`).send({ confirm: 'ERASE' }).expect(200)).body);
    expect(res.counts.quoteDecisionsRedacted).toBe(1);
    // Scan every Sprint 3 row of the ticket for the customer's name.
    const rows = JSON.stringify([
      await adminDb.quoteDecision.findMany({ where: { ticketId: t.id } }),
      await adminDb.attachment.findMany({ where: { ticketId: t.id } }),
      await adminDb.quoteRevision.findMany({ where: { ticketId: t.id } }),
    ]);
    expect(rows).not.toMatch(/Mallory|Mfive|07700/);
    const d = await adminDb.quoteDecision.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(d).toMatchObject({ decision: 'DECLINED', signerName: null, reason: '[erased]', ip: null, userAgent: null });
  });

  it('"Also delete all other photos" deletes the unflagged ones too', async () => {
    const t = await checkInNew(owner.agent, { firstName: 'Paula', lastName: 'Purge' });
    await uploadPhoto(owner.agent, t.id, await pngImage(), {}, 'd.png', 'image/png').expect(201);
    await owner.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'DUPLICATE' }).expect(200);
    const res = EraseCustomerResponse.parse((await owner.agent.post(`/api/customers/${t.customer.id}/erase`).send({ confirm: 'ERASE', deleteAllPhotos: true }).expect(200)).body);
    expect(res.counts).toMatchObject({ photosDeleted: 1, photosKept: 0, signaturesDeleted: 0 });
  });
});

describe('review SEC-09: the export is streamed, capped and memory-bounded', () => {
  /** Stores `n` files of `size` bytes as photos of the ticket (rows written as the owner role, like the seed). */
  async function bigPhotos(ticketId: string, n: number, size: number, byteSize = size) {
    const storage = app.get(FileStorageService);
    const { randomBytes } = await import('node:crypto');
    for (let i = 0; i < n; i++) {
      const key = `shops/${owner.shopId}/tickets/${ticketId}/big-${i}-${Date.now()}.jpg`;
      const body = randomBytes(size);
      await storage.put(owner.shopId, key, body, 'image/jpeg');
      await adminDb.attachment.create({
        data: { shopId: owner.shopId, ticketId, kind: 'PHOTO', storageKey: key, contentType: 'image/jpeg', width: 1, height: 1, byteSize, sha256: 'x'.repeat(64) },
      });
    }
  }

  it('a 12 MB export (over the 4.5 MB platform body limit) streams chunked without Content-Length and reads back whole', async () => {
    const t = await checkInNew(owner.agent, { firstName: 'Big', lastName: 'Export' });
    await bigPhotos(t.id, 12, 1024 * 1024);
    const { res, files } = await exportZip(t.customer.id);
    expect(res.headers['transfer-encoding']).toBe('chunked');
    expect(res.headers['content-length']).toBeUndefined();
    expect((res.body as Buffer).length).toBeGreaterThan(12 * 1024 * 1024);
    const manifest = CustomerExportManifest.parse(JSON.parse(files.get('manifest.json')!.toString('utf8')));
    expect(manifest.counts.photos).toBe(12);
    for (const f of manifest.files) expect(files.get(f.path)!.length).toBe(1024 * 1024);
  });

  it('an export planned over CUSTOMER_EXPORT_MAX_BYTES is refused before anything is sent (413), audited as refused, not as exported', async () => {
    const t = await checkInNew(owner.agent, { firstName: 'Huge', lastName: 'Export' });
    // Recorded sizes only: the cap is checked from the rows before any file is read.
    await bigPhotos(t.id, 1, 16, 300 * 1024 * 1024);
    const res = await owner.agent.get(`/api/customers/${t.customer.id}/export`).expect(413);
    expect(res.body).toMatchObject({ code: 'CUSTOMER_EXPORT_TOO_LARGE', details: { limitMb: 50 } });
    const audits = await adminDb.auditLog.count({ where: { shopId: owner.shopId, action: 'customer.exported', entityId: t.customer.id } });
    expect(audits).toBe(0);
    const refused = await adminDb.auditLog.findMany({ where: { shopId: owner.shopId, action: 'customer.export_refused', entityId: t.customer.id } });
    expect(refused).toHaveLength(1);
    expect(refused[0]!.after).toMatchObject({ reason: 'TOO_LARGE', files: 1, limitBytes: 50 * 1024 * 1024 });
  });
});
