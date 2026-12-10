import { Redis } from 'ioredis';

/** Review L6: the shared rate limiter uses `EXPIRE … NX` (Redis 7.0+). */
export const MIN_REDIS_MAJOR = 7;

/** `redis_version` of an INFO server reply, or null. */
export function parseRedisVersion(info: string): { major: number; raw: string } | null {
  const m = /^redis_version:(\d+)\.(\d+)\.(\d+)/m.exec(info);
  return m ? { major: Number(m[1]), raw: `${m[1]}.${m[2]}.${m[3]}` } : null;
}

/** Throws unless `info` is from Redis ≥ 7 (an unknown version is refused too). */
export function assertRedisVersionInfo(info: string): void {
  const v = parseRedisVersion(info);
  if (!v) throw new Error('Refusing to start: could not read the Redis version (INFO server). RepairOS needs Redis 7 or later.');
  if (v.major < MIN_REDIS_MAJOR) {
    throw new Error(`Refusing to start: Redis ${v.raw} is too old. RepairOS needs Redis ${MIN_REDIS_MAJOR} or later (rate limits use EXPIRE NX).`);
  }
}

/**
 * Startup check (API main): connects to REDIS_URL, reads the server version and refuses to run on Redis < 7. A Redis
 * that cannot be reached at startup is refused as well (the rate limits would silently fail open).
 */
export async function assertRedisVersion(redisUrl: string): Promise<void> {
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 5000, enableOfflineQueue: false });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    assertRedisVersionInfo(await redis.info('server'));
  } finally {
    redis.disconnect();
  }
}
