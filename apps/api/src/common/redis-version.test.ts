import { describe, expect, it } from 'vitest';
import { assertRedisVersion, assertRedisVersionInfo, parseRedisVersion } from './redis-version';

describe('Redis version startup check (review L6)', () => {
  it('accepts Redis 7+, refuses 6.x and unknown versions', () => {
    expect(parseRedisVersion('# Server\r\nredis_version:7.2.4\r\n')).toEqual({ major: 7, raw: '7.2.4' });
    expect(() => assertRedisVersionInfo('redis_version:7.0.15\r\n')).not.toThrow();
    expect(() => assertRedisVersionInfo('redis_version:8.0.0\r\n')).not.toThrow();
    expect(() => assertRedisVersionInfo('redis_version:6.2.14\r\n')).toThrow(/Redis 6\.2\.14 is too old/);
    expect(() => assertRedisVersionInfo('# Server\r\n')).toThrow(/could not read the Redis version/);
  });

  it('passes against the configured Redis (≥ 7 in dev/CI)', async () => {
    await expect(assertRedisVersion(process.env.REDIS_URL ?? 'redis://localhost:6379')).resolves.toBeUndefined();
  });
});
