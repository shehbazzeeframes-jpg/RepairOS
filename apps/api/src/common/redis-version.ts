import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';

/**
 * Review L6: the shared rate limiter needs `EXPIRE key seconds NX` (Redis 7.0+ semantics). Instead of reading the
 * server version (managed services such as Upstash report their own versions), startup probes the feature itself on a
 * throw-away key: EXPIRE NX must set a TTL on a key without one and must leave an existing TTL alone.
 */
export const REDIS_FEATURE_HINT = 'RepairOS needs Redis 7 or later, or a compatible service that supports EXPIRE NX (for example Upstash)';

/** The commands the probe runs, so a test can drive it against a fake. */
export interface ProbeClient {
  set(key: string, value: string): Promise<unknown>;
  expire(key: string, seconds: number, mode: 'NX'): Promise<number>;
  ttl(key: string): Promise<number>;
  del(key: string): Promise<number>;
}

/** Throws unless the server honours EXPIRE … NX. Cleans up its key either way. */
export async function probeExpireNx(client: ProbeClient, key = `repairos:probe:expire-nx:${randomBytes(8).toString('hex')}`): Promise<void> {
  try {
    await client.set(key, '1');
    let first: number;
    let second: number;
    try {
      first = await client.expire(key, 30, 'NX');
      second = await client.expire(key, 600, 'NX');
    } catch (err) {
      throw new Error(`Refusing to start: Redis rejected EXPIRE NX (${err instanceof Error ? err.message : String(err)}). ${REDIS_FEATURE_HINT}.`);
    }
    const ttl = await client.ttl(key);
    if (first !== 1 || second !== 0 || ttl < 1 || ttl > 30) {
      throw new Error(`Refusing to start: Redis does not honour EXPIRE NX (got ${first}/${second}, ttl ${ttl}). ${REDIS_FEATURE_HINT}.`);
    }
  } finally {
    await client.del(key).catch(() => 0);
  }
}

/**
 * Startup check (API main and the serverless entry): connects to REDIS_URL and probes EXPIRE NX. A Redis that cannot
 * be reached at startup is refused as well (the rate limits would silently fail open).
 */
export async function assertRedisVersion(redisUrl: string): Promise<void> {
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 5000, enableOfflineQueue: false });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    await probeExpireNx(redis);
  } finally {
    redis.disconnect();
  }
}
