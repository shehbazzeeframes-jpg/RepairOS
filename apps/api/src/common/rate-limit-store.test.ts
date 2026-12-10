import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config';
import { RateLimitStore } from './rate-limit-store';

describe('RateLimitStore fail-open (review L6)', () => {
  it('allows the request and logs a warn-level ALERT line when Redis is unreachable', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const store = new RateLimitStore({ redisUrl: 'redis://127.0.0.1:1', rateLimitPrefix: 'rl-failopen' } as AppConfig);
    try {
      expect(await store.hit('public-page-ip', '198.51.100.1', 1, 60)).toMatchObject({ allowed: true });
      expect(await store.blockedFor('public-invalid', '198.51.100.1')).toBe(0);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.startsWith('ALERT rate-limit-fail-open name=public-page-ip'))).toBe(true);
      expect(lines.some((l) => l.startsWith('ALERT rate-limit-fail-open name=block:public-invalid'))).toBe(true);
    } finally {
      await store.onModuleDestroy();
      warn.mockRestore();
    }
  });
});
