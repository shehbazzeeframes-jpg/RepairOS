import { describe, expect, it } from 'vitest';
import { assertRedisVersion, probeExpireNx, type ProbeClient } from './redis-version';

/** In-memory fake: `nx` false behaves like Redis 6 (EXPIRE with an option is a syntax error). */
function fake(opts: { nx: boolean; ignoreNx?: boolean }): ProbeClient & { keys: Map<string, number | null> } {
  const keys = new Map<string, number | null>();
  return {
    keys,
    set: async (k) => void keys.set(k, null),
    expire: async (k, s) => {
      if (!opts.nx) throw new Error('ERR wrong number of arguments for \'expire\' command');
      if (!keys.has(k)) return 0;
      if (!opts.ignoreNx && keys.get(k) !== null) return 0;
      keys.set(k, s);
      return 1;
    },
    ttl: async (k) => (keys.has(k) ? (keys.get(k) ?? -1) : -2),
    del: async (k) => (keys.delete(k) ? 1 : 0),
  };
}

describe('Redis EXPIRE NX startup probe (review L6, works on Upstash)', () => {
  it('accepts a server that honours EXPIRE NX and removes its key', async () => {
    const c = fake({ nx: true });
    await expect(probeExpireNx(c, 'k')).resolves.toBeUndefined();
    expect(c.keys.size).toBe(0);
  });

  it('refuses a server without EXPIRE NX (Redis 6) and still removes its key', async () => {
    const c = fake({ nx: false });
    await expect(probeExpireNx(c, 'k')).rejects.toThrow(/rejected EXPIRE NX.*Redis 7 or later/);
    expect(c.keys.size).toBe(0);
  });

  it('refuses a server that accepts NX but ignores it', async () => {
    await expect(probeExpireNx(fake({ nx: true, ignoreNx: true }), 'k')).rejects.toThrow(/does not honour EXPIRE NX/);
  });

  it('passes against the configured Redis (≥ 7 in dev/CI)', async () => {
    await expect(assertRedisVersion(process.env.REDIS_URL ?? 'redis://localhost:6379')).resolves.toBeUndefined();
  });
});
