import { expect, test } from '@playwright/test';
import { BASE, sql, waitForEmail } from './support/stack';
import { enrol2fa, freshTotp, json, lastTotpStep, me, newCtx, newShop, newUser, signIn, STRONG, totp, waitForStep, wrongCode } from './support/sprint7qa';

/**
 * Sprint 7 QA (real stack): two-step verification end to end with real TOTP codes (AS1, AS3, review B1).
 * Every test uses a brand-new account so lockouts never leak between tests.
 */

test.describe('S7 2FA (AS1)', () => {
  test('2FA-01 enrol: enable → 10 backup codes, 2FA stays off until the first code, then on + email + audit', async () => {
    const { ctx, email } = await newUser('tfa01');
    await newShop(ctx, 'US');
    const en = await ctx.post('/api/auth/two-factor/enable', { headers: json, data: { password: STRONG } });
    expect(en.status()).toBe(200);
    const body = await en.json();
    expect(body.backupCodes).toHaveLength(10);
    expect(body.totpURI).toMatch(/^otpauth:\/\/totp\/RepairOS/);
    expect(JSON.stringify(body)).not.toMatch(/"token"/);
    // Not on yet (ask 7).
    expect((await me(ctx)).user.twoFactorEnabled).toBe(false);
    const secret = new URL(body.totpURI).searchParams.get('secret')!;
    // Wrong password on enable.
    const bad = await ctx.post('/api/auth/two-factor/enable', { headers: json, data: { password: 'not-my-password-1' } });
    expect(bad.status()).toBeGreaterThanOrEqual(400);
    // Re-enable before confirming overwrites the secret: use the newest one.
    const v = await ctx.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: totp(secret) } });
    expect(v.status(), await v.text()).toBe(200);
    const m = await me(ctx);
    expect(m.user.twoFactorEnabled).toBe(true);
    expect(m.user.backupCodesLeft).toBe(10);
    await waitForEmail(email, /two-step verification (is |was )?(turned )?on/i);
    const uid = m.user.id as string;
    expect(sql(`select count(*) from platform_audit_logs where "userId"='${uid}' and action='auth.2fa_enabled'`)).toBe('1');
    // Secret encrypted at rest: the raw base32 secret is not in the table.
    expect(sql(`select count(*) from two_factors where "userId"='${uid}' and secret like '%${secret}%'`)).toBe('0');
  });

  test('2FA-02 enable while 2FA is on → 409 CONFLICT (review B1)', async () => {
    const { ctx } = await newUser('tfa02');
    await enrol2fa(ctx);
    const again = await ctx.post('/api/auth/two-factor/enable', { headers: json, data: { password: STRONG } });
    expect(again.status()).toBe(409);
    expect((await again.json()).code).toBe('CONFLICT');
  });

  test('2FA-03 sign in with password → twoFactorRedirect (no session), then TOTP completes; trust device off by default', async () => {
    const { ctx, email } = await newUser('tfa03');
    const { secret } = await enrol2fa(ctx);
    const c2 = await newCtx();
    const s = await signIn(c2, email);
    expect(s.status()).toBe(200);
    const sb = await s.json();
    expect(sb.twoFactorRedirect).toBe(true);
    expect(JSON.stringify(sb)).not.toMatch(/token/);
    expect((await c2.get('/api/me')).status()).toBe(401);
    const v = await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: await freshTotp(secret) } });
    expect(v.status(), await v.text()).toBe(200);
    expect(JSON.stringify(await v.json())).not.toMatch(/"token"/);
    expect((await c2.get('/api/me')).status()).toBe(200);
    const cookies = await c2.storageState();
    expect(cookies.cookies.some((c) => /trust_device/.test(c.name))).toBe(false);
    // Signing in again on the same context still asks for a code (no trust cookie).
    await c2.post('/api/auth/sign-out', { headers: json, data: {} });
    const again = await signIn(c2, email);
    expect((await again.json()).twoFactorRedirect).toBe(true);
  });

  test('2FA-04 sign in with a backup code; the code is single-use', async () => {
    const { ctx, email } = await newUser('tfa04');
    const { backupCodes } = await enrol2fa(ctx);
    const c2 = await newCtx();
    expect((await (await signIn(c2, email)).json()).twoFactorRedirect).toBe(true);
    const v = await c2.post('/api/auth/two-factor/verify-backup-code', { headers: json, data: { code: backupCodes[0] } });
    expect(v.status(), await v.text()).toBe(200);
    expect(JSON.stringify(await v.json())).not.toMatch(/"token"/);
    expect((await c2.get('/api/me')).status()).toBe(200);
    expect((await me(c2)).user.backupCodesLeft).toBe(9);
    const c3 = await newCtx();
    await signIn(c3, email);
    const reuse = await c3.post('/api/auth/two-factor/verify-backup-code', { headers: json, data: { code: backupCodes[0] } });
    expect(reuse.status()).toBeGreaterThanOrEqual(400);
    expect((await c3.get('/api/me')).status()).toBe(401);
  });

  test('2FA-05 new backup codes: needs a TOTP code; refuses a backup code and a password alone; old set stops working', async () => {
    const { ctx, email } = await newUser('tfa05');
    const { secret, backupCodes } = await enrol2fa(ctx);
    const noCode = await ctx.post('/api/auth/two-factor/generate-backup-codes', { headers: json, data: { password: STRONG } });
    expect(noCode.status()).toBe(400);
    const withBackup = await ctx.post('/api/auth/two-factor/generate-backup-codes', {
      headers: json,
      data: { password: STRONG, code: backupCodes[1] },
    });
    expect(withBackup.status()).toBe(400);
    const ok = await ctx.post('/api/auth/two-factor/generate-backup-codes', { headers: json, data: { password: STRONG, code: await freshTotp(secret) } });
    expect(ok.status(), await ok.text()).toBe(200);
    const fresh = (await ok.json()).backupCodes as string[];
    expect(fresh).toHaveLength(10);
    const mail = await waitForEmail(email, /backup codes/i);
    for (const c of fresh) expect(mail.text + mail.html).not.toContain(c);
    // The old set no longer signs in.
    const c2 = await newCtx();
    await signIn(c2, email);
    const old = await c2.post('/api/auth/two-factor/verify-backup-code', { headers: json, data: { code: backupCodes[2] } });
    expect(old.status()).toBeGreaterThanOrEqual(400);
    const nw = await c2.post('/api/auth/two-factor/verify-backup-code', { headers: json, data: { code: fresh[0] } });
    expect(nw.status(), await nw.text()).toBe(200);
  });

  test('2FA-06 review blocker sequence fails: password-only new codes, then disable with a backup code', async () => {
    const { ctx } = await newUser('tfa06');
    await enrol2fa(ctx);
    // Attacker with the password and a stolen session: mint codes with the password only…
    const mint = await ctx.post('/api/auth/two-factor/generate-backup-codes', { headers: json, data: { password: STRONG } });
    expect(mint.status()).toBe(400);
    expect(JSON.stringify(await mint.json())).not.toMatch(/backupCodes/);
    // …and a made-up "backup code" can't disable either.
    const dis = await ctx.post('/api/auth/two-factor/disable', { headers: json, data: { password: STRONG, code: 'AAAAA-BBBBB' } });
    expect(dis.status()).toBe(400);
    expect((await me(ctx)).user.twoFactorEnabled).toBe(true);
    // Password only on disable.
    const dis2 = await ctx.post('/api/auth/two-factor/disable', { headers: json, data: { password: STRONG } });
    expect(dis2.status()).toBe(400);
    expect((await me(ctx)).user.twoFactorEnabled).toBe(true);
  });

  test('2FA-07 disable: needs password + current code (TOTP or backup); then sign-in has no 2FA step; email sent', async () => {
    const { ctx, email } = await newUser('tfa07');
    const { secret, backupCodes } = await enrol2fa(ctx);
    const wrongPw = await ctx.post('/api/auth/two-factor/disable', { headers: json, data: { password: 'Wrong-Password-77', code: await freshTotp(secret) } });
    expect(wrongPw.status()).toBeGreaterThanOrEqual(400);
    expect((await me(ctx)).user.twoFactorEnabled).toBe(true);
    const ok = await ctx.post('/api/auth/two-factor/disable', { headers: json, data: { password: STRONG, code: backupCodes[0] } });
    expect(ok.status(), await ok.text()).toBe(200);
    expect((await me(ctx)).user.twoFactorEnabled).toBe(false);
    await waitForEmail(email, /turned off/i);
    const c2 = await newCtx();
    const s = await signIn(c2, email);
    expect(s.status()).toBe(200);
    expect((await s.json()).twoFactorRedirect).toBeFalsy();
    expect((await c2.get('/api/me')).status()).toBe(200);
  });

  test('2FA-08 lockout: 5 wrong sign-in codes → 429 + Retry-After, even the right code is refused; audited without codes', async () => {
    const { ctx, email } = await newUser('tfa08');
    const { secret } = await enrol2fa(ctx);
    const uid = (await me(ctx)).user.id as string;
    const c2 = await newCtx();
    await signIn(c2, email);
    const bad = wrongCode(secret);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: bad } });
      statuses.push(r.status());
    }
    expect(statuses.slice(0, 4).every((s) => s === 401 || s === 400)).toBe(true);
    const locked = await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: totp(secret) } });
    expect(locked.status()).toBe(429);
    expect(Number(locked.headers()['retry-after'])).toBeGreaterThan(800);
    expect((await c2.get('/api/me')).status()).toBe(401);
    // The lock is per user: a fresh challenge from another IP is locked too.
    const c3 = await newCtx();
    await signIn(c3, email);
    const r3 = await c3.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: totp(secret) } });
    expect(r3.status()).toBe(429);
    // The lock also stops the signed-in session-side code checks (shared counter).
    const gen = await ctx.post('/api/auth/two-factor/generate-backup-codes', { headers: json, data: { password: STRONG, code: totp(secret) } });
    expect(gen.status()).toBe(429);
    const audits = sql(`select count(*) from platform_audit_logs where "userId"='${uid}' and action='auth.2fa_failed'`);
    expect(Number(audits)).toBeGreaterThanOrEqual(4);
    expect(sql(`select count(*) from platform_audit_logs where "userId"='${uid}' and data::text like '%${bad}%'`)).toBe('0');
  });

  test('2FA-09 lockout from the session side: 5 wrong codes on disable lock the sign-in step', async () => {
    const { ctx, email } = await newUser('tfa09');
    const { secret } = await enrol2fa(ctx);
    const bad = wrongCode(secret);
    for (let i = 0; i < 5; i++) {
      const r = await ctx.post('/api/auth/two-factor/disable', { headers: json, data: { password: STRONG, code: bad } });
      expect(r.status()).toBe(400);
    }
    const sixth = await ctx.post('/api/auth/two-factor/disable', { headers: json, data: { password: STRONG, code: totp(secret) } });
    expect(sixth.status()).toBe(429);
    expect(sixth.headers()['retry-after']).toBeTruthy();
    const c2 = await newCtx();
    await signIn(c2, email);
    const r = await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: totp(secret) } });
    expect(r.status()).toBe(429);
    expect((await me(ctx)).user.twoFactorEnabled).toBe(true);
  });

  test('2FA-10 TOTP accepts ±1 step of clock skew, refuses ±3', async () => {
    test.setTimeout(150_000);
    const { ctx, email } = await newUser('tfa10');
    const { secret } = await enrol2fa(ctx);
    // BUG-S7QA-03: a step at or before the enrolment code's is refused as a replay, so wait until "now − 1" is newer.
    await waitForStep(lastTotpStep(secret)! + 2);
    const c2 = await newCtx();
    await signIn(c2, email);
    const far = await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: totp(secret, Date.now(), -3) } });
    expect(far.status()).toBeGreaterThanOrEqual(400);
    const near = await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: totp(secret, Date.now(), -1) } });
    expect(near.status(), await near.text()).toBe(200);
  });

  test('2FA-11 2FA routes not on the allow-list are 404 (get-totp-uri, send-otp, list-sessions, get-session)', async () => {
    const { ctx } = await newUser('tfa11');
    await enrol2fa(ctx);
    for (const p of ['/api/auth/two-factor/get-totp-uri', '/api/auth/two-factor/send-otp', '/api/auth/two-factor/verify-otp', '/api/auth/list-sessions', '/api/auth/revoke-sessions']) {
      const r = await ctx.post(p, { headers: json, data: { password: STRONG } });
      expect(r.status(), p).toBe(404);
    }
    for (const p of ['/api/auth/get-session', '/api/auth/list-sessions', '/API/AUTH/get-session', '//api/auth/get-session', '/api/auth/get-session/', '/api/auth/%67et-session']) {
      const r = await ctx.get(`${BASE}${p}`);
      expect(r.status(), p).toBe(404);
      expect(await r.text(), p).not.toMatch(/"token"/);
    }
  });

  test('2FA-12 a wrong password on disable does not use up the backup code sent with it', async () => {
    const { ctx } = await newUser('tfa12');
    const { backupCodes } = await enrol2fa(ctx);
    expect((await me(ctx)).user.backupCodesLeft).toBe(10);
    const r = await ctx.post('/api/auth/two-factor/disable', { headers: json, data: { password: 'Wrong-Password-77', code: backupCodes[0] } });
    expect(r.status()).toBe(400);
    expect((await r.json()).code).toBe('PASSWORD_INCORRECT');
    expect((await me(ctx)).user.twoFactorEnabled).toBe(true);
    expect((await me(ctx)).user.backupCodesLeft, 'backup code burnt by a request that failed on the password').toBe(10);
    // Fixed (BUG-S7QA-02): the same backup code then works with the right password.
    const ok = await ctx.post('/api/auth/two-factor/disable', { headers: json, data: { password: STRONG, code: backupCodes[0] } });
    expect(ok.status(), await ok.text()).toBe(200);
  });

  test('2FA-13 the lockout also stops the backup-code sign-in path', async () => {
    const { ctx, email } = await newUser('tfa13');
    const { secret, backupCodes } = await enrol2fa(ctx);
    const c2 = await newCtx();
    await signIn(c2, email);
    for (let i = 0; i < 5; i++) await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: wrongCode(secret) } });
    const r = await c2.post('/api/auth/two-factor/verify-backup-code', { headers: json, data: { code: backupCodes[0] } });
    expect(r.status()).toBe(429);
    expect((await c2.get('/api/me')).status()).toBe(401);
  });

  test('2FA-14 a TOTP code that was just used cannot be replayed for a second sign-in', async () => {
    test.setTimeout(90_000);
    const { ctx, email } = await newUser('tfa14');
    const { secret } = await enrol2fa(ctx);
    // A step newer than the enrolment code's (fixed BUG-S7QA-03: each step is accepted once).
    const code = await freshTotp(secret);
    const c2 = await newCtx();
    await signIn(c2, email);
    expect((await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code } })).status()).toBe(200);
    const c3 = await newCtx();
    await signIn(c3, email);
    const replay = await c3.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code } });
    expect(replay.status(), 'TOTP replay within the window').toBe(400);
    expect((await c3.get('/api/me')).status()).toBe(401);
    // The next step's code still signs in.
    const next = await c3.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: await freshTotp(secret) } });
    expect(next.status(), await next.text()).toBe(200);
  });

  test('2FA-15 support reset CLI: removes 2FA, signs out everywhere, emails the user, audited with the note', async () => {
    const { ctx, email } = await newUser('tfa15');
    await enrol2fa(ctx);
    const uid = (await me(ctx)).user.id as string;
    const { cli } = await import('./support/sprint7qa');
    cli('auth:reset-2fa', ['--email', email, '--note', 'QA identity checked']);
    expect((await ctx.get('/api/me')).status()).toBe(401);
    await waitForEmail(email, /reset by RepairOS support|two-step verification was reset/i);
    expect(sql(`select count(*) from platform_audit_logs where "userId"='${uid}' and action='auth.2fa_reset'`)).toBe('1');
    const c2 = await newCtx();
    const s = await signIn(c2, email);
    expect((await s.json()).twoFactorRedirect).toBeFalsy();
  });
});
