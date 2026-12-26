import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from './config';

const prodEmail = { RESEND_API_KEY: 're_x', EMAIL_FROM: 'RepairOS <no-reply@example.com>' };

describe('worker config (M2, D6, L5)', () => {
  it('refuses to start without an explicit NODE_ENV', () => {
    expect(() => loadWorkerConfig({ APP_DATABASE_URL: 'postgresql://a@b/c' })).toThrow(/NODE_ENV/);
  });

  it('outside development/test requires RESEND_API_KEY, EMAIL_FROM and APP_DATABASE_URL', () => {
    expect(() => loadWorkerConfig({ NODE_ENV: 'production', APP_DATABASE_URL: 'postgresql://a@b/c' })).toThrow(/RESEND_API_KEY/);
    expect(() => loadWorkerConfig({ NODE_ENV: 'production', ...prodEmail })).toThrow(/APP_DATABASE_URL/);
    expect(() => loadWorkerConfig({ NODE_ENV: 'staging', ...prodEmail })).toThrow(/APP_DATABASE_URL/);
    const ok = loadWorkerConfig({ NODE_ENV: 'production', ...prodEmail, APP_DATABASE_URL: 'postgresql://a@b/c' });
    expect(ok).toMatchObject({ nodeEnv: 'production', appDatabaseUrl: 'postgresql://a@b/c?connection_limit=10', email: { provider: 'resend' } });
  });

  it('development may run without APP_DATABASE_URL, on the file outbox', () => {
    expect(loadWorkerConfig({ NODE_ENV: 'development' })).toMatchObject({ appDatabaseUrl: null, email: { provider: 'outbox' } });
  });

  it('reads SUPPORT_EMAIL for the support-email retry (null when unset or blank)', () => {
    expect(loadWorkerConfig({ NODE_ENV: 'development' }).supportEmail).toBeNull();
    expect(loadWorkerConfig({ NODE_ENV: 'development', SUPPORT_EMAIL: '  ' }).supportEmail).toBeNull();
    expect(loadWorkerConfig({ NODE_ENV: 'development', SUPPORT_EMAIL: 'help@example.com' }).supportEmail).toBe('help@example.com');
  });

  it('PERF-06: sets a pool size on the app URL (default 10, DATABASE_POOL_SIZE, URL wins) and validates it', () => {
    const base = { NODE_ENV: 'production', ...prodEmail };
    expect(loadWorkerConfig({ ...base, APP_DATABASE_URL: 'postgresql://a@b/c' }).databasePool).toEqual({ connectionLimit: 10, source: 'default' });
    const env4 = loadWorkerConfig({ ...base, APP_DATABASE_URL: 'postgresql://a@b/c?sslmode=require', DATABASE_POOL_SIZE: '4' });
    expect(env4.databasePool).toEqual({ connectionLimit: 4, source: 'env' });
    expect(new URL(env4.appDatabaseUrl!).searchParams.get('connection_limit')).toBe('4');
    expect(new URL(env4.appDatabaseUrl!).searchParams.get('sslmode')).toBe('require');
    const explicit = loadWorkerConfig({ ...base, APP_DATABASE_URL: 'postgresql://a@b/c?connection_limit=2', DATABASE_POOL_SIZE: '4' });
    expect(explicit).toMatchObject({ appDatabaseUrl: 'postgresql://a@b/c?connection_limit=2', databasePool: { connectionLimit: 2, source: 'url' } });
    expect(() => loadWorkerConfig({ NODE_ENV: 'development', DATABASE_POOL_SIZE: '0' })).toThrow(/DATABASE_POOL_SIZE/);
    expect(loadWorkerConfig({ NODE_ENV: 'development' }).databasePool).toBeNull();
  });
});
