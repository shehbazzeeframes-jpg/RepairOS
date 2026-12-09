/**
 * Tenant isolation for the 12 Sprint 3 A tables (scoped client + RLS) and cross-shop 404 on every new route: shop A
 * can never read, change or reference shop B's services, parts, ticket lines, quote revisions/decisions,
 * attachments, staged uploads, storage clean-up rows, print settings, terms or counters.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { StagedUpload, TermsVersion } from '@repairos/contracts';
import { PrismaClient, tenantDb } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileStorageService } from '../src/files/storage.service';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { addItem, createPart, createService, pathOf, pngImage, shopTeam, type ShopTeam, signaturePng, stage, uploadPhoto, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let a: ShopTeam;
let b: ShopTeam;
const bData = {} as { serviceId: string; productId: string; ticketId: string; itemId: string; revisionId: string; attachmentId: string; stagedId: string; previewId: string; key: string };

beforeAll(async () => {
  app = await createTestApp({ uploadRateLimit: { max: 10_000, windowSeconds: 600 } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  a = await shopTeam(app, adminDb, 'US', 'Iso3 A');
  b = await shopTeam(app, adminDb, 'PK', 'Iso3 B');
  for (const [team, data] of [
    [a, null],
    [b, bData],
  ] as const) {
    const currency = team === a ? 'USD' : 'PKR';
    const part = await createPart(team.owner.agent, { name: 'Glass', sku: 'G-1', price: { amountMinor: 10000, currency } });
    const svc = await createService(team.owner.agent, { name: 'Screen', price: { amountMinor: 50000, currency }, parts: [{ productId: part.id }] });
    const terms = (await team.owner.agent.get('/api/shop/terms').expect(200)).body as TermsVersion;
    const sig = (await stage(team.owner.agent, await signaturePng(), 'SIGNATURE').expect(201)).body as StagedUpload;
    const t = await checkInNew(team.owner.agent, {
      phone: team === a ? undefined : '+923001234567',
      extra: { intakeSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'X' } },
    });
    const r = await addItem(team.owner.agent, t.id, { item: { kind: 'SERVICE', serviceId: svc.id } });
    const sent = await team.owner.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: r.itemsVersion }).expect(201);
    await team.owner.agent.post(`/api/tickets/${t.id}/quote/decision`).send({ revisionId: sent.body.revision.id, decision: 'APPROVED', channel: 'PHONE', note: 'yes' }).expect(201);
    const photo = (await uploadPhoto(team.owner.agent, t.id, await pngImage(), {}, 'p.png', 'image/png').expect(201)).body;
    const staged = (await stage(team.owner.agent, await pngImage(), 'TICKET_PHOTO').expect(201)).body as StagedUpload;
    await team.owner.agent.get('/api/shop/print-settings').expect(200);
    const prev = await team.owner.agent.post('/api/services/import/preview').attach('file', Buffer.from('name,price\nA,1\n'), { filename: 'x.csv', contentType: 'text/csv' }).expect(200);
    await team.owner.agent.delete(`/api/tickets/${t.id}/attachments/${photo.id}`).send({}).expect(204); // a storage_cleanup row (if any is left)
    const photo2 = (await uploadPhoto(team.owner.agent, t.id, await pngImage(), {}, 'p.png', 'image/png').expect(201)).body;
    // keep one clean-up row per shop for the table probes
    await adminDb.storageCleanup.create({ data: { shopId: team.owner.shopId, key: `shops/${team.owner.shopId}/probe.jpg`, reason: 'DELETE', notBefore: new Date(Date.now() + 86_400_000) } });
    if (data) {
      Object.assign(data, {
        serviceId: svc.id,
        productId: part.id,
        ticketId: t.id,
        itemId: r.items[0]!.id,
        revisionId: sent.body.revision.id,
        attachmentId: photo2.id,
        stagedId: staged.stagedId,
        previewId: prev.body.previewId,
        key: (await adminDb.attachment.findUniqueOrThrow({ where: { id: photo2.id } })).storageKey,
      });
    }
  }
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

const TABLES = [
  { model: 'service', table: 'services', update: '"updatedAt" = now()' },
  { model: 'servicePart', table: 'service_parts', update: '"position" = 9' },
  { model: 'product', table: 'products', update: '"updatedAt" = now()' },
  { model: 'ticketItem', table: 'ticket_items', update: '"updatedAt" = now()' },
  { model: 'quoteRevision', table: 'quote_revisions', update: '"state" = \'SUPERSEDED\'' },
  { model: 'quoteDecision', table: 'quote_decisions', update: '"ip" = NULL' },
  { model: 'attachment', table: 'attachments', update: '"caption" = \'x\'' },
  { model: 'stagedUpload', table: 'staged_uploads', update: '"caption" = \'x\'' },
  { model: 'storageCleanup', table: 'storage_cleanup', update: '"notBefore" = now()' },
  { model: 'shopPrintSettings', table: 'shop_print_settings', update: '"updatedAt" = now()' },
  { model: 'termsVersion', table: 'terms_versions', update: null },
  { model: 'shopCounter', table: 'shop_counters', update: '"value" = "value" + 1' },
] as const;

type Delegate = {
  findMany: (args?: unknown) => Promise<{ shopId: string }[]>;
  updateMany: (args: unknown) => Promise<{ count: number }>;
};

describe('scoped client (app role)', () => {
  for (const { model, table } of TABLES) {
    it(`${model}: shop A sees only its own rows and cannot change shop B rows`, async () => {
      const db = tenantDb(appDb, { shopId: a.owner.shopId, userId: a.owner.userId });
      const delegate = (db.client as unknown as Record<string, Delegate>)[model]!;
      const rows = await delegate.findMany();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.shopId === a.owner.shopId)).toBe(true);
      expect(await delegate.findMany({ where: { shopId: b.owner.shopId } })).toEqual([]);
      const [bRows] = await adminDb.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table}" WHERE "shopId" = $1`, b.owner.shopId);
      expect(bRows!.n).toBeGreaterThan(0);
    });
  }

  it('cross-shop creates and references are refused (scoped client + composite FKs)', async () => {
    const db = tenantDb(appDb, { shopId: a.owner.shopId, userId: a.owner.userId });
    await expect(db.client.service.create({ data: { shopId: b.owner.shopId, name: 'Evil', priceMinor: 1, searchText: 'evil' } })).rejects.toThrow(/another shop/);
    // a shop A line pointing at shop B's ticket/service violates the composite FKs (checked even though RLS hides B)
    await expect(
      db.tx((tx) =>
        tx.ticketItem.create({
          data: {
            shopId: a.owner.shopId,
            ticketId: bData.ticketId,
            position: 0,
            kind: 'SERVICE',
            serviceId: bData.serviceId,
            description: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            taxClass: 'SERVICES',
            rateMilliPct: 0,
            grossMinor: 1,
            netMinor: 1,
            taxMinor: 0,
            totalMinor: 1,
          },
        }),
      ),
    ).rejects.toThrow();
  });
});

describe('row-level security (raw SQL, app role)', () => {
  const inShopA = <T>(fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) =>
    appDb.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.shop_id', ${a.owner.shopId}, true)`;
      return fn(tx);
    });

  for (const { table, update } of TABLES) {
    it(`${table}: no rows without a shop context; shop A cannot read or write shop B's rows`, async () => {
      expect(await appDb.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}"`)).toEqual([]);
      expect(await inShopA((tx) => tx.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}" WHERE "shopId" = $1`, b.owner.shopId))).toEqual([]);
      if (update) expect(await inShopA((tx) => tx.$executeRawUnsafe(`UPDATE "${table}" SET ${update} WHERE "shopId" = $1`, b.owner.shopId))).toBe(0);
    });
  }

  it('append-only/immutable: terms versions and decisions (except ip/userAgent) cannot be changed by the app role', async () => {
    await expect(inShopA((tx) => tx.$executeRaw`UPDATE terms_versions SET "body" = 'x' WHERE "shopId" = ${a.owner.shopId}`)).rejects.toThrow(/permission denied/);
    await expect(inShopA((tx) => tx.$executeRaw`UPDATE quote_decisions SET "decision" = 'DECLINED' WHERE "shopId" = ${a.owner.shopId}`)).rejects.toThrow(/permission denied/);
    await expect(inShopA((tx) => tx.$executeRaw`DELETE FROM quote_revisions WHERE "shopId" = ${a.owner.shopId}`)).rejects.toThrow(/permission denied/);
  });
});

describe('routes: shop B ids are 404 for shop A', () => {
  it('services, parts, lines, quotes, attachments, staged uploads, print data, import previews', async () => {
    const ag = a.owner.agent;
    const t = bData.ticketId;
    const checks: [string, Promise<{ status: number }>][] = [
      ['GET service', ag.get(`/api/services/${bData.serviceId}`)],
      ['PATCH service', ag.patch(`/api/services/${bData.serviceId}`).send({ version: 1, name: 'x' })],
      ['archive service', ag.post(`/api/services/${bData.serviceId}/archive`)],
      ['GET product', ag.get(`/api/products/${bData.productId}`)],
      ['PATCH product', ag.patch(`/api/products/${bData.productId}`).send({ version: 1, name: 'x' })],
      ['GET items', ag.get(`/api/tickets/${t}/items`)],
      ['POST items', ag.post(`/api/tickets/${t}/items`).send({ itemsVersion: 1, item: { kind: 'CUSTOM', description: 'x', unitPrice: usd(1) } })],
      ['PATCH item', ag.patch(`/api/tickets/${t}/items/${bData.itemId}`).send({ itemsVersion: 1, quantity: 2 })],
      ['DELETE item', ag.delete(`/api/tickets/${t}/items/${bData.itemId}`).send({ itemsVersion: 1 })],
      ['revisions', ag.get(`/api/tickets/${t}/quote/revisions`)],
      ['send', ag.post(`/api/tickets/${t}/quote/send`).send({ itemsVersion: 1 })],
      ['decision', ag.post(`/api/tickets/${t}/quote/decision`).send({ revisionId: bData.revisionId, decision: 'APPROVED', channel: 'PHONE', note: 'yes' })],
      ['attachments', ag.get(`/api/tickets/${t}/attachments`)],
      ['upload', uploadPhoto(ag, t, Buffer.from('x'))],
      ['PATCH attachment', ag.patch(`/api/tickets/${t}/attachments/${bData.attachmentId}`).send({ caption: 'x' })],
      ['DELETE attachment', ag.delete(`/api/tickets/${t}/attachments/${bData.attachmentId}`).send({ reason: 'OTHER', note: 'x' })],
      ['DELETE staged', ag.delete(`/api/attachments/staged/${bData.stagedId}`)],
      ['print-data', ag.get(`/api/tickets/${t}/print-data?document=device_label`)],
      ['print-log', ag.post(`/api/tickets/${t}/print-log`).send({ document: 'device_label', format: 'LABEL_57x32' })],
      ['import commit', ag.post(`/api/services/import/${bData.previewId}/commit`)],
      ['ranking device', ag.get(`/api/services?deviceId=${(await adminDb.ticket.findUniqueOrThrow({ where: { id: t } })).deviceId}`)],
    ];
    for (const [name, p] of checks) {
      const r = await p;
      expect([name, r.status]).toEqual([name, [404, 410].includes(r.status) ? r.status : 404]);
    }
    // the import preview of shop B is simply not found in shop A's namespace (expired-looking)
    const storage = app.get(FileStorageService);
    await expect(storage.signedUrl(a.owner.shopId, bData.key)).rejects.toThrow(/another shop/);
    // and B's file bytes stay reachable only through B's signed URL
    const own = await storage.signedUrl(b.owner.shopId, bData.key);
    await ag.get(pathOf(own.url)).expect(200);
  });
});
