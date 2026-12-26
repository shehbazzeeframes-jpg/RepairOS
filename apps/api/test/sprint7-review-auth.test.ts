/**
 * Sprint 7 code review fixes (docs/reviews/sprint7-code-review.md): B1 (2FA off without the authenticator), S1 (no
 * session token in any auth body), S2 (origin check on every spelling of a path), S7 (password re-check throttle).
 * S6 / S8 are in schema.test.ts, N4 in perf-round-trips.test.ts.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ApiError, MeResponse, PASSWORD_RECHECK_IP_MAX_FAILURES, PASSWORD_RECHECK_MAX_FAILURES, TWO_FACTOR_MAX_FAILURES } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALLOWED_AUTH_ROUTES, STRIP_TOKEN_PATHS } from '../src/auth/auth-front';
import { ownerWithShop } from './fixtures';
import { type Agent, agentFor, APP_URL, createTestApp, signUp, TEST_PASSWORD, uniqueEmail } from './helpers';
import { freshTotp, secretOf, totp } from './totp';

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

/** Enables 2FA for a signed-in agent; returns the base32 secret and the backup codes. */
async function enableTwoFactor(agent: Agent): Promise<{ secret: string; backupCodes: string[] }> {
  const enable = await agent.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD }).expect(200);
  const secret = secretOf(enable.body.totpURI as string);
  await agent.post('/api/auth/two-factor/verify-totp').send({ code: await freshTotp(secret) }).expect(200);
  return { secret, backupCodes: enable.body.backupCodes as string[] };
}

const me = async (agent: Agent) => MeResponse.parse((await agent.get('/api/me').expect(200)).body);
const wrongTotp = (secret: string) => (Number(totp(secret)) + 1).toString().padStart(6, '0').slice(-6);

/** Every `token` key anywhere in a JSON value. */
function tokenKeys(value: unknown, path = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => tokenKeys(v, `${path}[${i}]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => (k === 'token' ? [`${path}.${k}`] : tokenKeys(v, `${path}.${k}`)));
}

describe('B1: 2FA cannot be turned off without the authenticator', () => {
  it('the review sequence: new backup codes with only the password, then disable with one of them → refused, 2FA stays on', async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Bea Bypass');
    await enableTwoFactor(owner);
    const before = await adminDb.twoFactor.findFirstOrThrow({ where: { userId }, select: { backupCodes: true, secret: true } });

    // 1. Someone with the session and the password, but not the phone.
    const regen = await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD });
    expect(regen.status).toBe(400);
    expect(ApiError.parse(regen.body).code).toBe('VALIDATION_FAILED');
    expect(regen.body).not.toHaveProperty('backupCodes');
    // 2. Disable with "one of them" (there are none; any guessed backup code).
    const minted = (regen.body as { backupCodes?: string[] }).backupCodes?.[0] ?? 'abcde-fghij';
    const off = await owner.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD, code: minted });
    expect(off.status).toBe(400);

    // 3. Still on; the stored codes and secret did not change.
    expect((await me(owner)).user.twoFactorEnabled).toBe(true);
    expect(await adminDb.twoFactor.findFirstOrThrow({ where: { userId }, select: { backupCodes: true, secret: true } })).toEqual(before);
  });

  it('generate-backup-codes refuses a backup code and accepts a current authenticator code', async () => {
    const owner = agentFor(app);
    await signUp(owner, 'Cody Codes');
    const { secret, backupCodes } = await enableTwoFactor(owner);
    const withBackup = await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code: backupCodes[0] });
    expect(withBackup.status).toBe(400);
    expect(withBackup.body).not.toHaveProperty('backupCodes');
    const code = await freshTotp(secret);
    const wrongPassword = await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: 'not-the-password', code });
    expect(wrongPassword.status).not.toBe(200);
    // BUG-S7QA-02: the password is checked first, so the same code still works.
    const ok = await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code }).expect(200);
    expect(ok.body.backupCodes).toHaveLength(10);
  });

  it('enable is refused (409) while 2FA is on, and the secret is not replaced', async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Ena Again');
    await enableTwoFactor(owner);
    const before = await adminDb.twoFactor.findMany({ where: { userId }, select: { secret: true, verified: true } });
    const again = await owner.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD });
    expect(again.status).toBe(409);
    expect(ApiError.parse(again.body).code).toBe('CONFLICT');
    expect(again.body).not.toHaveProperty('totpURI');
    expect(await adminDb.twoFactor.findMany({ where: { userId }, select: { secret: true, verified: true } })).toEqual(before);
    expect((await me(owner)).user.twoFactorEnabled).toBe(true);
  });

  it('wrong codes on disable count towards the per-user lockout: the right code then gets 429, and so does the sign-in step', async () => {
    const owner = agentFor(app);
    const { email, userId } = await signUp(owner, 'Lena Lockout');
    const { secret } = await enableTwoFactor(owner);
    for (let i = 0; i < TWO_FACTOR_MAX_FAILURES; i++) {
      // Different IPs: the per-IP 2FA limit is not what stops this.
      const res = await owner.post('/api/auth/two-factor/disable').set('X-Forwarded-For', `198.51.100.${i + 1}`).send({ password: TEST_PASSWORD, code: wrongTotp(secret) });
      expect(res.status).toBe(400);
    }
    const tf = await adminDb.twoFactor.findFirstOrThrow({ where: { userId }, select: { failedVerificationCount: true, lockedUntil: true } });
    expect(tf.failedVerificationCount).toBe(TWO_FACTOR_MAX_FAILURES);
    expect(tf.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(await adminDb.platformAuditLog.count({ where: { userId, action: 'auth.2fa_failed' } })).toBe(TWO_FACTOR_MAX_FAILURES);

    const locked = await owner.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD, code: totp(secret) });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    const regen = await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code: totp(secret) });
    expect(regen.status).toBe(429);
    expect((await me(owner)).user.twoFactorEnabled).toBe(true);

    // The same lock stops the sign-in code step (Better Auth reads the same columns).
    const other = agentFor(app);
    await other.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    expect((await other.post('/api/auth/two-factor/verify-totp').send({ code: totp(secret) })).status).toBe(429);
  });

  it('a right code clears the session-side failure count', async () => {
    const owner = agentFor(app);
    const { userId } = await signUp(owner, 'Rhea Reset');
    const { secret } = await enableTwoFactor(owner);
    await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code: wrongTotp(secret) }).expect(400);
    expect((await adminDb.twoFactor.findFirstOrThrow({ where: { userId } })).failedVerificationCount).toBe(1);
    await owner.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code: await freshTotp(secret) }).expect(200);
    expect((await adminDb.twoFactor.findFirstOrThrow({ where: { userId } })).failedVerificationCount).toBe(0);
  });
});

describe('S1: no auth route returns a session token in its body', () => {
  it('walks every route that can mint or return a session token', async () => {
    const seen = new Set<string>();
    const check = (path: string, res: request.Response) => {
      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
      expect(tokenKeys(res.body), path).toEqual([]);
      seen.add(path);
    };
    const agent = agentFor(app);
    const email = uniqueEmail('walk');
    check('/sign-up/email', await agent.post('/api/auth/sign-up/email').send({ name: 'Walk Tokens', email, password: TEST_PASSWORD }));
    const user = await adminDb.user.findFirstOrThrow({ where: { email } });
    await adminDb.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    check('/sign-in/email', await agent.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }));
    // Enrolment verify-totp mints a new session.
    const enable = await agent.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD }).expect(200);
    const secret = secretOf(enable.body.totpURI as string);
    check('/two-factor/verify-totp', await agent.post('/api/auth/two-factor/verify-totp').send({ code: await freshTotp(secret) }));
    // The sign-in code steps.
    const viaTotp = agentFor(app);
    await viaTotp.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    check('/two-factor/verify-totp', await viaTotp.post('/api/auth/two-factor/verify-totp').send({ code: await freshTotp(secret) }));
    const viaBackup = agentFor(app);
    await viaBackup.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    check('/two-factor/verify-backup-code', await viaBackup.post('/api/auth/two-factor/verify-backup-code').send({ code: enable.body.backupCodes[0] }));
    // change-password always revokes the other sessions, so Better Auth mints a new one and returns { token, user }.
    const changed = await agent.post('/api/auth/change-password').send({ currentPassword: TEST_PASSWORD, newPassword: 'another-long-passphrase-1' });
    check('/change-password', changed);
    expect(String(changed.headers['set-cookie'])).toMatch(/repairos\.session_token=/);
    await agent.get('/api/me').expect(200);

    expect([...seen].sort()).toEqual([...STRIP_TOKEN_PATHS].sort());
    for (const path of STRIP_TOKEN_PATHS) expect(ALLOWED_AUTH_ROUTES).toContain(`POST ${path}`);
  });
});

describe('S2: the origin check holds for every spelling of an API path', () => {
  it('upper case, mixed case, double or trailing slashes and encoded letters still get 403 from a foreign Origin', async () => {
    const owner = await ownerWithShop(app);
    const body = { firstName: 'Cross Case', phones: [{ number: '+12025550199' }] };
    for (const path of ['/API/customers', '/Api/Customers', '//api/customers', '/api//customers', '/api/customers/', '/api/%63ustomers', '/api/%2563ustomers']) {
      const res = await owner.agent.post(path).set('Origin', 'https://evil.example').send(body);
      expect(res.status, path).toBe(403);
      expect(res.body.code, path).toBe('FORBIDDEN');
    }
    expect(await adminDb.customer.count({ where: { shopId: owner.shopId, firstName: 'Cross Case' } })).toBe(0);
    // The exemptions still match their own routes in any case (they have their own checks).
    const pub = await request(app.getHttpServer()).post('/API/public/unsubscribe/not-a-token').set('Origin', 'https://evil.example').send({});
    expect(pub.status).not.toBe(403);
  });
});

describe('S7: the password re-check before revoking sessions is rate limited', () => {
  /** Signs up with a session that is older than the 1-hour fresh window (so revoking needs the password). */
  async function staleUser(target: NestExpressApplication, name: string) {
    const agent = agentFor(target);
    const { email, userId } = await signUp(agent, name);
    await adminDb.session.updateMany({ where: { userId }, data: { createdAt: new Date(Date.now() - 2 * 3600_000) } });
    return { agent, email, userId };
  }

  it(`per user: after ${PASSWORD_RECHECK_MAX_FAILURES} wrong passwords even the right one gets 429 with Retry-After, from any IP`, async () => {
    const { agent } = await staleUser(app, 'Oracle Olly');
    for (let i = 0; i < PASSWORD_RECHECK_MAX_FAILURES; i++) {
      const res = await agent.post('/api/me/sessions/revoke-others').set('X-Forwarded-For', `192.0.2.${i + 1}`).send({ password: `wrong-password-${i}` });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('PASSWORD_INCORRECT');
    }
    const blocked = await agent.post('/api/me/sessions/revoke-others').set('X-Forwarded-For', '192.0.2.99').send({ password: TEST_PASSWORD });
    expect(blocked.status).toBe(429);
    expect(ApiError.parse(blocked.body).code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('a right password gives the attempt back', async () => {
    const { agent } = await staleUser(app, 'Refund Rita');
    for (let i = 0; i < PASSWORD_RECHECK_MAX_FAILURES + 2; i++) {
      await agent.post('/api/me/sessions/revoke-others').set('X-Forwarded-For', '192.0.2.150').send({ password: TEST_PASSWORD }).expect(200);
    }
  });

  it(`per IP: ${PASSWORD_RECHECK_IP_MAX_FAILURES} wrong passwords from one IP block that IP for other users too`, async () => {
    const ip = '192.0.2.200';
    const users = await Promise.all(Array.from({ length: Math.ceil(PASSWORD_RECHECK_IP_MAX_FAILURES / (PASSWORD_RECHECK_MAX_FAILURES - 1)) }, (_, i) => staleUser(app, `Ip User ${i}`)));
    let sent = 0;
    for (const u of users) {
      for (let i = 0; i < PASSWORD_RECHECK_MAX_FAILURES - 1 && sent < PASSWORD_RECHECK_IP_MAX_FAILURES; i++, sent++) {
        expect((await u.agent.post('/api/me/sessions/revoke-others').set('X-Forwarded-For', ip).send({ password: 'wrong-password-x' })).status).toBe(400);
      }
    }
    const fresh = await staleUser(app, 'Ip Victim');
    expect((await fresh.agent.post('/api/me/sessions/revoke-others').set('X-Forwarded-For', ip).send({ password: TEST_PASSWORD })).status).toBe(429);
    await fresh.agent.post('/api/me/sessions/revoke-others').set('X-Forwarded-For', '192.0.2.201').send({ password: TEST_PASSWORD }).expect(200);
  });

  it('shares the SEC-01 per-account budget with sign-in: re-check failures make sign-in 429, and sign-in failures block the re-check', async () => {
    const shared = await createTestApp({ signInPerAccount: { max: 3, windowSeconds: 900 } });
    try {
      const { agent, email } = await staleUser(shared, 'Shared Sam');
      for (let i = 0; i < 3; i++) {
        expect((await agent.post('/api/me/sessions/revoke-others').set('X-Forwarded-For', `192.0.2.${10 + i}`).send({ password: 'wrong-password-y' })).status).toBe(400);
      }
      const signIn = await request(shared.getHttpServer()).post('/api/auth/sign-in/email').set('Origin', APP_URL).set('X-Forwarded-For', '192.0.2.20').send({ email, password: TEST_PASSWORD });
      expect(signIn.status).toBe(429);

      const { agent: agent2, email: email2 } = await staleUser(shared, 'Shared Sue');
      for (let i = 0; i < 3; i++) {
        await request(shared.getHttpServer()).post('/api/auth/sign-in/email').set('Origin', APP_URL).set('X-Forwarded-For', `192.0.2.${30 + i}`).send({ email: email2, password: 'wrong-password-z' }).expect(401);
      }
      expect((await agent2.post('/api/me/sessions/revoke-others').set('X-Forwarded-For', '192.0.2.40').send({ password: TEST_PASSWORD })).status).toBe(429);
    } finally {
      await shared.close();
    }
  });
});
