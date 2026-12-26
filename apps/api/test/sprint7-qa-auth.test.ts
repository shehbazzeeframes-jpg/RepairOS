/**
 * Sprint 7 real-stack QA fixes (docs/qa/sprint7-qa-report.md):
 *  - BUG-S7QA-01: the auth front applies the origin rule before any work of its own (2FA code checks, limits);
 *  - BUG-S7QA-02: disable / generate-backup-codes check the password before the code;
 *  - BUG-S7QA-03: a TOTP code is accepted once (last accepted step per user in Redis, shared by every instance).
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ApiError, MeResponse, PASSWORD_RECHECK_MAX_FAILURES, TWO_FACTOR_MAX_FAILURES } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOTP_STEP_STORE } from '../src/auth/totp-replay';
import { RateLimitStore } from '../src/common/rate-limit-store';
import { type Agent, agentFor, APP_URL, createTestApp, signUp, TEST_PASSWORD } from './helpers';
import { freshTotp, secretOf, totp } from './totp';

const EVIL = 'https://evil.example';
let app: NestExpressApplication;
let adminDb: PrismaClient;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

async function enableTwoFactor(agent: Agent): Promise<{ secret: string; backupCodes: string[] }> {
  const enable = await agent.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD }).expect(200);
  const secret = secretOf(enable.body.totpURI as string);
  await agent.post('/api/auth/two-factor/verify-totp').send({ code: await freshTotp(secret) }).expect(200);
  return { secret, backupCodes: enable.body.backupCodes as string[] };
}

const me = async (agent: Agent) => MeResponse.parse((await agent.get('/api/me').expect(200)).body);
const failures = async (userId: string) => (await adminDb.twoFactor.findFirstOrThrow({ where: { userId } })).failedVerificationCount;
const failedAudits = (userId: string) => adminDb.platformAuditLog.count({ where: { userId, action: 'auth.2fa_failed' } });
const wrongTotp = (secret: string) => (Number(totp(secret)) + 1).toString().padStart(6, '0').slice(-6);

describe('BUG-S7QA-01: foreign-origin auth requests are refused before any code is checked', () => {
  it('5 foreign-origin disables and new-code requests with wrong codes → 403, no lockout count; the owner can still sign in', async () => {
    const owner = agentFor(app);
    const { email, userId } = await signUp(owner, 'Ora Origin');
    const { secret } = await enableTwoFactor(owner);
    for (let i = 0; i < TWO_FACTOR_MAX_FAILURES; i++) {
      const off = await owner.post('/api/auth/two-factor/disable').set('Origin', EVIL).send({ password: TEST_PASSWORD, code: wrongTotp(secret) });
      expect(off.status).toBe(403);
      expect(ApiError.parse(off.body).code).toBe('FORBIDDEN');
      const regen = await owner.post('/api/auth/two-factor/generate-backup-codes').set('Origin', EVIL).send({ password: TEST_PASSWORD, code: wrongTotp(secret) });
      expect(regen.status).toBe(403);
    }
    // Also: cross-site fetch metadata without Origin, and a cookie with neither header.
    expect((await owner.post('/api/auth/two-factor/disable').unset('Origin').set('Sec-Fetch-Site', 'cross-site').send({ password: TEST_PASSWORD, code: wrongTotp(secret) })).status).toBe(403);
    expect((await owner.post('/api/auth/two-factor/disable').unset('Origin').send({ password: TEST_PASSWORD, code: wrongTotp(secret) })).status).toBe(403);
    expect(await failures(userId)).toBe(0);
    expect(await failedAudits(userId)).toBe(0);
    expect((await me(owner)).user.twoFactorEnabled).toBe(true);

    const browser = agentFor(app);
    await browser.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    // A foreign-origin code at the sign-in step is refused too (the challenge cookie is a cookie).
    expect((await browser.post('/api/auth/two-factor/verify-totp').set('Origin', EVIL).send({ code: wrongTotp(secret) })).status).toBe(403);
    await browser.post('/api/auth/two-factor/verify-totp').send({ code: await freshTotp(secret) }).expect(200);
    await browser.get('/api/me').expect(200);
  });

  it('foreign-origin sign-ins are refused before they count in the per-account sign-in budget', async () => {
    const shared = await createTestApp({ signInPerAccount: { max: 3, windowSeconds: 900 } });
    try {
      const owner = agentFor(shared);
      const { email } = await signUp(owner, 'Sid Signin');
      for (let i = 0; i < 6; i++) {
        const res = await request(shared.getHttpServer()).post('/api/auth/sign-in/email').set('Origin', EVIL).set('X-Forwarded-For', `203.0.113.${i + 1}`).send({ email, password: 'wrong-password-x' });
        expect(res.status).toBe(403);
      }
      await request(shared.getHttpServer()).post('/api/auth/sign-in/email').set('Origin', APP_URL).send({ email, password: TEST_PASSWORD }).expect(200);
    } finally {
      await shared.close();
    }
  });

  it('same-origin and cookie-less clients still work', async () => {
    // A cookie-less client with no Origin (scripts, tests) can sign up and sign in, as before.
    const bare = request.agent(app.getHttpServer());
    const { email } = await signUp(bare, 'Bare Client');
    expect(email).toContain('@');
    await bare.post('/api/auth/sign-out').set('Origin', APP_URL).send({}).expect(200);
  });
});

describe('BUG-S7QA-02: the password is checked before the 2FA code', () => {
  it('disable: a wrong password with a valid backup code → 400 PASSWORD_INCORRECT; the code is not used and not counted', async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Pat Password');
    const { backupCodes } = await enableTwoFactor(owner);
    expect((await me(owner)).user.backupCodesLeft).toBe(10);

    const wrong = await owner.post('/api/auth/two-factor/disable').send({ password: 'not-the-password-1', code: backupCodes[0] });
    expect(wrong.status).toBe(400);
    expect(ApiError.parse(wrong.body).code).toBe('PASSWORD_INCORRECT');
    expect((await me(owner)).user.backupCodesLeft).toBe(10);
    expect((await me(owner)).user.twoFactorEnabled).toBe(true);
    expect(await failures(userId)).toBe(0);
    expect(await failedAudits(userId)).toBe(0);

    // Wrong password and wrong code: still only the password answer (no code oracle without the password).
    const both = await owner.post('/api/auth/two-factor/disable').send({ password: 'not-the-password-1', code: 'zzzzz-zzzzz' });
    expect(ApiError.parse(both.body).code).toBe('PASSWORD_INCORRECT');
    expect(await failures(userId)).toBe(0);

    // The same backup code then works with the right password.
    await owner.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD, code: backupCodes[0] }).expect(200);
    expect((await me(owner)).user.twoFactorEnabled).toBe(false);
  });

  it('generate-backup-codes: a wrong password with the current code → PASSWORD_INCORRECT; the code still works afterwards', async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Gene Generate');
    const { secret } = await enableTwoFactor(owner);
    const code = await freshTotp(secret);
    const wrong = await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: 'not-the-password-1', code });
    expect(ApiError.parse(wrong.body).code).toBe('PASSWORD_INCORRECT');
    expect(wrong.body).not.toHaveProperty('backupCodes');
    expect(await failures(userId)).toBe(0);
    const ok = await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code }).expect(200);
    expect(ok.body.backupCodes).toHaveLength(10);
  });

  it(`wrong passwords count in the password re-check bucket: after ${PASSWORD_RECHECK_MAX_FAILURES} the right one gets 429 (and no code is looked at)`, async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Rory Recheck');
    const { backupCodes } = await enableTwoFactor(owner);
    for (let i = 0; i < PASSWORD_RECHECK_MAX_FAILURES; i++) {
      const res = await owner.post('/api/auth/two-factor/disable').set('X-Forwarded-For', `198.51.100.${60 + i}`).send({ password: `wrong-password-${i}`, code: backupCodes[0] });
      expect(res.status).toBe(400);
    }
    const limited = await owner.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD, code: backupCodes[0] });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(await failures(userId)).toBe(0);
    expect((await me(owner)).user.backupCodesLeft).toBe(10);
    expect((await me(owner)).user.twoFactorEnabled).toBe(true);
  });

  it('a missing password → 400 on password, before the code', async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Nina Nopass');
    const { backupCodes } = await enableTwoFactor(owner);
    const res = await owner.post('/api/auth/two-factor/disable').send({ code: backupCodes[0] });
    expect(res.status).toBe(400);
    expect(ApiError.parse(res.body).issues?.[0]?.path).toEqual(['password']);
    expect((await me(owner)).user.backupCodesLeft).toBe(10);
    expect(await failures(userId)).toBe(0);
  });
});

describe('BUG-S7QA-03: a TOTP code is accepted once', () => {
  it('sign-in: the same code twice → the second is refused (no session) and counts as a wrong code; the next code works', async () => {
    const owner = agentFor(app);
    const { email, userId } = await signUp(owner, 'Rex Replay');
    const { secret } = await enableTwoFactor(owner);
    const code = await freshTotp(secret);

    const first = agentFor(app);
    await first.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    await first.post('/api/auth/two-factor/verify-totp').send({ code }).expect(200);
    await first.get('/api/me').expect(200);

    const second = agentFor(app);
    await second.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    const replay = await second.post('/api/auth/two-factor/verify-totp').send({ code });
    expect(replay.status).toBe(400);
    expect(ApiError.parse(replay.body).issues?.[0]?.path).toEqual(['code']);
    expect(replay.body.message).toMatch(/already used/);
    expect(String(replay.headers['set-cookie'] ?? '')).not.toMatch(/session_token=[^;]/);
    await second.get('/api/me').expect(401);
    expect(await failures(userId)).toBe(1);
    expect(await adminDb.platformAuditLog.count({ where: { userId, action: 'auth.2fa_failed', data: { path: ['reason'], equals: 'replayed' } } })).toBe(1);

    // The code of the next step signs in (and clears the count).
    await second.post('/api/auth/two-factor/verify-totp').send({ code: await freshTotp(secret) }).expect(200);
    await second.get('/api/me').expect(200);
    expect(await failures(userId)).toBe(0);
  }, 90_000);

  it('the enrolment code cannot be used again to sign in', async () => {
    const owner = agentFor(app);
    const { email } = await signUp(owner, 'Eno Enrol');
    const enable = await owner.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD }).expect(200);
    const secret = secretOf(enable.body.totpURI as string);
    const code = await freshTotp(secret);
    await owner.post('/api/auth/two-factor/verify-totp').send({ code }).expect(200);
    const browser = agentFor(app);
    await browser.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    expect((await browser.post('/api/auth/two-factor/verify-totp').send({ code })).status).toBe(400);
    await browser.get('/api/me').expect(401);
  });

  it('enrolment verify: a code from a step already used (e.g. a second verify) is refused', async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Vic Verify');
    const enable = await owner.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD }).expect(200);
    const secret = secretOf(enable.body.totpURI as string);
    const code = await freshTotp(secret);
    // Another instance (or a stolen session) used this step first: simulate with the store.
    const store = app.get(RateLimitStore);
    expect(await store.advance(TOTP_STEP_STORE, userId, Math.floor(Date.now() / 30_000) + 5, 60)).toBe(true);
    expect(await store.advance(TOTP_STEP_STORE, userId, Math.floor(Date.now() / 30_000) + 1, 60)).toBe(false);
    const res = await owner.post('/api/auth/two-factor/verify-totp').send({ code });
    expect(res.status).toBe(400);
    expect((await me(owner)).user.twoFactorEnabled).toBe(false);
  });

  it('disable and generate-backup-codes: a code already accepted is refused (and counted); the Redis key expires within ~95 s', async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Dot Double');
    const { secret } = await enableTwoFactor(owner);
    const code = await freshTotp(secret);
    await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code }).expect(200);
    const again = await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code });
    expect(again.status).toBe(400);
    expect(again.body).not.toHaveProperty('backupCodes');
    expect(await failures(userId)).toBe(1);
    const off = await owner.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD, code });
    expect(off.status).toBe(400);
    expect((await me(owner)).user.twoFactorEnabled).toBe(true);
    expect(await failures(userId)).toBe(2);

    const store = app.get(RateLimitStore);
    const keys = await store.client.keys(`*:${TOTP_STEP_STORE}:${userId}`);
    expect(keys).toHaveLength(1);
    const ttl = await store.client.ttl(keys[0]!);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(95);
  });

  it('two parallel sign-ins with the same code → exactly one session', async () => {
    const owner = agentFor(app);
    const { email } = await signUp(owner, 'Pam Parallel');
    const { secret } = await enableTwoFactor(owner);
    const code = await freshTotp(secret);
    const browsers = [agentFor(app), agentFor(app), agentFor(app)];
    for (const b of browsers) await b.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    const results = await Promise.all(browsers.map((b) => b.post('/api/auth/two-factor/verify-totp').send({ code })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
  });

  it('works across API instances (shared Redis store)', async () => {
    const prefix = `rl-test-${randomUUID()}`;
    const a = await createTestApp({ rateLimitPrefix: prefix });
    const b = await createTestApp({ rateLimitPrefix: prefix });
    try {
      const owner = agentFor(a);
      const { email } = await signUp(owner, 'Ivy Instances');
      const { secret } = await enableTwoFactor(owner);
      const code = await freshTotp(secret);
      const onA = agentFor(a);
      await onA.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
      await onA.post('/api/auth/two-factor/verify-totp').send({ code }).expect(200);
      const onB = agentFor(b);
      await onB.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
      expect((await onB.post('/api/auth/two-factor/verify-totp').send({ code })).status).toBe(400);
    } finally {
      await a.close();
      await b.close();
    }
  });
});
