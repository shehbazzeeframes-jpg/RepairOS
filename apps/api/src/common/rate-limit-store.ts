import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { Options as RateLimitOptions, Store as ExpressRateLimitStore } from 'express-rate-limit';
import { Redis } from 'ioredis';
import { CONFIG, type AppConfig } from '../config';
import { ApiException } from './errors';

/**
 * Shared fixed-window rate limits in Redis (story SEC2, backlog B32): counters live in Redis so every API instance
 * sees the same counts. Keys: `{prefix}:{name}:{subject}`; INCR + EXPIRE in one MULTI.
 *
 * Redis down → the request is allowed and a warn-level `ALERT rate-limit-fail-open name=…` line is logged (review L6:
 * alert on it); the webhook and token checks that protect data do not depend on it. Needs Redis ≥ 7 (`EXPIRE NX`),
 * checked at startup (common/redis-version.ts).
 */
@Injectable()
export class RateLimitStore implements OnModuleDestroy {
  private readonly redis: Redis;
  private readonly logger = new Logger('RateLimit');
  private readonly prefix: string;

  constructor(@Inject(CONFIG) config: AppConfig) {
    this.redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: true, connectTimeout: 2000 });
    this.redis.on('error', () => undefined);
    this.prefix = config.rateLimitPrefix;
  }

  /** Sprint 7 (health, cron heartbeat): the shared connection, for short operational reads/writes only. */
  get client(): Redis {
    return this.redis;
  }

  /** Counts one hit; returns whether it is within `max` per `windowSeconds` and the seconds until the window resets. */
  async hit(name: string, subject: string, max: number, windowSeconds: number): Promise<{ allowed: boolean; retryAfter: number; count: number }> {
    const key = `${this.prefix}:${name}:${subject}`;
    try {
      const res = await this.redis.multi().incr(key).expire(key, windowSeconds, 'NX').ttl(key).exec();
      const count = Number(res?.[0]?.[1] ?? 0);
      const ttl = Number(res?.[2]?.[1] ?? windowSeconds);
      return { allowed: count <= max, retryAfter: ttl > 0 ? ttl : windowSeconds, count };
    } catch (err) {
      // Review L6: an alertable line (fixed text, warn level) every time a limit fails open.
      this.logger.warn(`ALERT rate-limit-fail-open name=${name} (${err instanceof Error ? err.message : String(err)}); allowing the request`);
      return { allowed: true, retryAfter: 0, count: 0 };
    }
  }

  /**
   * Gives back one hit counted by `hit` (the request turned out not to use the limited resource, e.g. an export
   * refused as too large). Never below 0; best effort (fails open like `hit`).
   */
  async refund(name: string, subject: string): Promise<void> {
    const key = `${this.prefix}:${name}:${subject}`;
    try {
      await this.redis.eval(
        "local v = tonumber(redis.call('GET', KEYS[1]) or '0') if v > 0 then return redis.call('DECR', KEYS[1]) end return 0",
        1,
        key,
      );
    } catch (err) {
      this.logger.warn(`ALERT rate-limit-fail-open name=${name} refund (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /**
   * BUG-S7QA-03: a per-subject high-water mark. Atomically stores `value` (with `ttlSeconds`) when it is greater than
   * the stored one and returns true; returns false when the stored value is the same or greater (already used).
   * Redis down → true (fails open like `hit`, with the same alertable warn line).
   */
  async advance(name: string, subject: string, value: number, ttlSeconds: number): Promise<boolean> {
    const key = `${this.prefix}:${name}:${subject}`;
    try {
      const res = await this.redis.eval(
        "local cur = tonumber(redis.call('GET', KEYS[1]) or '-1') if tonumber(ARGV[1]) <= cur then return 0 end redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]) return 1",
        1,
        key,
        String(value),
        String(Math.max(1, Math.ceil(ttlSeconds))),
      );
      return Number(res) === 1;
    } catch (err) {
      this.logger.warn(`ALERT rate-limit-fail-open name=${name} advance (${err instanceof Error ? err.message : String(err)}); allowing the request`);
      return true;
    }
  }

  /** Hits counted so far in the current window of `subject` under `name` (0 when none or Redis is down). */
  async peek(name: string, subject: string): Promise<number> {
    try {
      return Number((await this.redis.get(`${this.prefix}:${name}:${subject}`)) ?? 0);
    } catch {
      return 0;
    }
  }

  /** Remaining block time (seconds) of `subject` under `name`, 0 when not blocked. */
  async blockedFor(name: string, subject: string): Promise<number> {
    try {
      const ttl = await this.redis.ttl(`${this.prefix}:block:${name}:${subject}`);
      return ttl > 0 ? ttl : 0;
    } catch (err) {
      this.logger.warn(`ALERT rate-limit-fail-open name=block:${name} (${err instanceof Error ? err.message : String(err)}); not blocking`);
      return 0;
    }
  }

  async block(name: string, subject: string, seconds: number): Promise<void> {
    try {
      await this.redis.set(`${this.prefix}:block:${name}:${subject}`, '1', 'EX', seconds);
    } catch {
      // best effort
    }
  }

  /** Throws 429 RATE_LIMITED with Retry-After when over the limit. */
  async enforce(res: { setHeader(name: string, value: string): unknown }, name: string, subject: string, max: number, windowSeconds: number, message = 'Too many requests, try again in a minute'): Promise<void> {
    const r = await this.hit(name, subject, max, windowSeconds);
    if (!r.allowed) throw tooMany(res, r.retryAfter, message);
  }

  /**
   * Backlog B32: an express-rate-limit store in this Redis (the Sprint 1 auth limiters were per process). One store per
   * limiter (`name` keeps their counters apart). Fails open like `hit` (warn-level ALERT line).
   */
  expressStore(name: string): ExpressRateLimitStore {
    let windowSeconds = 60;
    const key = (k: string) => `${this.prefix}:express:${name}:${k}`;
    const failOpen = (err: unknown) =>
      this.logger.warn(`ALERT rate-limit-fail-open name=${name} (${err instanceof Error ? err.message : String(err)}); allowing the request`);
    return {
      localKeys: false,
      prefix: `${this.prefix}:express:${name}:`,
      init: (options: RateLimitOptions) => {
        windowSeconds = Math.max(1, Math.ceil(options.windowMs / 1000));
      },
      increment: async (k: string) => {
        try {
          const res = await this.redis.multi().incr(key(k)).expire(key(k), windowSeconds, 'NX').pttl(key(k)).exec();
          const totalHits = Number(res?.[0]?.[1] ?? 0);
          const pttl = Number(res?.[2]?.[1] ?? windowSeconds * 1000);
          return { totalHits, resetTime: new Date(Date.now() + (pttl > 0 ? pttl : windowSeconds * 1000)) };
        } catch (err) {
          failOpen(err);
          return { totalHits: 0, resetTime: undefined };
        }
      },
      decrement: async (k: string) => {
        try {
          await this.redis.decr(key(k));
        } catch (err) {
          failOpen(err);
        }
      },
      resetKey: async (k: string) => {
        try {
          await this.redis.del(key(k));
        } catch (err) {
          failOpen(err);
        }
      },
    };
  }

  async onModuleDestroy(): Promise<void> {
    this.redis.disconnect();
  }
}

export function tooMany(res: { setHeader(name: string, value: string): unknown }, retryAfter: number, message = 'Too many requests, try again in a minute'): ApiException {
  res.setHeader('Retry-After', String(Math.max(1, retryAfter)));
  return new ApiException(429, 'RATE_LIMITED', message);
}
