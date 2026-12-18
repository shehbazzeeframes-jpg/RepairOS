import { describe, expect, it } from 'vitest';
import { DEV_DEMO_PASSWORD, resolveSeedMode, SeedRefusedError } from './seed-guard';

const STAGING = { NODE_ENV: 'production', REPAIROS_ENV: 'staging', DEMO_SEED: '1', DEMO_PASSWORD: 'a-long-staging-pass' };

describe('resolveSeedMode (staging demo seed guard)', () => {
  it('allows the dev seed with the public dev password in development, test or without NODE_ENV', () => {
    for (const NODE_ENV of ['development', 'test', undefined, '']) {
      expect(resolveSeedMode({ NODE_ENV })).toEqual({ mode: 'dev', password: DEV_DEMO_PASSWORD });
    }
  });

  it('ignores DEMO_PASSWORD in development (local accounts keep the documented password)', () => {
    expect(resolveSeedMode({ NODE_ENV: 'development', DEMO_PASSWORD: 'something-else-long' }).password).toBe(DEV_DEMO_PASSWORD);
  });

  it('allows a production build only with REPAIROS_ENV=staging, DEMO_SEED=1 and a strong DEMO_PASSWORD', () => {
    expect(resolveSeedMode(STAGING)).toEqual({ mode: 'staging', password: 'a-long-staging-pass' });
    expect(resolveSeedMode({ ...STAGING, REPAIROS_ENV: ' Staging ' }).mode).toBe('staging');
  });

  it('refuses a production build when REPAIROS_ENV is unset, production or anything else', () => {
    for (const REPAIROS_ENV of [undefined, '', 'production', 'PRODUCTION', 'prod', 'stage']) {
      expect(() => resolveSeedMode({ ...STAGING, REPAIROS_ENV })).toThrow(SeedRefusedError);
    }
  });

  it('refuses REPAIROS_ENV=production even in development', () => {
    expect(() => resolveSeedMode({ NODE_ENV: 'development', REPAIROS_ENV: 'production' })).toThrow(/REPAIROS_ENV=production/);
  });

  it('refuses any non-dev NODE_ENV (not only "production")', () => {
    expect(() => resolveSeedMode({ NODE_ENV: 'staging' })).toThrow(SeedRefusedError);
    expect(resolveSeedMode({ ...STAGING, NODE_ENV: 'staging' }).mode).toBe('staging');
  });

  it('refuses staging without DEMO_SEED=1', () => {
    for (const DEMO_SEED of [undefined, '', '0', 'true', 'yes']) {
      expect(() => resolveSeedMode({ ...STAGING, DEMO_SEED })).toThrow(/DEMO_SEED/);
    }
  });

  it('refuses a missing, short or public DEMO_PASSWORD', () => {
    expect(() => resolveSeedMode({ ...STAGING, DEMO_PASSWORD: undefined })).toThrow(/at least 12/);
    expect(() => resolveSeedMode({ ...STAGING, DEMO_PASSWORD: 'elevenchars' })).toThrow(/at least 12/);
    expect(() => resolveSeedMode({ ...STAGING, DEMO_PASSWORD: DEV_DEMO_PASSWORD })).toThrow(/public development password/);
    expect(resolveSeedMode({ ...STAGING, DEMO_PASSWORD: 'twelve-chars' }).password).toBe('twelve-chars');
  });

  it('never puts the password in the error message', () => {
    try {
      resolveSeedMode({ ...STAGING, DEMO_SEED: '0', DEMO_PASSWORD: 'secret-value-123' });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain('secret-value-123');
    }
  });
});
