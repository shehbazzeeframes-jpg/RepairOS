import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { ApiException } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';

/**
 * Shared Redis for Sprint 3 A state that must work across API instances: CSV import previews (30 min) and the
 * per-user upload rate limit (SEC2.3). Lazily connected, so routes that never need it never open a connection.
 */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private client: Redis | null = null;

  constructor(@Inject(CONFIG) private readonly config: AppConfig) {}

  get redis(): Redis {
    this.client ??= new Redis(this.config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2, enableOfflineQueue: true });
    return this.client;
  }

  /**
   * Fixed-window counter: `max` hits per `windowSeconds` for `key`, else 429 RATE_LIMITED with Retry-After seconds
   * in the message (the controller does not need to know).
   */
  async rateLimit(key: string, max: number, windowSeconds: number): Promise<void> {
    const window = Math.floor(Date.now() / 1000 / windowSeconds);
    const k = `rl:${key}:${window}`;
    const n = await this.redis.incr(k);
    if (n === 1) await this.redis.expire(k, windowSeconds);
    if (n > max) {
      const retryAfter = (window + 1) * windowSeconds - Math.floor(Date.now() / 1000);
      throw new ApiException(429, 'RATE_LIMITED', `Too many uploads. Try again in ${Math.max(1, Math.ceil(retryAfter / 60))} minutes.`);
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.redis.get(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }
}
