import { describe, expect, it } from 'vitest';
import { applyPoolSize, describePool, parsePoolSize, resolveAppDatabaseUrl, resolveMigrationUrl } from './database-url';

const NEON_POOLED = 'postgresql://neondb_owner:ownerpw@ep-cool-1234-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require';
const NEON_DIRECT = 'postgresql://neondb_owner:ownerpw@ep-cool-1234.us-east-1.aws.neon.tech/neondb?sslmode=require';

describe('database URLs on hosted Postgres', () => {
  it('APP_DATABASE_URL wins; a Neon pooler host gets pgbouncer=true', () => {
    expect(resolveAppDatabaseUrl({ APP_DATABASE_URL: 'postgresql://repairos_app:x@localhost:5432/db' })).toBe('postgresql://repairos_app:x@localhost:5432/db');
    expect(resolveAppDatabaseUrl({ APP_DATABASE_URL: NEON_POOLED.replace('neondb_owner:ownerpw', 'repairos_app:pw') })).toContain('pgbouncer=true');
  });

  it('derives the app-role URL from DATABASE_URL + APP_DB_PASSWORD (never the owner credentials)', () => {
    const url = new URL(resolveAppDatabaseUrl({ DATABASE_URL: NEON_POOLED, APP_DB_PASSWORD: 'p@ss/word' })!);
    expect(url.username).toBe('repairos_app');
    expect(decodeURIComponent(url.password)).toBe('p@ss/word');
    expect(url.hostname).toBe('ep-cool-1234-pooler.us-east-1.aws.neon.tech');
    expect(url.searchParams.get('sslmode')).toBe('require');
    expect(url.searchParams.get('pgbouncer')).toBe('true');
    expect(url.toString()).not.toContain('ownerpw');
    expect(resolveAppDatabaseUrl({ DATABASE_URL: NEON_POOLED })).toBeNull();
    expect(resolveAppDatabaseUrl({})).toBeNull();
  });

  it('migrations use the unpooled URL and refuse a pooler', () => {
    expect(resolveMigrationUrl({ DATABASE_URL: NEON_POOLED, DATABASE_URL_UNPOOLED: NEON_DIRECT })).toBe(NEON_DIRECT);
    expect(resolveMigrationUrl({ DATABASE_URL: 'postgresql://repairos:x@localhost:5432/repairos' })).toContain('localhost');
    expect(() => resolveMigrationUrl({ DATABASE_URL: NEON_POOLED })).toThrow(/unpooled/);
    expect(() => resolveMigrationUrl({})).toThrow(/required/);
  });
});

describe('PERF-06: pool size', () => {
  const LOCAL = 'postgresql://repairos_app:s3cret@localhost:5432/repairos?schema=public';

  it('defaults to 10 for a long-running process and 3 on Vercel Functions', () => {
    const p = applyPoolSize(LOCAL, {});
    expect(p).toMatchObject({ connectionLimit: 10, source: 'default' });
    expect(new URL(p.url).searchParams.get('connection_limit')).toBe('10');
    expect(new URL(p.url).searchParams.get('schema')).toBe('public');
    expect(new URL(p.url).password).toBe('s3cret');
    const v = applyPoolSize(LOCAL, { VERCEL: '1' });
    expect(v).toMatchObject({ connectionLimit: 3, source: 'default-serverless' });
    expect(new URL(v.url).searchParams.get('connection_limit')).toBe('3');
  });

  it('DATABASE_POOL_SIZE overrides the default (also on Vercel)', () => {
    expect(applyPoolSize(LOCAL, { DATABASE_POOL_SIZE: '4' })).toMatchObject({ connectionLimit: 4, source: 'env' });
    expect(applyPoolSize(LOCAL, { DATABASE_POOL_SIZE: ' 2 ', VERCEL: '1' })).toMatchObject({ connectionLimit: 2, source: 'env' });
    expect(applyPoolSize(LOCAL, { DATABASE_POOL_SIZE: '' })).toMatchObject({ connectionLimit: 10, source: 'default' });
  });

  it('an explicit connection_limit in the URL wins and the URL is left untouched', () => {
    const url = `${LOCAL}&connection_limit=25&pgbouncer=true`;
    expect(applyPoolSize(url, { DATABASE_POOL_SIZE: '4', VERCEL: '1' })).toEqual({ url, connectionLimit: 25, source: 'url' });
    expect(() => applyPoolSize(`${LOCAL}&connection_limit=abc`, {})).toThrow(/connection_limit/);
  });

  it('validates DATABASE_POOL_SIZE', () => {
    expect(parsePoolSize(undefined)).toBeNull();
    expect(parsePoolSize('1')).toBe(1);
    expect(parsePoolSize('100')).toBe(100);
    for (const bad of ['0', '-1', '1.5', 'ten', '101']) expect(() => parsePoolSize(bad)).toThrow(/DATABASE_POOL_SIZE/);
    expect(() => applyPoolSize(`${LOCAL}&connection_limit=5`, { DATABASE_POOL_SIZE: 'x' })).toThrow(/DATABASE_POOL_SIZE/);
  });

  it('the log line has the number and its source, never credentials or host', () => {
    const line = describePool(applyPoolSize(LOCAL, { VERCEL: '1' }));
    expect(line).toContain('connection_limit=3');
    expect(line).toContain('VERCEL=1');
    expect(line).not.toMatch(/s3cret|localhost|repairos_app/);
  });
});
