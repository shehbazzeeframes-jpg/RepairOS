/**
 * Sprint 3 §4: print data (receipt: no passcode, last-4 identifiers, quote lines = the stored lines, signature;
 * label: first name + last initial), print log copy numbers, Receipts & printing settings (tax IDs per country,
 * version), logo (re-encoded PNG, SVG refused), terms versions (immutable, sample v1), preview, check-in context.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  CheckInContext,
  DeviceLabelData,
  IntakeReceiptData,
  PrintSettings,
  StagedUpload,
  TermsVersion,
  TermsVersionListResponse,
  TimelineResponse,
} from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileStorageService } from '../src/files/storage.service';
import { auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { addItem, items, pngImage, shopTeam, type ShopTeam, signaturePng, stage, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;

beforeAll(async () => {
  app = await createTestApp({ uploadRateLimit: { max: 10_000, windowSeconds: 600 } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  team = await shopTeam(app, adminDb, 'US', 'Print Shop');
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

describe('print data (PR1, PR2, B20)', () => {
  it('intake receipt: shop, ticket, device last 4, lock summary (never the passcode), quote lines and totals, signature', async () => {
    const terms = TermsVersion.parse((await team.frontDesk.agent.get('/api/shop/terms').expect(200)).body);
    const sig = StagedUpload.parse((await stage(team.frontDesk.agent, await signaturePng(), 'SIGNATURE').expect(201)).body);
    const t = await checkInNew(team.frontDesk.agent, {
      firstName: 'Ali',
      lastName: 'Khan',
      imei: '356938035643809',
      passcode: { lockType: 'PIN', value: '482913' },
      extra: { intakeSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Ali Khan' }, accessories: ['CASE', 'OTHER'], accessoriesOther: 'Stylus pen' },
    });
    await addItem(team.frontDesk.agent, t.id, { item: { kind: 'CUSTOM', description: 'Screen', unitPrice: usd(12999) } });
    const res = await team.tech.agent.get(`/api/tickets/${t.id}/print-data?document=intake_receipt`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const r = IntakeReceiptData.parse(res.body);
    expect(r.title).toBe('Repair intake receipt – not a tax invoice');
    expect(r.ticket).toMatchObject({ numberLabel: t.numberLabel, barcodeValue: t.numberLabel, staffFirstName: 'Frank' });
    expect(r.device).toMatchObject({ identifierLast4: '…3809', identifierKind: 'IMEI', lockSummary: 'PIN given' });
    expect(r.accessories).toEqual(['Case', 'Stylus pen']);
    expect(JSON.stringify(res.body)).not.toContain('482913');
    expect(JSON.stringify(res.body)).not.toContain('356938035643809');
    const lines = await items(team.tech.agent, t.id);
    expect(r.quote.source).toBe('lines');
    expect(r.quote.totals).toEqual(lines.totals);
    expect(r.quote.lines.map((l) => l.totalMinor)).toEqual(lines.items.map((l) => l.totalMinor));
    expect(r.terms).toMatchObject({ id: terms.id, number: terms.number });
    expect(r.signature).toMatchObject({ signerName: 'Ali Khan', termsVersionNumber: terms.number });
    // Phase B provides the public link: the receipt QR points at /s/{token}?v=p.
    expect(r.statusUrl).toMatch(/^http:\/\/localhost:3000\/s\/[A-Za-z0-9_-]{22}\?v=p$/);
    expect(r.settings.paperSize).toBe('LETTER');
  });

  it('device label: first name + last initial, brand model, no phone; erased customer → "Erased customer"', async () => {
    const t = await checkInNew(team.frontDesk.agent, { firstName: 'Ali', lastName: 'Khan', phone: '+12122223456' });
    const l = DeviceLabelData.parse((await team.tech.agent.get(`/api/tickets/${t.id}/print-data?document=device_label`).expect(200)).body);
    expect(l).toMatchObject({ customerShortName: 'Ali K.', deviceLabel: 'Apple iPhone 13', labelSize: '57x32' });
    expect(JSON.stringify(l)).not.toMatch(/2122223456|Khan/);
    await team.owner.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'DUPLICATE' }).expect(200);
    await team.owner.agent.post(`/api/customers/${t.customer.id}/erase`).send({ confirm: 'ERASE' }).expect(200);
    const erased = DeviceLabelData.parse((await team.owner.agent.get(`/api/tickets/${t.id}/print-data?document=device_label`).expect(200)).body);
    expect(erased.customerShortName).toBe('Erased customer');
    const receipt = IntakeReceiptData.parse((await team.owner.agent.get(`/api/tickets/${t.id}/print-data?document=intake_receipt`).expect(200)).body);
    expect(receipt.customer).toEqual({ displayName: 'Erased customer', primaryPhone: null, erased: true });
  });

  it('print log: copy 1 then reprints count up per document; format must fit the document', async () => {
    const t = await checkInNew(team.frontDesk.agent);
    expect((await team.tech.agent.post(`/api/tickets/${t.id}/print-log`).send({ document: 'intake_receipt', format: 'THERMAL_80' }).expect(201)).body.copy).toBe(1);
    expect((await team.tech.agent.post(`/api/tickets/${t.id}/print-log`).send({ document: 'intake_receipt', format: 'LETTER' }).expect(201)).body.copy).toBe(2);
    expect((await team.tech.agent.post(`/api/tickets/${t.id}/print-log`).send({ document: 'device_label', format: 'LABEL_57x32', copies: 2 }).expect(201)).body.copy).toBe(1);
    expect((await team.tech.agent.post(`/api/tickets/${t.id}/print-log`).send({ document: 'device_label', format: 'A4' })).status).toBe(400);
    const tl = TimelineResponse.parse((await team.tech.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    expect(tl.items.filter((i) => i.type === 'printed').map((i) => i.data)).toEqual([
      { document: 'intake_receipt', format: 'THERMAL_80', copy: 1, copies: 1 },
      { document: 'intake_receipt', format: 'LETTER', copy: 2, copies: 1 },
      { document: 'device_label', format: 'LABEL_57x32', copy: 1, copies: 2 },
    ]);
  });
});

describe('Receipts & printing settings, logo, terms (PR4)', () => {
  it('defaults per country, PATCH with version, tax IDs validated per country, audited', async () => {
    const s = PrintSettings.parse((await team.owner.agent.get('/api/shop/print-settings').expect(200)).body);
    expect(s).toMatchObject({ paperSize: 'LETTER', defaultReceiptFormat: 'THERMAL_80', labelSize: '57x32', afterCheckIn: 'NONE', showQrCode: true, logo: null });
    expect(s.terms).toMatchObject({ number: 1, isSample: true });
    expect((await team.owner.agent.patch('/api/shop/print-settings').send({ version: s.version, vatNumber: 'GB123456789' })).status).toBe(400);
    const up = PrintSettings.parse((await team.owner.agent.patch('/api/shop/print-settings').send({ version: s.version, receiptFooter: 'Thanks!', labelSize: '51x25' }).expect(200)).body);
    expect(up).toMatchObject({ receiptFooter: 'Thanks!', labelSize: '51x25', version: s.version + 1 });
    expect((await team.owner.agent.patch('/api/shop/print-settings').send({ version: s.version, showQrCode: false })).body.code).toBe('STALE_RECORD');
    expect((await team.frontDesk.agent.patch('/api/shop/print-settings').send({ version: up.version, showQrCode: false })).status).toBe(403);
    expect((await auditOf(adminDb, team.owner.shopId, 'shop.print_settings_updated')).at(-1)!.after).toEqual({ receiptFooter: 'Thanks!', labelSize: '51x25' });

    const gb = await shopTeam(app, adminDb, 'GB', 'UK Print');
    const g = PrintSettings.parse((await gb.owner.agent.get('/api/shop/print-settings').expect(200)).body);
    expect(g.paperSize).toBe('A4');
    const vat = PrintSettings.parse((await gb.owner.agent.patch('/api/shop/print-settings').send({ version: g.version, vatNumber: 'gb 123 4567 89' }).expect(200)).body);
    expect(vat.vatNumber).toBe('GB123456789');
    const pk = await shopTeam(app, adminDb, 'PK', 'PK Print');
    const p = PrintSettings.parse((await pk.owner.agent.get('/api/shop/print-settings').expect(200)).body);
    const ids = PrintSettings.parse((await pk.owner.agent.patch('/api/shop/print-settings').send({ version: p.version, ntn: '1234567-8', strn: '12-34-5678-901-23' }).expect(200)).body);
    expect([ids.ntn, ids.strn]).toEqual(['1234567-8', '1234567890123']);
  });

  it('logo: re-encoded PNG ≤ 1024 px, replaces the previous one, SVG refused, delete; audited', async () => {
    const big = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#123456' } }).jpeg().toBuffer();
    const s = PrintSettings.parse((await team.owner.agent.post('/api/shop/logo').attach('file', big, { filename: 'l.jpg', contentType: 'image/jpeg' }).expect(200)).body);
    expect(s.logo).not.toBeNull();
    const row = await adminDb.attachment.findUniqueOrThrow({ where: { id: s.logoAttachmentId! } });
    expect(row).toMatchObject({ kind: 'LOGO', ticketId: null, contentType: 'image/png', width: 1024, height: 512 });
    const stored = await app.get(FileStorageService).provider.get(row.storageKey);
    expect((await sharp(stored!).metadata()).format).toBe('png');
    const svg = await team.owner.agent.post('/api/shop/logo').attach('file', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), { filename: 'l.svg', contentType: 'image/svg+xml' });
    expect([svg.status, svg.body.code]).toEqual([415, 'UNSUPPORTED_FILE_TYPE']);
    const s2 = PrintSettings.parse((await team.owner.agent.post('/api/shop/logo').attach('file', await pngImage(), { filename: 'l.png', contentType: 'image/png' }).expect(200)).body);
    expect((await adminDb.attachment.findUniqueOrThrow({ where: { id: row.id } })).deletedAt).not.toBeNull();
    expect(s2.logoAttachmentId).not.toBe(row.id);
    const del = PrintSettings.parse((await team.owner.agent.delete('/api/shop/logo').expect(200)).body);
    expect(del.logo).toBeNull();
    expect((await auditOf(adminDb, team.owner.shopId, 'shop.logo_updated')).length).toBe(3);
    expect((await team.manager.agent.post('/api/shop/logo').attach('file', await pngImage(), { filename: 'l.png', contentType: 'image/png' })).status).toBe(200);
    expect((await team.frontDesk.agent.post('/api/shop/logo').attach('file', await pngImage(), { filename: 'l.png', contentType: 'image/png' })).status).toBe(403);
  });

  it('terms: sample v1, publishing creates immutable versions (same text → same version), audited by number only', async () => {
    const v1 = TermsVersion.parse((await team.frontDesk.agent.get('/api/shop/terms').expect(200)).body);
    expect(v1).toMatchObject({ number: 1, isSample: true, createdBy: null });
    expect(v1.body).toContain('Print Shop');
    const v2 = await team.owner.agent.post('/api/shop/terms').send({ body: 'Our terms v2' }).expect(201);
    expect(v2.body).toMatchObject({ number: 2, isSample: false });
    expect((await team.owner.agent.post('/api/shop/terms').send({ body: 'Our terms v2' }).expect(200)).body.id).toBe(v2.body.id);
    const list = TermsVersionListResponse.parse((await team.owner.agent.get('/api/shop/terms/versions').expect(200)).body);
    expect(list.items.map((x) => x.number)).toEqual([2, 1]);
    expect((await auditOf(adminDb, team.owner.shopId, 'terms.published')).at(-1)!.after).toEqual({ termsVersionId: v2.body.id, number: 2 });
    expect((await team.frontDesk.agent.post('/api/shop/terms').send({ body: 'x' })).status).toBe(403);
    // immutable at the database level
    await expect(
      app
        .get((await import('../src/prisma/prisma.service')).PrismaService)
        .forShop({ shopId: team.owner.shopId })
        .tx((tx) => tx.$executeRaw`UPDATE "terms_versions" SET "body" = 'x' WHERE "id" = ${v1.id}`),
    ).rejects.toThrow(/permission denied/);
  });

  it('check-in context and preview carry the Sprint 3 fields', async () => {
    const ctx = CheckInContext.parse((await team.frontDesk.agent.get('/api/tickets/check-in-context').expect(200)).body);
    expect(ctx).toMatchObject({ intakeSignature: 'OPTIONAL', afterCheckInPrint: 'NONE', priceListEmpty: true });
    expect(ctx.currentTerms?.number).toBeGreaterThanOrEqual(1);
    const prev = await team.owner.agent.get('/api/shop/print-preview?document=device_label').expect(200);
    expect(prev.body.document).toBe('device_label');
    expect((await team.frontDesk.agent.get('/api/shop/print-preview?document=device_label')).status).toBe(403);
  });
});
