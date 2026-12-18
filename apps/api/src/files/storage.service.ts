import { Inject, Injectable, Logger } from '@nestjs/common';
import { SIGNED_URL_TTL_SECONDS, type SignedFileUrl } from '@repairos/contracts';
import { afterCommit, ORPHAN_GUARD_HOURS, type ScopedTx } from '@repairos/db';
import { createStorageProvider, LocalDiskStorageProvider, type SignedDownloadSource, type StorageProvider, VercelBlobStorageProvider } from '@repairos/storage';
import { apiError } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Object storage for photos, signatures and logos (PH5, SEC4) behind `@repairos/storage`: S3/R2 or private Vercel
 * Blob in production, local disk in development/test. Every key starts with `shops/<shopId>/` and is built from ids and random UUIDs only;
 * signed URLs (5 min) are issued only after the caller's tenant/permission check and the key prefix check here.
 *
 * Orphans: `guard()` records the keys in `storage_cleanup` (due in 24 h) BEFORE anything is stored, in its own
 * committed transaction; the transaction that records the file calls `release()`. If that transaction never commits,
 * the worker's daily `storage-cleanup` job deletes the files. Deletions are recorded with `scheduleDelete()` inside the
 * transaction and performed after commit (the worker retries what fails).
 */
@Injectable()
export class FileStorageService {
  readonly provider: StorageProvider;
  private readonly logger = new Logger('FileStorage');

  constructor(
    @Inject(CONFIG) readonly config: AppConfig,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {
    this.provider = createStorageProvider(config.storage);
  }

  /** Adapters whose downloads go through our signed route (local disk in dev/test, private Vercel Blob). */
  get signedSource(): SignedDownloadSource | null {
    return this.provider instanceof LocalDiskStorageProvider || this.provider instanceof VercelBlobStorageProvider ? this.provider : null;
  }

  get maxUploadBytes(): number {
    return this.config.storage.maxUploadBytes;
  }

  /** Tenant guard: a key this shop may sign, read or delete. */
  static belongsTo(key: string, shopId: string): boolean {
    return key.startsWith(`shops/${shopId}/`) && !key.includes('..');
  }

  async signedUrl(shopId: string, key: string, ttlSeconds = SIGNED_URL_TTL_SECONDS): Promise<SignedFileUrl> {
    if (!FileStorageService.belongsTo(key, shopId)) throw new Error('Refusing to sign a key of another shop');
    const u = await this.provider.createDownloadUrl({ key, expiresInSeconds: ttlSeconds });
    return { url: u.url, expiresAt: u.expiresAt.toISOString() };
  }

  /** Records the keys as possible orphans (committed now, due in 24 h) before they are stored. */
  async guard(shopId: string, userId: string, keys: readonly string[]): Promise<void> {
    const notBefore = new Date(Date.now() + ORPHAN_GUARD_HOURS * 3_600_000);
    await this.prisma
      .forShop({ shopId, userId })
      .client.storageCleanup.createMany({ data: keys.map((key) => ({ shopId, key, reason: 'ORPHAN_GUARD', notBefore })) });
  }

  /** In the transaction that records the files: they are no longer orphans. */
  async release(tx: ScopedTx, keys: readonly string[]): Promise<void> {
    await tx.storageCleanup.deleteMany({ where: { key: { in: [...keys] }, reason: 'ORPHAN_GUARD' } });
  }

  /** Stores processed bytes; a backend failure is 503 STORAGE_UNAVAILABLE. */
  async put(shopId: string, key: string, body: Buffer, contentType: string): Promise<void> {
    if (!FileStorageService.belongsTo(key, shopId)) throw new Error('Refusing to write a key of another shop');
    try {
      await this.provider.put(key, body, contentType);
    } catch (err) {
      this.logger.error(`Storage put failed: ${err instanceof Error ? err.message : String(err)}`);
      throw apiError('STORAGE_UNAVAILABLE');
    }
  }

  async get(shopId: string, key: string): Promise<Buffer | null> {
    if (!FileStorageService.belongsTo(key, shopId)) throw new Error('Refusing to read a key of another shop');
    try {
      return await this.provider.get(key);
    } catch (err) {
      this.logger.error(`Storage get failed: ${err instanceof Error ? err.message : String(err)}`);
      throw apiError('STORAGE_UNAVAILABLE');
    }
  }

  /** Best-effort immediate delete (e.g. files of a request that failed before its transaction); guard rows remain. */
  async deleteNow(keys: readonly (string | null | undefined)[]): Promise<void> {
    for (const key of keys) {
      if (!key) continue;
      try {
        await this.provider.delete(key);
      } catch (err) {
        this.logger.warn(`Storage delete failed (left for the clean-up job): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * Inside a shop transaction: records the files for deletion (due now) and deletes them after commit; rows of files
   * deleted successfully are removed, failures are left for the worker's daily clean-up.
   */
  async scheduleDelete(tx: ScopedTx, shopId: string, userId: string | null, keys: readonly (string | null | undefined)[]): Promise<void> {
    const list = keys.filter((k): k is string => !!k && FileStorageService.belongsTo(k, shopId));
    if (list.length === 0) return;
    const now = new Date();
    await tx.storageCleanup.createMany({ data: list.map((key) => ({ shopId, key, reason: 'DELETE', notBefore: now })) });
    await afterCommit(async () => {
      const done: string[] = [];
      for (const key of list) {
        try {
          await this.provider.delete(key);
          done.push(key);
        } catch (err) {
          this.logger.warn(`Storage delete failed (left for the clean-up job): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (done.length) {
        await this.prisma
          .forShop({ shopId, userId })
          .client.storageCleanup.deleteMany({ where: { key: { in: done }, reason: 'DELETE' } })
          .catch(() => undefined);
      }
    });
  }
}
