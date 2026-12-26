import { expect, test } from '@playwright/test';
import { sql, waitForEmail } from './support/stack';
import { email7, fakeIp, json, me, newCtx, newShop, newUser, signIn, signUp, STRONG, sharedCode, verifyEmail } from './support/sprint7qa';

/** Sprint 7 QA (real stack): sessions list and revoke (AS2), change password (S1), email verification gates (AS4). */

const UA = {
  ipad: 'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
};

function ageSession(userId: string, hours = 2) {
  sql(`update sessions set "createdAt" = now() - interval '${hours} hours' where "userId"='${userId}'`);
}

test.describe('S7 sessions (AS2)', () => {
  test('SES-01 list: current first, browser/OS/IP parsed, never a token', async () => {
    const { ctx, email } = await newUser('ses01');
    const ipadIp = fakeIp();
    const ipad = await newCtx(ipadIp, { 'user-agent': UA.ipad });
    expect((await signIn(ipad, email)).status()).toBe(200);
    const win = await newCtx(fakeIp(), { 'user-agent': UA.win });
    expect((await signIn(win, email)).status()).toBe(200);
    const res = await ipad.get('/api/me/sessions');
    expect(res.status()).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/"token"/);
    const { items } = JSON.parse(text);
    expect(items).toHaveLength(3);
    expect(items[0].isCurrent).toBe(true);
    expect(items.filter((i: { isCurrent: boolean }) => i.isCurrent)).toHaveLength(1);
    expect(items[0]).toMatchObject({ browser: 'Safari', os: 'iPadOS', deviceKind: 'tablet', ipAddress: ipadIp });
    expect(items.some((i: { browser: string; os: string }) => i.browser === 'Edge' && i.os === 'Windows')).toBe(true);
    // The session tokens in the DB are not in the answer.
    const tokens = sql(`select token from sessions where "userId" = (select id from users where email='${email}')`).split('\n');
    for (const t of tokens) expect(text).not.toContain(t);
    await ctx.dispose();
  });

  test('SES-02 revoke one (fresh session, no password): that session gets 401 UNAUTHENTICATED; own / foreign ids are 404', async () => {
    const { ctx, email } = await newUser('ses02');
    const other = await newCtx();
    await signIn(other, email);
    const { items } = await (await ctx.get('/api/me/sessions')).json();
    const mine = items.find((i: { isCurrent: boolean }) => i.isCurrent).id;
    const theirs = items.find((i: { isCurrent: boolean }) => !i.isCurrent).id;
    // Own session → 404 (sign out instead).
    expect((await ctx.delete(`/api/me/sessions/${mine}`, { headers: json, data: {} })).status()).toBe(404);
    // Another user's session → 404, and it stays alive.
    const stranger = await newUser('ses02b');
    const strangerSession = (await (await stranger.ctx.get('/api/me/sessions')).json()).items[0].id;
    expect((await ctx.delete(`/api/me/sessions/${strangerSession}`, { headers: json, data: {} })).status()).toBe(404);
    expect((await stranger.ctx.get('/api/me')).status()).toBe(200);
    const del = await ctx.delete(`/api/me/sessions/${theirs}`, { headers: json, data: {} });
    expect(del.status(), await del.text()).toBe(204);
    const after = await other.get('/api/me');
    expect(after.status()).toBe(401);
    expect((await after.json()).code).toBe('UNAUTHENTICATED');
    const uid = (await me(ctx)).user.id;
    expect(sql(`select count(*) from platform_audit_logs where "userId"='${uid}' and action='auth.session_revoked'`)).toBe('1');
  });

  test('SES-03 revoke others on an old session: 403 SESSION_NOT_FRESH → 400 PASSWORD_INCORRECT → right password revokes all others', async () => {
    const { ctx, email } = await newUser('ses03');
    const b = await newCtx();
    const c = await newCtx();
    await signIn(b, email);
    await signIn(c, email);
    const uid = (await me(ctx)).user.id;
    ageSession(uid);
    const noPw = await ctx.post('/api/me/sessions/revoke-others', { headers: json, data: {} });
    expect(noPw.status()).toBe(403);
    expect((await noPw.json()).code).toBe('SESSION_NOT_FRESH');
    const wrong = await ctx.post('/api/me/sessions/revoke-others', { headers: json, data: { password: 'Wrong-Password-77' } });
    expect(wrong.status()).toBe(400);
    expect((await wrong.json()).code).toBe('PASSWORD_INCORRECT');
    const ok = await ctx.post('/api/me/sessions/revoke-others', { headers: json, data: { password: STRONG } });
    expect(ok.status(), await ok.text()).toBe(200);
    expect((await ok.json()).revoked).toBe(2);
    expect((await b.get('/api/me')).status()).toBe(401);
    expect((await c.get('/api/me')).status()).toBe(401);
    expect((await ctx.get('/api/me')).status()).toBe(200);
    expect(sql(`select count(*) from platform_audit_logs where "userId"='${uid}' and action='auth.sessions_revoked_all'`)).toBe('1');
  });

  test('SES-04 password re-check limit: 5 wrong → 429 + Retry-After, then even the right password waits', async () => {
    const { ctx } = await newUser('ses04');
    const uid = (await me(ctx)).user.id;
    ageSession(uid);
    for (let i = 0; i < 5; i++) {
      const r = await ctx.post('/api/me/sessions/revoke-others', { headers: json, data: { password: `Wrong-Password-${i}x` } });
      expect(r.status(), `attempt ${i + 1}`).toBe(400);
    }
    const sixth = await ctx.post('/api/me/sessions/revoke-others', { headers: json, data: { password: STRONG } });
    expect(sixth.status()).toBe(429);
    expect(Number(sixth.headers()['retry-after'])).toBeGreaterThan(0);
  });

  test('SES-05 re-check failures share the per-account sign-in budget (SEC-01)', async () => {
    const { ctx, email } = await newUser('ses05');
    const uid = (await me(ctx)).user.id;
    ageSession(uid);
    for (let i = 0; i < 5; i++) await ctx.post('/api/me/sessions/revoke-others', { headers: json, data: { password: `Wrong-Password-${i}x` } });
    // 20 per account per 15 minutes by default: 5 used above, 15 more wrong sign-ins from fresh IPs, then 429.
    let first429 = -1;
    for (let i = 0; i < 17; i++) {
      const c = await newCtx();
      const r = await signIn(c, email, `Wrong-Password-${i}y`);
      await c.dispose();
      if (r.status() === 429) {
        first429 = i;
        break;
      }
    }
    expect(first429, 'sign-in 429 after the shared budget').toBe(15);
  });
});

test.describe('S7 change password (S1, SEC-02)', () => {
  test('PWD-01 weak passwords refused: too short, common', async () => {
    const { ctx } = await newUser('pwd01');
    const short = await ctx.post('/api/auth/change-password', { headers: json, data: { currentPassword: STRONG, newPassword: 'Ab1!short' } });
    expect(short.status()).toBe(400);
    expect(await short.json()).toMatchObject({ code: 'PASSWORD_TOO_WEAK', details: { reason: 'TOO_SHORT' } });
    const common = await ctx.post('/api/auth/change-password', { headers: json, data: { currentPassword: STRONG, newPassword: 'password1234' } });
    expect(common.status()).toBe(400);
    expect(await common.json()).toMatchObject({ code: 'PASSWORD_TOO_WEAK', details: { reason: 'COMMON' } });
    const commonCase = await ctx.post('/api/auth/change-password', { headers: json, data: { currentPassword: STRONG, newPassword: 'PASSWORD1234' } });
    expect((await commonCase.json()).code).toBe('PASSWORD_TOO_WEAK');
  });

  test('PWD-02 change password: no token in the body, other sessions signed out, email sent, old password dead', async () => {
    const { ctx, email } = await newUser('pwd02');
    const other = await newCtx();
    await signIn(other, email);
    const NEW = 'Qa7-New-Counter-Pass#2';
    const res = await ctx.post('/api/auth/change-password', {
      headers: json,
      data: { currentPassword: STRONG, newPassword: NEW, revokeOtherSessions: false },
    });
    expect(res.status(), await res.text()).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/"token"/);
    const tokens = sql(`select token from sessions where "userId" = (select id from users where email='${email}')`).split('\n').filter(Boolean);
    for (const t of tokens) expect(text).not.toContain(t);
    expect((await other.get('/api/me')).status()).toBe(401);
    expect((await ctx.get('/api/me')).status()).toBe(200);
    await waitForEmail(email, /password (was )?changed/i);
    const c1 = await newCtx();
    expect((await signIn(c1, email, STRONG)).status()).toBe(401);
    const c2 = await newCtx();
    expect((await signIn(c2, email, NEW)).status()).toBe(200);
  });

  test('PWD-03 no Better Auth JSON body carries a session token (sign-in, sign-up, sign-out)', async () => {
    const email = email7('pwd03');
    const c = await newCtx();
    const up = await signUp(c, 'QA pwd03', email);
    expect(await up.text()).not.toMatch(/"token"/);
    const inn = await signIn(c, email);
    expect(await inn.text()).not.toMatch(/"token"/);
    const out = await c.post('/api/auth/sign-out', { headers: json, data: {} });
    expect(await out.text()).not.toMatch(/"token"/);
  });
});

test.describe('S7 email verification (AS4) and sign-up enumeration (S1)', () => {
  test('VER-01 unverified owner: invite and subscribe are 403 EMAIL_NOT_VERIFIED; after the link both work', async () => {
    const { ctx, email } = await newUser('ver01');
    await newShop(ctx, 'US');
    expect((await me(ctx)).user.emailVerified).toBe(false);
    const inv = await ctx.post('/api/staff/invites', { headers: json, data: { email: email7('ver01inv'), role: 'FRONT_DESK' } });
    expect(inv.status()).toBe(403);
    expect((await inv.json()).code).toBe('EMAIL_NOT_VERIFIED');
    const co = await ctx.post('/api/billing/checkout', { headers: json, data: { interval: 'MONTH' } });
    expect(co.status()).toBe(403);
    expect((await co.json()).code).toBe('EMAIL_NOT_VERIFIED');
    // Resend the link (callbackURL is forced to the app).
    const resend = await ctx.post('/api/auth/send-verification-email', { headers: json, data: { email, callbackURL: 'https://evil.example/' } });
    expect(resend.status(), await resend.text()).toBe(200);
    const res = await verifyEmail(ctx, email);
    expect(res.status()).toBe(302);
    expect(res.headers()['location']).toMatch(/^http:\/\/localhost:\d+\/\?verified=1$/);
    expect((await me(ctx)).user.emailVerified).toBe(true);
    const inv2 = await ctx.post('/api/staff/invites', { headers: json, data: { email: email7('ver01inv'), role: 'FRONT_DESK' } });
    expect(inv2.status(), await inv2.text()).toBe(201);
  });

  test('VER-02 a bad verification link lands on /sign-in?verifyError=1', async () => {
    const c = await newCtx();
    const r = await c.get('/api/auth/verify-email?token=not-a-token&callbackURL=%2F%3Fverified%3D1', { maxRedirects: 0 });
    expect(r.status()).toBe(302);
    expect(r.headers()['location']).toMatch(/\/sign-in\?verifyError=1$/);
  });

  test('ENUM-01 sign-up with an existing email answers like a new one and mails the owner', async () => {
    const { email } = await newUser('enum01');
    const c = await newCtx();
    const dup = await signUp(c, 'Someone', email);
    const fresh = await signUp(await newCtx(), 'Someone', email7('enum01new'));
    expect(dup.status()).toBe(fresh.status());
    const a = await dup.json();
    const b = await fresh.json();
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect(Object.keys(a.user ?? {}).sort()).toEqual(Object.keys(b.user ?? {}).sort());
    await waitForEmail(email, /tried to create/i);
  });

  test('ENUM-02 sign-in: unknown email and wrong password give the same answer', async () => {
    const { email } = await newUser('enum02');
    const a = await signIn(await newCtx(), email, 'Wrong-Password-77');
    const b = await signIn(await newCtx(), email7('nobody'), 'Wrong-Password-77');
    expect(a.status()).toBe(b.status());
    expect(await a.json()).toEqual(await b.json());
  });

  test('ENUM-03 forgot password: same answer for known and unknown emails', async () => {
    const { email } = await newUser('enum03');
    const a = await (await newCtx()).post('/api/auth/request-password-reset', { headers: json, data: { email } });
    const b = await (await newCtx()).post('/api/auth/request-password-reset', { headers: json, data: { email: email7('nobody') } });
    expect(a.status()).toBe(b.status());
    expect(await a.text()).toBe(await b.text());
  });
});

test('SIGNUP-01 code mode: sign-up without a code or with a bad one → 400 PILOT_CODE_INVALID; weak password → PASSWORD_TOO_WEAK', async () => {
  const c = await newCtx();
  const none = await signUp(c, 'No code', email7('nocode'), STRONG, null);
  expect(none.status()).toBe(400);
  expect((await none.json()).code).toBe('PILOT_CODE_INVALID');
  const bad = await signUp(await newCtx(), 'Bad code', email7('badcode'), STRONG, 'ZZZZ-ZZZZ');
  expect(bad.status()).toBe(400);
  expect((await bad.json()).code).toBe('PILOT_CODE_INVALID');
  const weak = await signUp(await newCtx(), 'Weak', email7('weak'), 'password1234', sharedCode());
  expect(weak.status()).toBe(400);
  expect((await weak.json()).code).toBe('PASSWORD_TOO_WEAK');
});
