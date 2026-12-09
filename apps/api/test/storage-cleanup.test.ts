/**
 * Sprint 3 A daily storage clean-up as the worker runs it (app role, no shop context, SECURITY DEFINER functions):
 * expired staged uploads become due clean-up rows (their files deleted), orphan guards are due only after 24 h,
 * finished rows disappear; nothing happens to files of live attachments.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { StagedUpload } from '@repairos/contracts';
import { dueStorageCleanup, finishStorageCleanup, PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processStorageJob } from '../../worker/src/storage-jobs';
import { FileStorageService } from '../src/files/storage.service';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { pngImage, stage, uploadPhoto } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let owner: OwnerWithShop;

beforeAll(async () => {
  app = await createTestApp({ uploadRateLimit: { max: 10_000, windowSeconds: 600 } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  owner = await ownerWithShop(app, { shopName: 'Cleanup Shop' });
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

describe('daily storage clean-up', () => {
  it('purges expired staged uploads and due orphans; keeps live files and young guards', async () => {
    const storage = app.get(FileStorageService);
    const s = (await stage(owner.agent, await pngImage(), 'TICKET_PHOTO').expect(201)).body as StagedUpload;
    const staged = await adminDb.stagedUpload.findUniqueOrThrow({ where: { id: s.stagedId } });
    await adminDb.stagedUpload.update({ where: { id: s.stagedId }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    // an orphan: stored, guard row written, the transaction never happened
    const orphanKey = `shops/${owner.shopId}/tickets/none/00000000-0000-4000-8000-000000000001.jpg`;
    await storage.provider.put(orphanKey, await pngImage(), 'image/jpeg');
    await storage.guard(owner.shopId, owner.userId, [orphanKey]);
    const young = await adminDb.storageCleanup.findFirstOrThrow({ where: { key: orphanKey } });
    // a live attachment
    const t = await checkInNew(owner.agent);
    const live = (await uploadPhoto(owner.agent, t.id, await pngImage(), {}, 'p.png', 'image/png').expect(201)).body;
    const liveRow = await adminDb.attachment.findUniqueOrThrow({ where: { id: live.id } });

    const deps = {
      due: (n: number) => dueStorageCleanup(appDb, n),
      finish: (ids: string[]) => finishStorageCleanup(appDb, ids),
      deleteObject: (key: string) => storage.provider.delete(key),
      logger: { info: () => undefined, warn: () => undefined },
    };
    await processStorageJob({ id: 'j1', name: 'storage-cleanup' }, deps);
    expect(await adminDb.stagedUpload.count({ where: { id: s.stagedId } })).toBe(0);
    expect(await storage.provider.head(staged.storageKey)).toBeNull();
    expect(await storage.provider.head(staged.thumbKey!)).toBeNull();
    // the young guard is not due yet
    expect(await storage.provider.head(orphanKey)).not.toBeNull();
    await adminDb.storageCleanup.update({ where: { id: young.id }, data: { notBefore: new Date(Date.now() - 1000) } });
    await processStorageJob({ id: 'j2', name: 'storage-cleanup' }, deps);
    expect(await storage.provider.head(orphanKey)).toBeNull();
    expect(await adminDb.storageCleanup.count({ where: { shopId: owner.shopId, notBefore: { lte: new Date() } } })).toBe(0);
    expect(await storage.provider.head(liveRow.storageKey)).not.toBeNull();
    // without a shop context the app role still sees no storage_cleanup rows directly (RLS)
    expect(await appDb.storageCleanup.count()).toBe(0);
  });
});
