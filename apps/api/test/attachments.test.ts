/**
 * Sprint 3 §3 / §5 / PH4: photo uploads through processImage (magic bytes, polyglots, GPS stripped in the STORED
 * file, size limit, 20-per-ticket limit, rate limit), staged uploads (owner only, expiry), signed URLs (expiry,
 * tamper), delete rules (own ≤ 10 min, O/M later with a reason, signatures never), visibility timeline, check-in with
 * staged photos + intake signature (OPTIONAL/REQUIRED), pickup signature on Collect.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Attachment, AttachmentListResponse, StagedUpload, TicketDetail, TicketDetailSprint3, TimelineResponse, type TermsVersion } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { exifHasGps } from '@repairos/storage';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileStorageService } from '../src/files/storage.service';
import { IMAGE_PROCESSING_CONCURRENCY, imageProcessing, Semaphore, UploadLimiter } from '../src/files/upload-limits';
import { auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew, statuses, usPhone } from './s2';
import { jpegWithGps, pathOf, pngImage, shopTeam, type ShopTeam, signaturePng, stage, uploadPhoto } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let storage: FileStorageService;
let team: ShopTeam;
let terms: TermsVersion;

beforeAll(async () => {
  app = await createTestApp({ uploadRateLimit: { max: 10_000, windowSeconds: 600 } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  storage = app.get(FileStorageService);
  team = await shopTeam(app, adminDb, 'US', 'Photo Shop');
  terms = (await team.owner.agent.get('/api/shop/terms').expect(200)).body as TermsVersion;
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

describe('upload safety (PH4)', () => {
  it('stores a re-encoded JPEG + thumbnail with NO metadata (GPS gone from the stored bytes)', async () => {
    const t = await checkInNew(team.frontDesk.agent);
    const input = await jpegWithGps(800, 600);
    expect(exifHasGps((await sharp(input).metadata()).exif)).toBe(true);
    const res = await uploadPhoto(team.frontDesk.agent, t.id, input, { caption: 'Front', containsPersonalData: 'false' }).expect(201);
    const a = Attachment.parse(res.body);
    expect(a).toMatchObject({ kind: 'PHOTO', visibility: 'INTERNAL', contentType: 'image/jpeg', width: 800, height: 600, caption: 'Front' });
    const row = await adminDb.attachment.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.storageKey).toMatch(new RegExp(`^shops/${team.owner.shopId}/tickets/${t.id}/[0-9a-f-]{36}\\.jpg$`));
    const stored = (await storage.provider.get(row.storageKey))!;
    const meta = await sharp(stored).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.exif).toBeUndefined();
    expect(stored.includes(Buffer.from('TestCam'))).toBe(false);
    const thumb = await sharp((await storage.provider.get(row.thumbKey!))!).metadata();
    expect(Math.max(thumb.width!, thumb.height!)).toBeLessThanOrEqual(400);
    // no orphan guard left behind for recorded files
    expect(await adminDb.storageCleanup.count({ where: { key: row.storageKey } })).toBe(0);
  });

  it('sniffs magic bytes: an HTML "jpeg" is 415, a JPEG header with a PNG/HTML body is 422, SVG is 415', async () => {
    const t = await checkInNew(team.frontDesk.agent);
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const r1 = await uploadPhoto(team.frontDesk.agent, t.id, html);
    expect([r1.status, r1.body.code]).toEqual([415, 'UNSUPPORTED_FILE_TYPE']);
    const polyglot = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), await pngImage()]);
    const r2 = await uploadPhoto(team.frontDesk.agent, t.id, polyglot);
    expect([r2.status, r2.body.code]).toEqual([422, 'IMAGE_UNREADABLE']);
    const fakeJpegHtml = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), html]);
    expect((await uploadPhoto(team.frontDesk.agent, t.id, fakeJpegHtml)).body.code).toBe('IMAGE_UNREADABLE');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect((await uploadPhoto(team.frontDesk.agent, t.id, svg, {}, 'x.svg', 'image/svg+xml')).status).toBe(415);
    // a real PNG under a .jpg name is accepted and re-encoded as JPEG (the declared type is never trusted)
    const png = await uploadPhoto(team.frontDesk.agent, t.id, await pngImage(), {}, 'looks.jpg', 'image/jpeg').expect(201);
    expect(png.body.contentType).toBe('image/jpeg');
    expect(await adminDb.attachment.count({ where: { ticketId: t.id } })).toBe(1);
  });

  it('413 FILE_TOO_LARGE over 15 MB; 422 for a decompression bomb (> 50 MP)', async () => {
    const t = await checkInNew(team.frontDesk.agent);
    const big = Buffer.concat([await jpegWithGps(), Buffer.alloc(15 * 1024 * 1024 + 10)]);
    const r = await uploadPhoto(team.frontDesk.agent, t.id, big);
    expect([r.status, r.body.code]).toEqual([413, 'FILE_TOO_LARGE']);
    const bomb = await sharp({ create: { width: 8000, height: 7000, channels: 3, background: '#fff' } }).png({ compressionLevel: 9 }).toBuffer();
    const b = await uploadPhoto(team.frontDesk.agent, t.id, bomb, {}, 'b.png', 'image/png');
    expect([b.status, b.body.code]).toEqual([422, 'IMAGE_UNREADABLE']);
  });

  it('20 photos per ticket (409 ATTACHMENT_LIMIT_REACHED), closed tickets still accept photos', async () => {
    const t = await checkInNew(team.frontDesk.agent);
    const img = await pngImage(20, 20);
    for (let i = 0; i < 20; i++) await uploadPhoto(team.frontDesk.agent, t.id, img, {}, 'p.png', 'image/png').expect(201);
    const over = await uploadPhoto(team.frontDesk.agent, t.id, img, {}, 'p.png', 'image/png');
    expect([over.status, over.body.code]).toEqual([409, 'ATTACHMENT_LIMIT_REACHED']);
    const list = AttachmentListResponse.parse((await team.tech.agent.get(`/api/tickets/${t.id}/attachments`).expect(200)).body);
    expect(list).toMatchObject({ photoCount: 20, photoLimit: 20 });
    // one batched timeline event for the uploader ("added 20 photos")
    const tl = TimelineResponse.parse((await team.tech.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    const added = tl.items.filter((i) => i.type === 'attachment_added');
    expect(added).toHaveLength(1);
    expect(added[0]!.data).toMatchObject({ count: 20 });
    const closed = await checkInNew(team.frontDesk.agent);
    await team.owner.agent.post(`/api/tickets/${closed.id}/cancel`).send({ reason: 'DUPLICATE' }).expect(200);
    await uploadPhoto(team.tech.agent, closed.id, img, {}, 'p.png', 'image/png').expect(201);
  });

  it('per-user upload rate limit → 429 RATE_LIMITED', async () => {
    const limited = await createTestApp({ uploadRateLimit: { max: 2, windowSeconds: 600 } });
    try {
      const shop = await shopTeam(limited, adminDb, 'US', 'Rate Shop');
      const t = await checkInNew(shop.owner.agent);
      const img = await pngImage(10, 10);
      await uploadPhoto(shop.owner.agent, t.id, img, {}, 'p.png', 'image/png').expect(201);
      await uploadPhoto(shop.owner.agent, t.id, img, {}, 'p.png', 'image/png').expect(201);
      const r = await uploadPhoto(shop.owner.agent, t.id, img, {}, 'p.png', 'image/png');
      expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
    } finally {
      await limited.close();
    }
  });
});

describe('upload resource limits (review M7)', () => {
  it('the per-user rate limit rejects BEFORE the body is read: an over-limit 20 MB upload is 429, not 413', async () => {
    const limited = await createTestApp({ uploadRateLimit: { max: 1, windowSeconds: 600 } });
    try {
      const shop = await shopTeam(limited, adminDb, 'US', 'Early Shop');
      const t = await checkInNew(shop.owner.agent);
      await uploadPhoto(shop.owner.agent, t.id, await pngImage(10, 10), {}, 'p.png', 'image/png').expect(201);
      const big = Buffer.alloc(20 * 1024 * 1024, 1);
      const r = await uploadPhoto(shop.owner.agent, t.id, big, {}, 'p.png', 'image/png');
      expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
      // Staged uploads and signatures share the limit.
      expect((await stage(shop.owner.agent, await pngImage(10, 10), 'TICKET_PHOTO')).status).toBe(429);
    } finally {
      await limited.close();
    }
  });

  it('per-user in-flight limit: a third concurrent upload is refused before its body is read; slots are released', async () => {
    const t = await checkInNew(team.owner.agent);
    const limiter = app.get(UploadLimiter);
    const held = [await limiter.acquire(team.owner.userId), await limiter.acquire(team.owner.userId)];
    try {
      const r = await uploadPhoto(team.owner.agent, t.id, Buffer.alloc(20 * 1024 * 1024, 1), {}, 'p.png', 'image/png');
      expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
      // Another user is not affected.
      await uploadPhoto(team.manager.agent, t.id, await pngImage(10, 10), {}, 'p.png', 'image/png').expect(201);
    } finally {
      for (const release of held) release();
    }
    await uploadPhoto(team.owner.agent, t.id, await pngImage(10, 10), {}, 'p.png', 'image/png').expect(201);
    // Finished (and failed) uploads give their slot back.
    await uploadPhoto(team.owner.agent, t.id, Buffer.from('not an image'), {}, 'p.png', 'image/png').expect(415);
    expect(limiter.inFlightFor(team.owner.userId)).toBe(0);
  });

  it('image processing is capped process-wide (2 at once); parallel uploads all succeed', async () => {
    imageProcessing.peak = 0;
    const tickets = await Promise.all([0, 1, 2].map(() => checkInNew(team.owner.agent)));
    const members = [team.owner, team.manager, team.frontDesk];
    const img = await jpegWithGps(1600, 1200);
    const results = await Promise.all(members.flatMap((m, i) => [0, 1].map(() => uploadPhoto(m.agent, tickets[i]!.id, img))));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 201]);
    expect(imageProcessing.peak).toBeLessThanOrEqual(IMAGE_PROCESSING_CONCURRENCY);
    expect(imageProcessing.running).toBe(0);
  });

  it('Semaphore: at most `max` tasks run, the rest wait; a full queue → 503', async () => {
    const sem = new Semaphore(2, 2);
    let running = 0;
    let peak = 0;
    const gates: (() => void)[] = [];
    const task = () =>
      sem.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise<void>((r) => gates.push(r));
        running--;
      });
    const all = [task(), task(), task(), task()];
    await new Promise((r) => setTimeout(r, 10));
    expect([sem.running, sem.queued, gates.length]).toEqual([2, 2, 2]);
    await expect(task()).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    while (gates.length || sem.queued) {
      gates.shift()?.();
      await new Promise((r) => setTimeout(r, 5));
    }
    await Promise.all(all);
    expect(peak).toBe(2);
    expect(sem.running).toBe(0);
  });
});

describe('signed URLs (PH4.5)', () => {
  it('serve the stored file with nosniff; tampered or expired links are 403; keys of another shop are never signed', async () => {
    const t = await checkInNew(team.frontDesk.agent);
    const a = Attachment.parse((await uploadPhoto(team.frontDesk.agent, t.id, await jpegWithGps()).expect(201)).body);
    expect(Date.parse(a.full.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
    const ok = await team.frontDesk.agent.get(pathOf(a.full.url)).expect(200);
    expect(ok.headers['content-type']).toBe('image/jpeg');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.headers['content-disposition']).toBe('inline');
    const tampered = pathOf(a.full.url).replace(/sig=[^&]+/, 'sig=AAAA');
    expect((await team.frontDesk.agent.get(tampered)).status).toBe(403);
    const otherKey = pathOf(a.full.url).replace(t.id, 'someotherticket');
    expect((await team.frontDesk.agent.get(otherKey)).status).toBe(403);
    const expired = await storage.provider.createDownloadUrl({ key: (await adminDb.attachment.findUniqueOrThrow({ where: { id: a.id } })).storageKey, expiresInSeconds: 1 });
    await new Promise((r) => setTimeout(r, 2100));
    expect((await team.frontDesk.agent.get(pathOf(expired.url))).body.message).toBe('This link has expired');
    await expect(storage.signedUrl('another-shop', `shops/${team.owner.shopId}/x.jpg`)).rejects.toThrow(/another shop/);
  });
});

describe('edit and delete rules (PH3, B36)', () => {
  it('visibility change is on the timeline; uploader deletes own photo ≤ 10 min; later only O/M with a reason', async () => {
    const t = await checkInNew(team.frontDesk.agent);
    const a = Attachment.parse((await uploadPhoto(team.frontDesk.agent, t.id, await pngImage(), {}, 'a.png', 'image/png').expect(201)).body);
    expect(a.canDelete).toBe(true);
    await team.tech.agent.patch(`/api/tickets/${t.id}/attachments/${a.id}`).send({ visibility: 'CUSTOMER', containsPersonalData: true }).expect(200);
    const tl = TimelineResponse.parse((await team.tech.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    expect(tl.items.find((i) => i.type === 'attachment_visibility_changed')!.data).toMatchObject({ from: 'INTERNAL', to: 'CUSTOMER' });
    // someone else (tech) cannot delete it
    expect((await team.tech.agent.delete(`/api/tickets/${t.id}/attachments/${a.id}`).send({})).status).toBe(403);
    // after 10 minutes the uploader can't either
    await adminDb.attachment.update({ where: { id: a.id }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    const late = await team.frontDesk.agent.delete(`/api/tickets/${t.id}/attachments/${a.id}`).send({});
    expect(late.body.code).toBe('ATTACHMENT_DELETE_WINDOW_PASSED');
    expect((await team.manager.agent.delete(`/api/tickets/${t.id}/attachments/${a.id}`).send({})).status).toBe(400); // reason needed
    await team.manager.agent.delete(`/api/tickets/${t.id}/attachments/${a.id}`).send({ reason: 'PERSONAL_DATA' }).expect(204);
    const row = await adminDb.attachment.findUniqueOrThrow({ where: { id: a.id } });
    expect(row).toMatchObject({ deleteReason: 'PERSONAL_DATA', deletedByUserId: team.manager.userId });
    expect(row.deletedAt).not.toBeNull();
    // files deleted after commit
    await expect.poll(async () => storage.provider.head(row.storageKey)).toBeNull();
    const audit = (await auditOf(adminDb, team.owner.shopId, 'attachment.deleted')).find((e) => e.entityId === a.id)!;
    expect(audit.after).toEqual({ ticketId: t.id, kind: 'PHOTO', reason: 'PERSONAL_DATA' });
    const own = Attachment.parse((await uploadPhoto(team.frontDesk.agent, t.id, await pngImage(), {}, 'a.png', 'image/png').expect(201)).body);
    await team.frontDesk.agent.delete(`/api/tickets/${t.id}/attachments/${own.id}`).send({}).expect(204);
  });
});

describe('staged uploads, signatures and check-in (R3, SG1, SG2)', () => {
  it('a staged upload claimed by another user is refused (404) and nothing is created; expired → 410', async () => {
    const photo = StagedUpload.parse((await stage(team.frontDesk.agent, await jpegWithGps(), 'TICKET_PHOTO').expect(201)).body);
    const body = (ids: string[]) => ({
      newCustomer: { firstName: 'Sta', lastName: 'Ged', phones: [{ number: usPhone() }] },
      newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13' },
      issues: [{ code: 'SCREEN_CRACKED' }],
      stagedAttachmentIds: ids,
    });
    const other = await team.owner.agent.post('/api/tickets').send(body([photo.stagedId]));
    expect(other.status).toBe(404);
    expect(await adminDb.customer.count({ where: { shopId: team.owner.shopId, firstName: 'Sta' } })).toBe(0);
    const expired = StagedUpload.parse((await stage(team.frontDesk.agent, await pngImage(), 'TICKET_PHOTO').expect(201)).body);
    await adminDb.stagedUpload.update({ where: { id: expired.stagedId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await team.frontDesk.agent.post('/api/tickets').send(body([expired.stagedId]))).body.code).toBe('UPLOAD_EXPIRED');
    const t = (await team.frontDesk.agent.post('/api/tickets').send(body([photo.stagedId])).expect(201)).body as TicketDetail;
    expect(t.photoCount).toBe(1);
    expect(await adminDb.stagedUpload.count({ where: { id: photo.stagedId } })).toBe(0);
  });

  it('check-in with an intake signature (terms version stored); REQUIRED blocks check-in without one', async () => {
    const sig = StagedUpload.parse((await stage(team.frontDesk.agent, await signaturePng(), 'SIGNATURE').expect(201)).body);
    const t = TicketDetailSprint3.parse(await checkInNew(team.frontDesk.agent, { extra: { intakeSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Ana Lopez' } } }));
    expect(t.signatures).toEqual([{ attachmentId: expect.any(String), context: 'INTAKE', signerName: 'Ana Lopez', termsVersionNumber: terms.number, createdAt: expect.any(String) }]);
    const tl = TimelineResponse.parse((await team.frontDesk.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    expect(tl.items.find((i) => i.type === 'signature_captured')!.data).toMatchObject({ context: 'INTAKE', termsVersionNumber: terms.number });
    // signatures can't be deleted (only by erase)
    const del = await team.owner.agent.delete(`/api/tickets/${t.id}/attachments/${t.signatures[0]!.attachmentId}`).send({ reason: 'OTHER', note: 'x' });
    expect(del.body.code).toBe('ATTACHMENT_NOT_DELETABLE');
    // one intake signature per ticket
    const again = await team.frontDesk.agent
      .post(`/api/tickets/${t.id}/signatures`)
      .attach('file', await signaturePng(), { filename: 's.png', contentType: 'image/png' })
      .field('context', 'INTAKE')
      .field('termsVersionId', terms.id)
      .field('signerName', 'Ana');
    expect(again.body.code).toBe('SIGNATURE_EXISTS');

    await team.owner.agent.patch('/api/shop/quote-settings').send({ intakeSignature: 'REQUIRED' }).expect(200);
    try {
      const r = await team.frontDesk.agent.post('/api/tickets').send({
        newCustomer: { firstName: 'No', lastName: 'Sig', phones: [{ number: usPhone() }] },
        newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13' },
        issues: [{ code: 'BATTERY' }],
      });
      expect([r.status, r.body.code]).toEqual([400, 'SIGNATURE_REQUIRED']);
    } finally {
      await team.owner.agent.patch('/api/shop/quote-settings').send({ intakeSignature: 'OPTIONAL' }).expect(200);
    }
  });

  it('signature validation: blank pad (< 2% ink) or too large is 400; a JPEG is 415', async () => {
    const blank = await stage(team.frontDesk.agent, await signaturePng(600, 200, 0.005), 'SIGNATURE');
    expect(blank.status).toBe(400);
    const wide = await stage(team.frontDesk.agent, await signaturePng(1300, 200), 'SIGNATURE');
    expect(wide.status).toBe(400);
    const jpeg = await team.frontDesk.agent.post('/api/attachments/staged').attach('file', await jpegWithGps(), { filename: 's.png', contentType: 'image/png' }).field('purpose', 'SIGNATURE');
    expect(jpeg.status).toBe(415);
  });

  it('pickup signature on Collect (tickets.cancel), REQUIRED blocks Collect; technicians cannot collect', async () => {
    const st = await statuses(team.owner.agent);
    const t = await checkInNew(team.frontDesk.agent);
    await team.frontDesk.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['Ready for pickup']!.id }).expect(200);
    await team.owner.agent.patch('/api/shop/quote-settings').send({ pickupSignature: 'REQUIRED' }).expect(200);
    try {
      const none = await team.frontDesk.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st.Collected!.id });
      expect(none.body.code).toBe('SIGNATURE_REQUIRED');
      const sig = StagedUpload.parse((await stage(team.frontDesk.agent, await signaturePng(), 'SIGNATURE').expect(201)).body);
      expect((await team.tech.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st.Collected!.id, pickupSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Ana' } })).status).toBe(403);
      const done = TicketDetailSprint3.parse(
        (await team.frontDesk.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st.Collected!.id, pickupSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Ana' } }).expect(200)).body,
      );
      expect(done.status.systemRole).toBe('COLLECTED');
      expect(done.signatures.map((s) => s.context)).toEqual(['PICKUP']);
    } finally {
      await team.owner.agent.patch('/api/shop/quote-settings').send({ pickupSignature: 'OFF' }).expect(200);
    }
  });

  it('staged uploads are owner-only (delete by another user → 404) and photo upload needs tickets.edit or a fresh own check-in', async () => {
    const s = StagedUpload.parse((await stage(team.frontDesk.agent, await pngImage(), 'TICKET_PHOTO').expect(201)).body);
    expect((await team.owner.agent.delete(`/api/attachments/staged/${s.stagedId}`)).status).toBe(404);
    await team.frontDesk.agent.delete(`/api/attachments/staged/${s.stagedId}`).expect(204);
    const usage = (await team.owner.agent.get('/api/shop/storage-usage').expect(200)).body;
    expect(usage).toMatchObject({ softCapBytes: 5 * 1024 ** 3, overSoftCap: false });
    expect(usage.bytesUsed).toBeGreaterThan(0);
  });
});
