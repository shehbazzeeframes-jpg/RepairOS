import { describe, expect, it } from 'vitest';
import { resolveAppDatabaseUrl, resolveMigrationUrl } from './database-url';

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
