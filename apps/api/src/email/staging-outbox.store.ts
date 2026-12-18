import type { RecordedEmail, RecordedEmailStore } from '@repairos/email';
import type { RedisService } from '../files/redis.service';

/** Redis list of the emails a staging deployment did not send (EMAIL_PROVIDER=disabled), newest first. */
export const STAGING_OUTBOX_KEY = 'staging:outbox:email';
export const STAGING_OUTBOX_MAX = 200;
export const STAGING_OUTBOX_TTL_SECONDS = 7 * 24 * 3600;

/**
 * Shared by every API instance (Vercel functions have no shared disk). Capped at 200 emails and kept 7 days after the
 * last one, so invite links and notification copies do not pile up.
 */
export class StagingOutboxStore implements RecordedEmailStore {
  constructor(private readonly redis: Pick<RedisService, 'redis'>) {}

  async push(item: RecordedEmail): Promise<void> {
    await this.redis.redis
      .multi()
      .lpush(STAGING_OUTBOX_KEY, JSON.stringify(item))
      .ltrim(STAGING_OUTBOX_KEY, 0, STAGING_OUTBOX_MAX - 1)
      .expire(STAGING_OUTBOX_KEY, STAGING_OUTBOX_TTL_SECONDS)
      .exec();
  }

  async list(): Promise<RecordedEmail[]> {
    const raw = await this.redis.redis.lrange(STAGING_OUTBOX_KEY, 0, STAGING_OUTBOX_MAX - 1);
    const items: RecordedEmail[] = [];
    for (const r of raw) {
      try {
        items.push(JSON.parse(r) as RecordedEmail);
      } catch {
        // skip a corrupt entry
      }
    }
    return items;
  }
}

/**
 * Who may read a recorded staging email: its addressee, or an owner/manager of the shop it was sent for (they send
 * invites and want to see what customers would get). Nobody else, so a password-reset link is only ever shown to the
 * person it was for.
 */
export function canReadRecordedEmail(
  item: Pick<RecordedEmail, 'to' | 'shopId'>,
  viewer: { email: string; managedShopIds: readonly string[] },
): boolean {
  const to = item.to.trim().toLowerCase();
  if (to === viewer.email.trim().toLowerCase()) return true;
  return item.shopId !== null && viewer.managedShopIds.includes(item.shopId);
}
