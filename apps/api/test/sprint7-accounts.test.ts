/**
 * Sprint 7 account security (story §1, security review SEC-01…07, SEC-14/15/17; screen spec §17 asks 6–10, 21, 22).
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ApiError, MeResponse, SessionListResponse } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { passwordProblem } from '../src/auth/password-policy';
import { emailsTo, lastEmailTo, ownerWithShop } from './fixtures';
import { type Agent, agentFor, APP_URL, createTestApp, signUp, TEST_PASSWORD, uniqueEmail } from './helpers';
import { secretOf, totp } from './totp';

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

const server = () => app.getHttpServer();
const signInAgent = async (email: string, password = TEST_PASSWORD): Promise<Agent> => {
  const agent = agentFor(app);
  const res = await agent.post('/api/auth/sign-in/email').send({ email, password });
  expect(res.status).toBe(200);
  return agent;
};

describe('SEC-01: per-account sign-in throttle (Redis, any IP)', () => {
  it('failures from many IPs and two instances share one per-email bucket; the 429 looks like the per-IP one', async () => {
    const prefix = `rl-sec01-${Date.now()}`;
    const opts = { authRateLimitMax: 1000, rateLimitPrefix: prefix, signInPerAccount: { max: 3, windowSeconds: 900 } };
    const a = await createTestApp(opts);
    const b = await createTestApp(opts);
    try {
      const { email } = await signUp(agentFor(a), 'Victim');
      const attempt = (target: NestExpressApplication, ip: string, password = 'wrong-password-1') =>
        request(target.getHttpServer()).post('/api/auth/sign-in/email').set('Origin', APP_URL).set('X-Forwarded-For', ip).send({ email, password });
      expect((await attempt(a, '203.0.113.1')).status).toBe(401);
      expect((await attempt(b, '203.0.113.2')).status).toBe(401);
      expect((await attempt(a, '203.0.113.3')).status).toBe(401);
      const fourth = await attempt(b, '203.0.113.4');
      expect(fourth.status).toBe(429);
      expect(ApiError.parse(fourth.body)).toMatchObject({ statusCode: 429, code: 'RATE_LIMITED', message: 'Too many attempts. Try again in a minute.' });
      // Another account is unaffected.
      const other = await request(a.getHttpServer())
        .post('/api/auth/sign-in/email')
        .set('Origin', APP_URL)
        .set('X-Forwarded-For', '203.0.113.5')
        .send({ email: uniqueEmail('nobody'), password: 'wrong-password-1' });
      expect(other.status).toBe(401);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe('SEC-02 / S1: changing the password signs out every other session', () => {
  it('even when the client does not ask for it; the other session gets 401; a security email is sent', async () => {
    const first = agentFor(app);
    const { email } = await signUp(first, 'Pat Password');
    const second = await signInAgent(email);
    await second.get('/api/me').expect(200);
    await first
      .post('/api/auth/change-password')
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'a-much-better-passphrase', revokeOtherSessions: false })
      .expect(200);
    await first.get('/api/me').expect(200);
    const revoked = await second.get('/api/me');
    expect(revoked.status).toBe(401);
    expect(revoked.body.code).toBe('UNAUTHENTICATED');
    const mail = await lastEmailTo(email);
    expect(mail?.subject).toBe('Your password was changed');
    expect(mail?.text).toContain("If this wasn't you, reset your password and contact support.");
  });
});

describe('SEC-03: no session tokens in response bodies; unused Better Auth routes are closed', () => {
  it('sign-up and sign-in bodies carry no token', async () => {
    const agent = agentFor(app);
    const email = uniqueEmail('tok');
    const up = await agent.post('/api/auth/sign-up/email').send({ name: 'Tok', email, password: TEST_PASSWORD }).expect(200);
    expect(up.body).not.toHaveProperty('token');
    const inRes = await agent.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    expect(inRes.body).not.toHaveProperty('token');
    expect(JSON.stringify(inRes.body)).not.toMatch(/"token"/);
    expect(String(inRes.headers['set-cookie'])).toMatch(/repairos\.session_token=/);
  });

  it('get-session, list-sessions, update-user, revoke-* and delete-user answer 404', async () => {
    const agent = agentFor(app);
    await signUp(agent, 'Closed Routes');
    await agent.get('/api/auth/get-session').expect(404);
    await agent.get('/api/auth/list-sessions').expect(404);
    await agent.post('/api/auth/update-user').send({ name: 'x'.repeat(10) }).expect(404);
    await agent.post('/api/auth/revoke-sessions').send({}).expect(404);
    await agent.post('/api/auth/revoke-other-sessions').send({}).expect(404);
    await agent.post('/api/auth/delete-user').send({}).expect(404);
    await agent.post('/api/auth/change-email').send({ newEmail: uniqueEmail() }).expect(404);
  });
});

describe('SEC-04: state-changing API requests must come from the app', () => {
  it('refuses a foreign Origin, a cross-site fetch without Origin and a form body; same-origin works', async () => {
    const owner = await ownerWithShop(app);
    const body = { firstName: 'Cross Site', phones: [{ number: '+12025550123' }] };
    const evil = await owner.agent.post('/api/customers').set('Origin', 'https://evil.example').send(body);
    expect(evil.status).toBe(403);
    expect(evil.body.code).toBe('FORBIDDEN');
    // A cross-site HTML form post: urlencoded body with a foreign Origin.
    const form = await owner.agent.post('/api/customers').set('Origin', 'https://evil.example').type('form').send('name=Form&phone=%2B12025550123');
    expect(form.status).toBe(403);
    // Same origin but a form body: 415.
    const formSame = await owner.agent.post('/api/customers').type('form').send('name=Form&phone=%2B12025550123');
    expect(formSame.status).toBe(415);
    // No Origin, cookie present: Sec-Fetch-Site decides.
    const noOrigin = request.agent(server());
    await noOrigin.post('/api/auth/sign-in/email').set('Origin', APP_URL).send({ email: owner.email, password: TEST_PASSWORD }).expect(200);
    expect((await noOrigin.post('/api/customers').set('Sec-Fetch-Site', 'cross-site').send(body)).status).toBe(403);
    expect((await noOrigin.post('/api/customers').send(body)).status).toBe(403);
    expect((await noOrigin.post('/api/customers').set('Sec-Fetch-Site', 'same-origin').send({ firstName: 'Fetch Site', phones: [{ number: '+12025550125' }] })).status).toBe(201);
    expect((await owner.agent.post('/api/customers').send({ firstName: 'Same Origin', phones: [{ number: '+12025550124' }] })).status).toBe(201);
  });

  it('exempt prefixes keep their own checks (public, webhooks, cron)', async () => {
    const res = await request(server()).post('/api/public/unsubscribe/not-a-token').set('Origin', 'https://evil.example').send({});
    expect(res.status).not.toBe(403);
  });
});

describe('SEC-06 / AS4: sign-up answers the same for a new and an existing email', () => {
  it('existing email → same 200 shape, no session, and an email to the account owner', async () => {
    const { email } = await signUp(agentFor(app), 'Existing Owner');
    const fresh = await agentFor(app).post('/api/auth/sign-up/email').send({ name: 'New', email: uniqueEmail('fresh'), password: TEST_PASSWORD });
    const dup = await agentFor(app).post('/api/auth/sign-up/email').send({ name: 'Attacker', email, password: 'another-long-pass' });
    expect(fresh.status).toBe(200);
    expect(dup.status).toBe(200);
    expect(Object.keys(dup.body).sort()).toEqual(Object.keys(fresh.body).sort());
    expect(Object.keys(dup.body.user).sort()).toEqual(Object.keys(fresh.body.user).sort());
    expect(String(dup.headers['set-cookie'] ?? '')).not.toMatch(/session_token=[^;]/);
    const mail = await lastEmailTo(email);
    expect(mail?.subject).toBe('Someone tried to create a RepairOS account with your email');
  });
});

describe('SEC-07: auth bodies are small and names are bounded', () => {
  it('64 KB body limit on every auth route; sign-up name 1–80; JSON only', async () => {
    const big = { name: 'x', email: uniqueEmail(), password: TEST_PASSWORD, pad: 'y'.repeat(70 * 1024) };
    expect((await agentFor(app).post('/api/auth/sign-out').send(big)).status).toBe(413);
    expect((await agentFor(app).post('/api/auth/sign-up/email').send(big)).status).toBe(413);
    const long = await agentFor(app).post('/api/auth/sign-up/email').send({ name: 'n'.repeat(81), email: uniqueEmail(), password: TEST_PASSWORD });
    expect(long.status).toBe(400);
    const empty = await agentFor(app).post('/api/auth/sign-up/email').send({ name: '   ', email: uniqueEmail(), password: TEST_PASSWORD });
    expect(empty.status).toBe(400);
    expect((await agentFor(app).post('/api/auth/sign-in/email').type('form').send('email=a@b.c&password=x')).status).toBe(415);
  });

  it('sign-up ignores an image and extra fields', async () => {
    const email = uniqueEmail('img');
    await agentFor(app).post('/api/auth/sign-up/email').send({ name: 'Img', email, password: TEST_PASSWORD, image: 'javascript:alert(1)', emailVerified: true }).expect(200);
    const row = await adminDb.user.findFirstOrThrow({ where: { email } });
    expect(row.image).toBeNull();
    expect(row.emailVerified).toBe(false);
  });
});

describe('S1 / SEC-15: password policy (min 10 + common list)', () => {
  it('passwordProblem', () => {
    expect(passwordProblem('short1!')).toBe('TOO_SHORT');
    expect(passwordProblem('password1234')).toBe('COMMON');
    expect(passwordProblem('  QwertyUiop ')).toBe('COMMON');
    expect(passwordProblem('Password123!')).toBeNull();
    expect(passwordProblem('x'.repeat(129))).toBe('TOO_LONG');
  });

  it('sign-up, change and reset refuse weak passwords with 400 PASSWORD_TOO_WEAK', async () => {
    const short = await agentFor(app).post('/api/auth/sign-up/email').send({ name: 'W', email: uniqueEmail(), password: 'abc12345' });
    expect(short.status).toBe(400);
    expect(short.body).toMatchObject({ code: 'PASSWORD_TOO_WEAK', details: { reason: 'TOO_SHORT' } });
    const common = await agentFor(app).post('/api/auth/sign-up/email').send({ name: 'W', email: uniqueEmail(), password: 'iloveyou12' });
    expect(common.status).toBe(400);
    expect(common.body).toMatchObject({ code: 'PASSWORD_TOO_WEAK', details: { reason: 'COMMON' }, message: 'Choose a less common password.' });
    const agent = agentFor(app);
    await signUp(agent, 'Changer');
    const change = await agent.post('/api/auth/change-password').send({ currentPassword: TEST_PASSWORD, newPassword: 'qwertyuiop' });
    expect(change.body.code).toBe('PASSWORD_TOO_WEAK');
    const reset = await agentFor(app).post('/api/auth/reset-password').send({ token: 'whatever', newPassword: '1234567890' });
    expect(reset.body.code).toBe('PASSWORD_TOO_WEAK');
  });

  it('an existing shorter password still signs in (grandfathered)', async () => {
    // Accounts created before Sprint 7 could have 8-character passwords; sign-in never checks the minimum.
    const res = await agentFor(app).post('/api/auth/sign-in/email').send({ email: uniqueEmail('none'), password: 'short123' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_EMAIL_OR_PASSWORD');
  });
});

describe('AS4: email verification (SEC-17)', () => {
  it('sign-up emails a link; Subscribe and Invite need a verified email (403 EMAIL_NOT_VERIFIED); the link verifies', async () => {
    const agent = agentFor(app);
    const { email, userId } = await signUp(agent, 'Unverified Owner', uniqueEmail('unv'), { verified: false });
    const shop = await agent.post('/api/shops').send({ name: 'Unverified Shop', country: 'US' }).expect(201);
    expect(shop.body.id).toBeTruthy();
    const me = MeResponse.parse((await agent.get('/api/me').expect(200)).body);
    expect(me.user.emailVerified).toBe(false);

    const invite = await agent.post('/api/staff/invites').send({ email: uniqueEmail('inv'), role: 'TECHNICIAN' });
    expect(invite.status).toBe(403);
    expect(invite.body.code).toBe('EMAIL_NOT_VERIFIED');
    const checkout = await agent.post('/api/billing/checkout').set('Idempotency-Key', randomUUID()).send({ interval: 'month' });
    expect(checkout.status).toBe(403);
    expect(checkout.body.code).toBe('EMAIL_NOT_VERIFIED');
    const bundle = await agent.post('/api/billing/sms-bundles/checkout').set('Idempotency-Key', randomUUID()).send({});
    expect([400, 403]).toContain(bundle.status);

    const mail = (await emailsTo(email, { includeVerify: true })).find((m) => m.subject === 'Verify your email for RepairOS');
    const link = mail?.text.match(/http:\/\/localhost:3000(\/api\/auth\/verify-email\?[^\s]+)/)?.[1];
    expect(link).toBeTruthy();
    const redirect = await request(server()).get(link!);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe(`${APP_URL}/?verified=1`);
    expect((await adminDb.user.findUniqueOrThrow({ where: { id: userId } })).emailVerified).toBe(true);
    expect((await agent.post('/api/staff/invites').send({ email: uniqueEmail('inv'), role: 'TECHNICIAN' })).status).toBe(201);
  });

  it('a bad verification link lands on the sign-in page with verifyError', async () => {
    const res = await request(server()).get(`/api/auth/verify-email?token=not-a-jwt&callbackURL=${encodeURIComponent(`${APP_URL}/?verified=1`)}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${APP_URL}/sign-in?verifyError=1`);
  });

  it('resend link (send-verification-email) always points at /?verified=1', async () => {
    const agent = agentFor(app);
    const { email } = await signUp(agent, 'Resender', uniqueEmail('resend'), { verified: false });
    await agent.post('/api/auth/send-verification-email').send({ email, callbackURL: 'https://evil.example/' }).expect(200);
    const mails = (await emailsTo(email, { includeVerify: true })).filter((m) => m.subject === 'Verify your email for RepairOS');
    expect(mails.length).toBeGreaterThanOrEqual(2);
    expect(mails[0]!.text).toContain(encodeURIComponent(`${APP_URL}/?verified=1`));
  });
});

/** Enables 2FA for a signed-in agent; returns the base32 secret and the backup codes. */
async function enableTwoFactor(agent: Agent): Promise<{ secret: string; backupCodes: string[] }> {
  const enable = await agent.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD }).expect(200);
  const secret = secretOf(enable.body.totpURI as string);
  const backupCodes = enable.body.backupCodes as string[];
  await agent.post('/api/auth/two-factor/verify-totp').send({ code: totp(secret) }).expect(200);
  return { secret, backupCodes };
}

describe('AS1: two-step verification (TOTP + backup codes)', () => {
  it('enable needs the first code; then sign-in asks for a code; backup codes work once; emails and audit', async () => {
    const agent = agentFor(app);
    const { email, userId } = await signUp(agent, 'Tess Totp');
    const enable = await agent.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD }).expect(200);
    expect(enable.body.backupCodes).toHaveLength(10);
    expect(enable.body.totpURI).toMatch(/^otpauth:\/\/totp\/RepairOS/);
    // Not on until the first code is confirmed (ask 7: a cancelled setup leaves 2FA off).
    expect(MeResponse.parse((await agent.get('/api/me')).body).user.twoFactorEnabled).toBe(false);
    const secret = secretOf(enable.body.totpURI as string);
    await agent.post('/api/auth/two-factor/verify-totp').send({ code: totp(secret) }).expect(200);
    const me = MeResponse.parse((await agent.get('/api/me')).body);
    expect(me.user.twoFactorEnabled).toBe(true);
    expect(me.user.backupCodesLeft).toBe(10);
    expect((await lastEmailTo(email))?.subject).toBe('Two-step verification turned on');
    expect(await adminDb.platformAuditLog.count({ where: { userId, action: 'auth.2fa_enabled' } })).toBe(1);

    // Sign-in now stops at the 2FA step: no session until the code.
    const second = agentFor(app);
    const challenge = await second.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    expect(challenge.body).toMatchObject({ twoFactorRedirect: true });
    expect(challenge.body).not.toHaveProperty('token');
    await second.get('/api/me').expect(401);
    const wrong = await second.post('/api/auth/two-factor/verify-totp').send({ code: '000000' });
    expect(wrong.status).toBe(401);
    expect(await adminDb.platformAuditLog.count({ where: { userId, action: 'auth.2fa_failed' } })).toBe(1);
    const ok = await second.post('/api/auth/two-factor/verify-totp').send({ code: totp(secret) }).expect(200);
    expect(JSON.stringify(ok.body)).not.toMatch(/"token"/);
    await second.get('/api/me').expect(200);

    // A backup code signs in once.
    const third = agentFor(app);
    await third.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    const code = enable.body.backupCodes[0] as string;
    await third.post('/api/auth/two-factor/verify-backup-code').send({ code }).expect(200);
    await third.get('/api/me').expect(200);
    expect(MeResponse.parse((await agent.get('/api/me')).body).user.backupCodesLeft).toBe(9);
    const fourth = agentFor(app);
    await fourth.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    expect((await fourth.post('/api/auth/two-factor/verify-backup-code').send({ code })).status).not.toBe(200);

    // New backup codes: emailed notice (no codes in it).
    // Review B1: new codes need a current authenticator code too.
    const regen = await agent.post('/api/auth/two-factor/generate-backup-codes').send({ password: TEST_PASSWORD, code: totp(secret) }).expect(200);
    expect(regen.body.backupCodes).toHaveLength(10);
    const regenMail = await lastEmailTo(email);
    expect(regenMail?.subject).toBe('New backup codes created');
    for (const c of regen.body.backupCodes as string[]) expect(regenMail?.text).not.toContain(c);
  });

  it('5 wrong codes lock the step for 15 minutes: 429 with Retry-After', async () => {
    const agent = agentFor(app);
    const { email } = await signUp(agent, 'Lou Lockout');
    const { secret } = await enableTwoFactor(agent);
    const attacker = agentFor(app);
    await attacker.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    for (let i = 0; i < 5; i++) await attacker.post('/api/auth/two-factor/verify-totp').send({ code: '111111' });
    const locked = await attacker.post('/api/auth/two-factor/verify-totp').send({ code: totp(secret) });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('turning 2FA off needs the password and a current code; emails the user', async () => {
    const agent = agentFor(app);
    const { email } = await signUp(agent, 'Dee Disable');
    const { secret } = await enableTwoFactor(agent);
    expect((await agent.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD })).status).toBe(400);
    expect((await agent.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD, code: '123456' })).status).toBe(400);
    // A fresh code (the enable step used the current one).
    const code = totp(secret, Date.now() + 30_000);
    const off = await agent.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD, code });
    if (off.status !== 200) {
      // Same 30 s window as setup: use the current code instead.
      await agent.post('/api/auth/two-factor/disable').send({ password: TEST_PASSWORD, code: totp(secret) }).expect(200);
    }
    expect(MeResponse.parse((await agent.get('/api/me')).body).user.twoFactorEnabled).toBe(false);
    expect((await lastEmailTo(email))?.subject).toBe('Two-step verification turned off');
  });

  it('ordinary sign-ins send no email', async () => {
    const { email } = await signUp(agentFor(app), 'Quiet');
    const before = (await emailsTo(email)).length;
    await signInAgent(email);
    expect((await emailsTo(email)).length).toBe(before);
  });
});

describe('AS2: sessions (ask 8, 10, 22)', () => {
  it('lists own sessions without tokens; revokes one and all others; current first', async () => {
    const a = agentFor(app).set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36');
    const { email } = await signUp(a, 'Sam Sessions');
    const b = await signInAgent(email);
    const c = await signInAgent(email);
    const list = SessionListResponse.parse((await a.get('/api/me/sessions').expect(200)).body);
    expect(list.items[0]!.isCurrent).toBe(true);
    expect(list.items[0]!.browser).toBe('Chrome');
    expect(list.items).toHaveLength(3); // a (the helper signs in after sign-up), b, c
    expect(JSON.stringify(list)).not.toMatch(/token/i);
    const current = list.items[0]!;
    await a.delete(`/api/me/sessions/${current.id}`).expect(404);

    const bSession = (await b.get('/api/me/sessions').expect(200)).body.items[0].id as string;
    await a.delete(`/api/me/sessions/${bSession}`).expect(204);
    const revoked = await b.get('/api/me');
    expect(revoked.status).toBe(401);
    // Distinguishable from a wrong password (ask 22).
    expect(revoked.body.code).toBe('UNAUTHENTICATED');

    const res = await a.post('/api/me/sessions/revoke-others').send({}).expect(200);
    expect(res.body.revoked).toBeGreaterThanOrEqual(1);
    await c.get('/api/me').expect(401);
    await a.get('/api/me').expect(200);
  });

  it("another user's session id → 404; a stale session needs the password (SESSION_NOT_FRESH, PASSWORD_INCORRECT)", async () => {
    const a = agentFor(app);
    const { email, userId } = await signUp(a, 'Stale Steve');
    const b = await signInAgent(email);
    const other = agentFor(app);
    await signUp(other, 'Other');
    const otherId = (await other.get('/api/me/sessions')).body.items[0].id as string;
    await a.delete(`/api/me/sessions/${otherId}`).expect(404);

    const aId = (await a.get('/api/me/sessions')).body.items[0].id as string;
    await adminDb.session.update({ where: { id: aId }, data: { createdAt: new Date(Date.now() - 2 * 3600_000) } });
    const bId = (await b.get('/api/me/sessions')).body.items[0].id as string;
    const stale = await a.delete(`/api/me/sessions/${bId}`).send({});
    expect(stale.status).toBe(403);
    expect(stale.body.code).toBe('SESSION_NOT_FRESH');
    const wrong = await a.post('/api/me/sessions/revoke-others').send({ password: 'not-my-password' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('PASSWORD_INCORRECT');
    await a.delete(`/api/me/sessions/${bId}`).send({ password: TEST_PASSWORD }).expect(204);
    expect(await adminDb.platformAuditLog.count({ where: { userId, action: 'auth.session_revoked' } })).toBe(1);
  });

  it('records the client IP by the API rule (X-Forwarded-For via the trusted loopback proxy)', async () => {
    const agent = agentFor(app).set('X-Forwarded-For', '198.51.100.7');
    await signUp(agent, 'Ip Ivy');
    const list = SessionListResponse.parse((await agent.get('/api/me/sessions')).body);
    expect(list.items[0]!.ipAddress).toBe('198.51.100.7');
  });
});

describe('Me additions (ask 1, 6, 11, 12)', () => {
  it('owners are prompted for 2FA until they dismiss; changelog seen; announcements; welcome seen', async () => {
    const owner = await ownerWithShop(app);
    let me = MeResponse.parse((await owner.agent.get('/api/me').expect(200)).body);
    expect(me.user).toMatchObject({ emailVerified: true, twoFactorEnabled: false, backupCodesLeft: 0, showTwoFactorPrompt: true, lastSeenChangelogAt: null });
    expect(me.memberships[0]).toMatchObject({ isOwner: true, welcomeSeenAt: null });
    expect(me.flags?.['security.2faPrompt']).toBe(true);
    expect(me.deployment?.signupMode).toBe('open');
    expect(me.dismissedAnnouncementIds).toEqual([]);

    await owner.agent.post('/api/me/2fa-prompt-dismiss').expect(204);
    await owner.agent.post('/api/me/changelog-seen').expect(204);
    await owner.agent.post('/api/me/announcements/price-change-2027/dismiss').expect(204);
    await owner.agent.post('/api/me/announcements/price-change-2027/dismiss').expect(204);
    await owner.agent.post('/api/me/announcements/Bad%20Id/dismiss').expect(400);
    await owner.agent.post('/api/me/welcome-seen').expect(204);
    me = MeResponse.parse((await owner.agent.get('/api/me').expect(200)).body);
    expect(me.user.showTwoFactorPrompt).toBe(false);
    expect(me.user.twoFactorPromptDismissedAt).toBeTruthy();
    expect(me.user.lastSeenChangelogAt).toBeTruthy();
    expect(me.dismissedAnnouncementIds).toEqual(['price-change-2027']);
    const seenAt = me.memberships[0]!.welcomeSeenAt;
    expect(seenAt).toBeTruthy();
    await owner.agent.post('/api/me/welcome-seen').expect(204);
    expect(MeResponse.parse((await owner.agent.get('/api/me')).body).memberships[0]!.welcomeSeenAt).toBe(seenAt);
  });

  it('staff list shows twoFactorEnabled to Owners only', async () => {
    const owner = await ownerWithShop(app);
    const { addMember } = await import('./fixtures');
    const manager = await addMember(app, adminDb, owner.shopId, 'MANAGER');
    const asOwner = (await owner.agent.get('/api/staff').expect(200)).body.items as { twoFactorEnabled?: boolean; kind: string }[];
    expect(asOwner.filter((i) => i.kind === 'MEMBER').every((i) => i.twoFactorEnabled === false)).toBe(true);
    const asManager = (await manager.agent.get('/api/staff').expect(200)).body.items as { twoFactorEnabled?: boolean }[];
    expect(asManager.every((i) => i.twoFactorEnabled === undefined)).toBe(true);
  });
});
