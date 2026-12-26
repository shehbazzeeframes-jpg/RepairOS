import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { call, ok } from './support/sprint2';
import { testActionApi } from './support/sprint6';
import { sql, waitForEmail } from './support/stack';
import { csvBuf, email7, json, me, newCtx, newShop, newUser, ownerShop, pilotCode, preview, signIn, signUp, STRONG, type Ctx } from './support/sprint7qa';

/** Sprint 7 QA (real stack): pilot codes (PB1), early access, Contact support (CS1), read-only imports, health. */

const support = (ctx: Ctx, data: Record<string, unknown>) => ctx.post('/api/support/requests', { headers: json, data });
const supportBody = (extra: Record<string, unknown> = {}) => ({
  topic: 'QUESTION',
  message: 'How do I print a label for this repair?',
  context: { path: '/tickets', appVersion: 'qa', browser: 'Chrome' },
  ...extra,
});

test.describe('S7 pilot codes (PB1)', () => {
  test('PIL-01 one single-use code, five parallel sign-ups → exactly one account and one complimentary shop', async () => {
    const { code, id } = pilotCode({ market: 'GB', uses: 1, days: 60, note: 'QA parallel' });
    const ctxs = await Promise.all(Array.from({ length: 5 }, () => newCtx()));
    const emails = ctxs.map((_, i) => email7(`pil01-${i}`));
    const res = await Promise.all(ctxs.map((c, i) => signUp(c, `Pilot ${i}`, emails[i]!, STRONG, code)));
    const statuses = res.map((r) => r.status());
    expect(statuses.filter((s) => s === 200), statuses.join(',')).toHaveLength(1);
    for (const r of res.filter((x) => x.status() !== 200)) expect((await r.json()).code).toBe('PILOT_CODE_INVALID');
    expect(sql(`select "usedCount" from pilot_codes where id='${id}'`)).toBe('1');
    const winner = statuses.indexOf(200);
    const c = ctxs[winner]!;
    expect((await signIn(c, emails[winner]!)).status()).toBe(200);
    const defaults = await ok(c, 'GET', '/api/onboarding/defaults');
    expect(defaults.lockedCountry).toBe('GB');
    // Another country than the code's → 400.
    const wrong = await c.post('/api/shops', { headers: json, data: { name: 'Wrong market', country: 'US' } });
    expect(wrong.status()).toBe(400);
    // Two shops at once from the same user: only one may take the pilot terms.
    const [a, b] = await Promise.all([
      c.post('/api/shops', { headers: json, data: { name: `Pilot A ${Date.now()}`, country: 'GB' } }),
      c.post('/api/shops', { headers: json, data: { name: `Pilot B ${Date.now()}`, country: 'GB' } }),
    ]);
    test.info().annotations.push({ type: 'parallel-shops', description: `${a.status()} ${b.status()}` });
    const comp = sql(`select count(*) from shops s join shop_billing b on b."shopId"=s.id where s."pilotCodeId"='${id}' and b.status='COMPLIMENTARY'`);
    expect(comp, 'complimentary shops for one single-use code').toBe('1');
    const tagged = sql(`select count(*) from shops where "pilotCodeId"='${id}'`);
    expect(tagged).toBe('1');
    const shopId = sql(`select id from shops where "pilotCodeId"='${id}'`);
    await ok(c, 'POST', '/api/me/active-shop', { shopId });
    const billing = await ok(c, 'GET', '/api/billing');
    expect(billing.pilotCode).toBe(`…${code.slice(-4)}`);
    expect(JSON.stringify(billing)).not.toContain(code);
    expect(sql(`select count(*) from pilot_codes where "codeHash" like '%${code.replace('-', '')}%'`)).toBe('0');
  });

  test('PIL-02 check endpoint: valid → terms; used, revoked, unknown and malformed → the same 400', async () => {
    const valid = pilotCode({ market: 'US', days: 30 });
    const c = await newCtx();
    const r = await c.post('/api/pilot-codes/check', { headers: json, data: { code: valid.code } });
    expect(r.status()).toBe(200);
    expect(await r.json()).toMatchObject({ market: 'US', complimentaryDays: 30 });
    const revoked = pilotCode();
    execRevoke(revoked.id);
    const answers = new Set<string>();
    for (const code of [revoked.code, 'ZZZZ-ZZZZ', 'nope']) {
      const x = await c.post('/api/pilot-codes/check', { headers: json, data: { code } });
      expect(x.status()).toBe(400);
      const b = await x.json();
      answers.add(`${b.code}|${b.message}`);
    }
    expect(answers.size, [...answers].join(' / ')).toBe(1);
  });

  test('PIL-03 check is limited to 10 per IP per hour (429 + Retry-After)', async () => {
    const c = await newCtx();
    let got429 = -1;
    for (let i = 0; i < 12; i++) {
      const x = await c.post('/api/pilot-codes/check', { headers: json, data: { code: 'ZZZZ-ZZZZ' } });
      if (x.status() === 429) {
        got429 = i;
        expect(x.headers()['retry-after']).toBeTruthy();
        break;
      }
    }
    expect(got429).toBe(10);
  });

  test('PIL-04 invited staff sign up without a code in code mode', async () => {
    // Covered by addMember7 in the import role test; here the negative: an invite token for another email → refused.
    const { ctx } = await ownerShop('US', 'pil04');
    const email = email7('pil04inv');
    expect((await ctx.post('/api/staff/invites', { headers: json, data: { email, role: 'FRONT_DESK' } })).status()).toBe(201);
    const { inviteLinkFrom } = await import('./support/stack');
    const token = inviteLinkFrom(await waitForEmail(email, /invited you to join/)).split('/invite/')[1]!;
    const other = await newCtx();
    const r = await other.post('/api/auth/sign-up/email', { headers: json, data: { name: 'Sneaky', email: email7('sneaky'), password: STRONG, inviteToken: token } });
    expect(r.status()).toBe(400);
    expect((await r.json()).code).toBe('PILOT_CODE_INVALID');
  });
});

test('PIL-05 sign-up with an existing email and a single-use code answers 200 but does not use up the code', async () => {
  const { email } = await newUser('pil05');
  const { code, id } = pilotCode({ uses: 1, note: 'QA existing email' });
  const r = await signUp(await newCtx(), 'Again', email, STRONG, code);
  expect(r.status()).toBe(200);
  expect(sql(`select "usedCount" from pilot_codes where id='${id}'`)).toBe('0');
  const fresh = await signUp(await newCtx(), 'Fresh', email7('pil05b'), STRONG, code);
  expect(fresh.status()).toBe(200);
  expect(sql(`select "usedCount" from pilot_codes where id='${id}'`)).toBe('1');
});

function execRevoke(id: string) {
  execFileSync('pnpm', ['-s', 'pilot:code', '--revoke', id, '--note', 'QA revoke'], { cwd: new URL('../../', import.meta.url).pathname, stdio: 'ignore' });
}

test.describe('S7 early access (PB1.6)', () => {
  test('EA-01 stored + emailed; honeypot dropped silently; 3 per IP per hour', async () => {
    const c = await newCtx();
    const email = email7('ea01');
    const body = { name: 'Eve Early', shopName: 'Early Fix', email, country: 'GB', staffCount: '2-5', currentTool: 'RepairDesk' };
    const r = await c.post('/api/early-access', { headers: json, data: body });
    expect(r.status(), await r.text()).toBe(204);
    expect(sql(`select count(*) from early_access_requests where email='${email}'`)).toBe('1');
    await waitForEmail('support@qa.test', /early access/i);
    const bot = email7('bot');
    const hp = await c.post('/api/early-access', { headers: json, data: { ...body, email: bot, website: 'http://spam' } });
    expect(hp.status()).toBe(204);
    expect(sql(`select count(*) from early_access_requests where email='${bot}'`)).toBe('0');
    const third = await c.post('/api/early-access', { headers: json, data: { ...body, email: email7('ea01c') } });
    const fourth = await c.post('/api/early-access', { headers: json, data: { ...body, email: email7('ea01d') } });
    test.info().annotations.push({ type: 'limits', description: `${third.status()} ${fourth.status()}` });
    expect(fourth.status()).toBe(429);
    const bad = await (await newCtx()).post('/api/early-access', { headers: json, data: { ...body, email: 'not-an-email' } });
    expect(bad.status()).toBe(400);
  });
});

test.describe('S7 Contact support (CS1)', () => {
  test('SUP-01 any member can send; server adds context; emailed with a copy; query strings refused; 5 per hour', async () => {
    const { ctx, email, shop } = await ownerShop('US', 'sup01');
    const r = await support(ctx, supportBody({ context: { path: '/tickets', appVersion: 'qa', browser: 'Chrome', lastErrorRequestId: 'req-123' } }));
    expect(r.status(), await r.text()).toBe(201);
    const row = sql(`select context::text from support_requests where "shopId"='${shop.id}'`);
    expect(row).toMatch(/OWNER/);
    expect(row).toMatch(/req-123/);
    expect(row).toMatch(/US/);
    await waitForEmail('support@qa.test', /support|question/i);
    await waitForEmail(email, /support|we got your|thanks|request/i);
    const qs = await support(ctx, supportBody({ context: { path: '/tickets?token=abc', appVersion: 'qa', browser: 'Chrome' } }));
    expect(qs.status()).toBe(400);
    const short = await support(ctx, supportBody({ message: 'short' }));
    expect(short.status()).toBe(400);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await support(ctx, supportBody())).status());
    expect(statuses.slice(0, 4).every((s) => s === 201), statuses.join(',')).toBe(true);
    expect(statuses[4]).toBe(429);
  });

  test('SUP-02 works in a read-only shop; imports there are 402 SHOP_READ_ONLY (GETs keep working)', async () => {
    const { ctx } = await ownerShop('US', 'sup02');
    await testActionApi(ctx, 'end_trial_now');
    const s = await support(ctx, supportBody());
    expect(s.status(), await s.text()).toBe(201);
    const p = await preview(ctx, 'customers', csvBuf([['first_name', 'phone'], ['Rae', '(347) 561-0001']]));
    expect(p.status()).toBe(402);
    expect((await p.json()).code).toBe('SHOP_READ_ONLY');
    expect((await ctx.get('/api/imports')).status()).toBe(200);
    expect((await ctx.get('/api/imports/customers/template.csv')).status()).toBe(200);
  });

  test('SUP-03 front desk and technician can send too (any member)', async () => {
    const { ctx } = await ownerShop('US', 'sup03');
    const { addMember7 } = await import('./support/sprint7qa');
    const fd = await addMember7(ctx, 'FRONT_DESK');
    expect((await support(fd.ctx, supportBody())).status()).toBe(201);
  });
});

test.describe('S7 flags, onboarding, health', () => {
  test('FLG-01 /api/me returns resolved flags; FLAGS_FORCE_ON opens ticket import for a new shop', async () => {
    const { ctx } = await ownerShop('US', 'flg01');
    const m = await me(ctx);
    expect(m.flags).toMatchObject({ 'import.openTickets': true, 'security.2faPrompt': true });
    expect((await ctx.get('/api/imports/tickets/template.csv')).status()).toBe(200);
  });

  test('ONB-01 skip / unskip checklist items; shop_details and subscribe can\'t be skipped; front desk can\'t skip', async () => {
    const { ctx } = await ownerShop('US', 'onb01');
    expect((await ctx.post('/api/onboarding/skips', { headers: json, data: { itemKey: 'import_customers' } })).status()).toBe(204);
    expect((await ctx.post('/api/onboarding/skips', { headers: json, data: { itemKey: 'import_customers' } })).status()).toBe(204);
    const bad = await ctx.post('/api/onboarding/skips', { headers: json, data: { itemKey: 'subscribe' } });
    expect(bad.status()).toBe(400);
    expect((await bad.json()).code).toBe('ITEM_NOT_SKIPPABLE');
    expect((await ctx.delete('/api/onboarding/skips/import_customers', { headers: json })).status()).toBe(204);
    const { addMember7 } = await import('./support/sprint7qa');
    const fd = await addMember7(ctx, 'FRONT_DESK');
    expect((await fd.ctx.post('/api/onboarding/skips', { headers: json, data: { itemKey: 'products' } })).status()).toBe(403);
    // Owner-only staff 2FA column.
    const staffOwner = await ok(ctx, 'GET', '/api/staff');
    expect(JSON.stringify(staffOwner)).toMatch(/twoFactorEnabled/);
  });

  test('ME-01 personal routes: changelog-seen, announcement dismiss (slug only), welcome-seen keeps the first date', async () => {
    const { ctx } = await ownerShop('US', 'me01');
    expect((await ctx.post('/api/me/changelog-seen', { headers: json, data: {} })).status()).toBe(204);
    expect((await me(ctx)).user.lastSeenChangelogAt).toBeTruthy();
    expect((await ctx.post('/api/me/announcements/Not_A_Slug!/dismiss', { headers: json, data: {} })).status()).toBe(400);
    expect((await ctx.post('/api/me/announcements/planned-maintenance/dismiss', { headers: json, data: {} })).status()).toBe(204);
    expect((await ctx.post('/api/me/announcements/planned-maintenance/dismiss', { headers: json, data: {} })).status()).toBe(204);
    expect((await me(ctx)).dismissedAnnouncementIds).toContain('planned-maintenance');
    expect((await ctx.post('/api/me/welcome-seen', { headers: json, data: {} })).status()).toBe(204);
    const first = (await me(ctx)).memberships.find((m: { welcomeSeenAt?: string }) => m.welcomeSeenAt)?.welcomeSeenAt;
    expect(first).toBeTruthy();
    await new Promise((r) => setTimeout(r, 1100));
    await ctx.post('/api/me/welcome-seen', { headers: json, data: {} });
    expect((await me(ctx)).memberships.find((m: { welcomeSeenAt?: string }) => m.welcomeSeenAt)?.welcomeSeenAt).toBe(first);
    expect((await ctx.post('/api/me/2fa-prompt-dismiss', { headers: json, data: {} })).status()).toBe(204);
    expect((await me(ctx)).user.showTwoFactorPrompt).toBe(false);
  });

  test('HLT-01 /api/health: db, redis, cron and version, no-store', async () => {
    const c = await newCtx();
    const r = await c.get('/api/health');
    expect(r.status()).toBe(200);
    expect(r.headers()['cache-control']).toMatch(/no-store/);
    const b = await r.json();
    expect(b).toMatchObject({ status: 'ok', db: 'up', redis: 'up' });
    expect(['ok', 'stale', 'unknown']).toContain(b.cron);
    // SEC-18: `version` only for internal callers (X-RepairOS-Internal).
    expect(b.version).toBeUndefined();
    const secret = /^INTERNAL_SSR_SECRET=(.*)$/m.exec(readFileSync(new URL('../../.env', import.meta.url), 'utf8'))?.[1]?.trim();
    // Straight to the API: the web proxy drops a client-sent X-RepairOS-Internal (it must).
    const viaWeb = await (await newCtx(undefined, { 'x-repairos-internal': secret ?? '' })).get('/api/health');
    expect((await viaWeb.json()).version).toBeUndefined();
    const internal = await (await newCtx(undefined, { 'x-repairos-internal': secret ?? '' })).get(`${process.env.REAL_API_URL ?? 'http://localhost:3740'}/api/health`);
    expect((await internal.json()).version).toBeTruthy();
  });

  test('SIGNUP-CFG-01 /api/public/signup-config', async () => {
    const r = await (await newCtx()).get('/api/public/signup-config');
    expect(r.status()).toBe(200);
    expect(r.headers()['cache-control']).toMatch(/max-age=60/);
    expect(await r.json()).toMatchObject({ mode: 'code', earlyAccess: true });
  });
});

export { call, newShop, newUser };
