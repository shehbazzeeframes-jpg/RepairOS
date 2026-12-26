/**
 * Sprint 7 beta operations (story §6 PB1, PB1.6, PB6, CS1, OB1; BUG-S6-04, BF1/S11) and the support CLIs.
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { BillingDetails, DashboardSummary, MeResponse, SignupConfigResponse, SUPPORT_EMAIL_MAX_ATTEMPTS } from '@repairos/contracts';
import { createPrismaClient, dueSupportEmails, PrismaClient, retrySupportEmails } from '@repairos/db';
import type { EmailProvider } from '@repairos/email';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetTwoFactor, setFlag } from '../src/account/support-actions';
import { createPilotCode, hashPilotCode, listPilotCodes, normalisePilotCode, revokePilotCode } from '../src/beta/pilot-codes';
import { EMAIL_PROVIDER } from '../src/email/email.service';
import { JobsService } from '../src/jobs/jobs.service';
import { emailsTo, inviteTokenFor, lastEmailTo, ownerWithShop } from './fixtures';
import { agentFor, APP_URL, createTestApp, signUp, TEST_PASSWORD, uniqueEmail } from './helpers';
import { secretOf, totp } from './totp';

const SUPPORT = 'support@repairos.test';
let app: NestExpressApplication;
let coded: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;

beforeAll(async () => {
  app = await createTestApp({ supportEmail: SUPPORT });
  coded = await createTestApp({ signupMode: 'code', supportEmail: SUPPORT });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  // The support CLIs connect as the app role (RLS applies), like `pnpm pilot:code`.
  appDb = createPrismaClient(process.env.APP_DATABASE_URL_TEST!);
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await coded?.close();
  await app?.close();
});

const future = () => new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

describe('PB1: sign-up config and pilot codes', () => {
  it('GET /api/public/signup-config is public and cacheable', async () => {
    const res = await request(coded.getHttpServer()).get('/api/public/signup-config').expect(200);
    expect(SignupConfigResponse.parse(res.body)).toEqual({ mode: 'code', earlyAccess: true, supportEmail: SUPPORT });
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect((await request(app.getHttpServer()).get('/api/public/signup-config')).body.mode).toBe('open');
  });

  it('codes are normalised, stored hashed, checked with one answer for every reason', async () => {
    expect(normalisePilotCode(' abcd 2345 ')).toBe('ABCD-2345');
    expect(normalisePilotCode('ab-12')).toBeNull();
    const created = await createPilotCode(appDb, { market: 'GB', uses: '1', expires: future(), complimentaryDays: '30', note: 'Pilot GB 1' });
    expect(created.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const row = await adminDb.pilotCode.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.codeHash).toBe(hashPilotCode(created.code));
    expect(JSON.stringify(row)).not.toContain(created.code);

    const check = (code: string) => request(coded.getHttpServer()).post('/api/pilot-codes/check').set('Origin', APP_URL).send({ code });
    const ok = await check(created.code.toLowerCase().replace('-', ' '));
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ market: 'GB', complimentaryDays: 30 });
    for (const bad of ['ZZZZ-ZZZZ', 'x']) {
      const res = await check(bad);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('PILOT_CODE_INVALID');
    }
    const revoked = await createPilotCode(appDb, { expires: future(), note: 'to revoke' });
    await revokePilotCode(appDb, revoked.code, 'test');
    expect((await check(revoked.code)).body.code).toBe('PILOT_CODE_INVALID');
    expect((await listPilotCodes(appDb)).find((c) => c.id === revoked.id)).toMatchObject({ revoked: true, hint: `…${revoked.code.slice(-4)}` });
  });

  it('code mode: no code → 400; a code reserves one use, locks the country and starts the complimentary period', async () => {
    const plain = await agentFor(coded).post('/api/auth/sign-up/email').send({ name: 'No Code', email: uniqueEmail(), password: TEST_PASSWORD });
    expect(plain.status).toBe(400);
    expect(plain.body.code).toBe('PILOT_CODE_INVALID');

    const { code, id } = await createPilotCode(appDb, { market: 'GB', uses: '1', expires: future(), complimentaryDays: '30', note: 'Pilot GB 2' });
    const agent = agentFor(coded);
    const { userId } = await signUp(agent, 'Pia Pilot', uniqueEmail('pilot'), { pilotCode: code });
    expect((await adminDb.pilotCode.findUniqueOrThrow({ where: { id } })).usedCount).toBe(1);
    expect((await adminDb.user.findUniqueOrThrow({ where: { id: userId } })).pendingPilotCodeId).toBe(id);
    expect((await agent.get('/api/onboarding/defaults').expect(200)).body).toEqual({ lockedCountry: 'GB' });

    const wrongCountry = await agent.post('/api/shops').send({ name: 'Pilot Shop', country: 'US' });
    expect(wrongCountry.status).toBe(400);
    const shop = await agent.post('/api/shops').send({ name: 'Pilot Shop', country: 'GB' }).expect(201);
    const billing = BillingDetails.parse((await agent.get('/api/billing').expect(200)).body);
    expect(billing.status).toBe('COMPLIMENTARY');
    expect(billing.pilotCode).toBe(`…${code.slice(-4)}`);
    expect(billing.complimentaryUntil).toBeTruthy();
    expect((await adminDb.shop.findUniqueOrThrow({ where: { id: shop.body.id } })).pilotCodeId).toBe(id);
    expect((await adminDb.user.findUniqueOrThrow({ where: { id: userId } })).pendingPilotCodeId).toBeNull();
    expect((await agent.get('/api/onboarding/defaults')).body).toEqual({});
    expect(await adminDb.platformAuditLog.count({ where: { userId, action: 'pilot_code.redeemed' } })).toBe(1);

    // Used up: the next sign-up with the same code fails and takes nothing.
    const again = await agentFor(coded).post('/api/auth/sign-up/email').send({ name: 'Late', email: uniqueEmail(), password: TEST_PASSWORD, pilotCode: code });
    expect(again.body.code).toBe('PILOT_CODE_INVALID');
    expect((await adminDb.pilotCode.findUniqueOrThrow({ where: { id } })).usedCount).toBe(1);
  });

  it('a failed sign-up gives the reserved use back', async () => {
    const { code, id } = await createPilotCode(appDb, { uses: '1', expires: future(), note: 'release' });
    const { email } = await signUp(agentFor(coded), 'Already', uniqueEmail('already'), { pilotCode: (await createPilotCode(appDb, { expires: future(), note: 'x' })).code });
    // Existing email: Better Auth creates no user, so the use is released.
    await agentFor(coded).post('/api/auth/sign-up/email').send({ name: 'Dup', email, password: TEST_PASSWORD, pilotCode: code }).expect(200);
    expect((await adminDb.pilotCode.findUniqueOrThrow({ where: { id } })).usedCount).toBe(0);
  });

  it('code mode: an invitee signs up with the invite token instead of a code', async () => {
    const owner = await ownerWithShop(app);
    const email = uniqueEmail('invitee');
    await owner.agent.post('/api/staff/invites').send({ email, role: 'TECHNICIAN' }).expect(201);
    const inviteToken = await inviteTokenFor(email);
    const wrong = await agentFor(coded).post('/api/auth/sign-up/email').send({ name: 'Wrong', email: uniqueEmail(), password: TEST_PASSWORD, inviteToken });
    expect(wrong.body.code).toBe('PILOT_CODE_INVALID');
    await agentFor(coded).post('/api/auth/sign-up/email').send({ name: 'Ina', email, password: TEST_PASSWORD, inviteToken }).expect(200);
  });
});

describe('PB1.6: early access', () => {
  it('stores the request and emails support; the honeypot gets the same 204; 3 per IP per hour', async () => {
    const send = (body: Record<string, unknown>, ip: string) =>
      request(app.getHttpServer()).post('/api/early-access').set('Origin', APP_URL).set('X-Forwarded-For', ip).send(body);
    const email = uniqueEmail('early');
    const body = { name: 'Erin', shopName: 'Erin Repairs', email, country: 'PK', staffCount: '2-5', currentTool: 'Spreadsheet' };
    await send(body, '192.0.2.10').expect(204);
    expect(await adminDb.earlyAccessRequest.count({ where: { email } })).toBe(1);
    const mail = (await emailsTo(SUPPORT)).find((m) => m.subject.includes('Erin Repairs'));
    expect(mail?.text).toContain('Spreadsheet');

    const botEmail = uniqueEmail('bot');
    await send({ ...body, email: botEmail, website: 'http://spam.example' }, '192.0.2.11').expect(204);
    expect(await adminDb.earlyAccessRequest.count({ where: { email: botEmail } })).toBe(0);
    expect((await send({ ...body, staffCount: '100' }, '192.0.2.12')).status).toBe(400);

    await send({ ...body, email: uniqueEmail() }, '192.0.2.13').expect(204);
    await send({ ...body, email: uniqueEmail() }, '192.0.2.13').expect(204);
    await send({ ...body, email: uniqueEmail() }, '192.0.2.13').expect(204);
    const limited = await send({ ...body, email: uniqueEmail() }, '192.0.2.13');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('CS1: contact support', () => {
  const input = { topic: 'BROKEN', message: 'The printer prints blank receipts.', context: { path: '/tickets/abc', appVersion: 'web-1', browser: 'Chrome' } };

  it('stores with server-side context, emails support (reply-to the user) and a copy; 5 per hour', async () => {
    const owner = await ownerWithShop(app);
    const res = await owner.agent.post('/api/support/requests').send(input).expect(201);
    const row = await adminDb.supportRequest.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.shopId).toBe(owner.shopId);
    expect(row.context).toMatchObject({ shopId: owner.shopId, role: 'OWNER', market: 'US', path: '/tickets/abc', appVersion: 'web-1' });
    expect(row.emailedAt).not.toBeNull();
    const toSupport = (await emailsTo(SUPPORT)).find((m) => m.text.includes(res.body.id));
    expect(toSupport?.subject).toMatch(/^\[Support\] Something's broken/);
    expect((await lastEmailTo(owner.email))?.subject).toBe('We got your message');

    expect((await owner.agent.post('/api/support/requests').send({ ...input, message: 'short' })).status).toBe(400);
    // The path is a path only (site.ts SupportRequestContext): a query string (could hold a token) → 400.
    expect((await owner.agent.post('/api/support/requests').send({ ...input, context: { ...input.context, path: '/x?token=secret' } })).status).toBe(400);
    for (let i = 0; i < 4; i++) await owner.agent.post('/api/support/requests').send(input).expect(201);
    const limited = await owner.agent.post('/api/support/requests').send(input);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('works while the shop is read-only', async () => {
    const owner = await ownerWithShop(app);
    await adminDb.shopBilling.updateMany({ where: { shopId: owner.shopId }, data: { trialEndsAt: new Date(Date.now() - 86_400_000) } });
    const me = MeResponse.parse((await owner.agent.get('/api/me')).body);
    expect(me.billing?.mode).toBe('READ_ONLY');
    expect((await owner.agent.post('/api/customers').send({ firstName: 'Blocked', phones: [{ number: '+12025550199' }] })).status).toBe(402);
    await owner.agent.post('/api/support/requests').send(input).expect(201);
  });

  it('OBS-6: a token-bearing page path is stored and emailed with the token replaced by :token', async () => {
    const owner = await ownerWithShop(app);
    const token = 'Zx9TokenTokenToken_-ab';
    const cases: [string, string][] = [
      [`/s/${token}`, '/s/:token'],
      [`/u/${token}`, '/u/:token'],
      [`/invite/${token}`, '/invite/:token'],
      [`/api/auth/reset-password/${token}`, '/api/auth/reset-password/:token'],
      [`//Invite/${token}/`, '/Invite/:token'],
    ];
    for (const [path, stored] of cases) {
      const res = await owner.agent.post('/api/support/requests').send({ ...input, context: { ...input.context, path } }).expect(201);
      const row = await adminDb.supportRequest.findUniqueOrThrow({ where: { id: res.body.id } });
      expect((row.context as { path: string }).path).toBe(stored);
      expect(JSON.stringify(row)).not.toContain(token);
      const mail = (await emailsTo(SUPPORT)).find((m) => m.text.includes(res.body.id));
      expect(mail).toBeDefined();
      expect(mail!.text).toContain(stored);
      expect(JSON.stringify(mail)).not.toContain(token);
    }
  });
});

describe('CS1: unsent support emails are retried daily (bounded attempts)', () => {
  const input = { topic: 'QUESTION', message: 'How do I print a label for a part?', context: { path: '/inventory', appVersion: 'web-1', browser: 'Firefox' } };
  const bounds = { maxAttempts: SUPPORT_EMAIL_MAX_ATTEMPTS, minAgeMinutes: 15, maxAgeDays: 14 };
  const age = (id: string, ms: number) => adminDb.supportRequest.update({ where: { id }, data: { createdAt: new Date(Date.now() - ms) } });
  const HOUR = 3_600_000;

  it('a failed first send still answers 201: the request is stored unsent with 1 attempt, the copy still goes out', async () => {
    const owner = await ownerWithShop(app);
    const provider = app.get<EmailProvider>(EMAIL_PROVIDER);
    const spy = vi.spyOn(provider, 'send').mockRejectedValueOnce(new Error('provider down'));
    try {
      const res = await owner.agent.post('/api/support/requests').send(input).expect(201);
      const row = await adminDb.supportRequest.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(row).toMatchObject({ emailedAt: null, emailAttempts: 1 });
      expect((await lastEmailTo(owner.email))?.subject).toBe('We got your message');
    } finally {
      spy.mockRestore();
    }
  });

  it('the daily job sends due requests (reply-to the user, same email), sets emailedAt, and skips young, old and sent ones', async () => {
    const owner = await ownerWithShop(app);
    const provider = app.get<EmailProvider>(EMAIL_PROVIDER);
    const spy = vi.spyOn(provider, 'send').mockRejectedValue(new Error('provider down'));
    const ids: string[] = [];
    try {
      for (let i = 0; i < 3; i++) ids.push((await owner.agent.post('/api/support/requests').send({ ...input, message: `${input.message} #${i}` }).expect(201)).body.id);
    } finally {
      spy.mockRestore();
    }
    const [due, young, old] = ids as [string, string, string];
    await age(due, HOUR);
    await age(old, 15 * 24 * HOUR);
    const sentOk = (await owner.agent.post('/api/support/requests').send(input).expect(201)).body.id as string;
    await age(sentOk, HOUR);

    const listed = (await dueSupportEmails(appDb, { ...bounds, limit: 500 })).map((r) => r.id);
    expect(listed).toContain(due);
    for (const id of [young, old, sentOk]) expect(listed).not.toContain(id);

    const through = vi.spyOn(provider, 'send');
    let r: Awaited<ReturnType<JobsService['runSupportEmailRetry']>>;
    let messages: Parameters<EmailProvider['send']>[0][];
    try {
      r = await app.get(JobsService).runSupportEmailRetry();
      messages = through.mock.calls.map(([m]) => m);
    } finally {
      through.mockRestore();
    }
    expect(r.sent).toBeGreaterThanOrEqual(1);
    expect(await adminDb.supportRequest.findUniqueOrThrow({ where: { id: due } })).toMatchObject({ emailAttempts: 2, emailedAt: expect.any(Date) });
    expect(await adminDb.supportRequest.findUniqueOrThrow({ where: { id: young } })).toMatchObject({ emailAttempts: 1, emailedAt: null });
    expect(await adminDb.supportRequest.findUniqueOrThrow({ where: { id: old } })).toMatchObject({ emailAttempts: 1, emailedAt: null });
    const sentMessage = messages.find((m) => m.text.includes(`Request ${due}`));
    expect(sentMessage).toMatchObject({ to: SUPPORT, replyTo: owner.email });
    expect(sentMessage?.subject).toMatch(/^\[Support\] Question: How do I print a label for a part\? #0/);
    expect((await emailsTo(SUPPORT)).filter((m) => m.text.includes(`Request ${due}`))).toHaveLength(1);
    // Sent once: a second run does not send it again.
    await app.get(JobsService).runSupportEmailRetry();
    expect((await emailsTo(SUPPORT)).filter((m) => m.text.includes(`Request ${due}`))).toHaveLength(1);
  });

  it('stops after SUPPORT_EMAIL_MAX_ATTEMPTS (the first send counts); every failed try is one attempt', async () => {
    const owner = await ownerWithShop(app);
    const provider = app.get<EmailProvider>(EMAIL_PROVIDER);
    const spy = vi.spyOn(provider, 'send').mockRejectedValueOnce(new Error('provider down'));
    const id = (await owner.agent.post('/api/support/requests').send(input).expect(201)).body.id as string;
    spy.mockRestore();
    await age(id, HOUR);
    const send = vi.fn().mockRejectedValue(new Error('still down'));
    const warn = vi.fn();
    for (let i = 0; i < SUPPORT_EMAIL_MAX_ATTEMPTS + 2; i++) await retrySupportEmails(appDb, { ...bounds, limit: 500, send, logger: { warn } });
    expect(send.mock.calls.filter(([r]) => r.id === id)).toHaveLength(SUPPORT_EMAIL_MAX_ATTEMPTS - 1);
    expect(await adminDb.supportRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ emailAttempts: SUPPORT_EMAIL_MAX_ATTEMPTS, emailedAt: null });
    expect((await dueSupportEmails(appDb, { ...bounds, limit: 500 })).map((r) => r.id)).not.toContain(id);
    // Logs carry the id and the attempt, never the message or an address.
    const calls = warn.mock.calls.filter(([o]) => o.supportRequestId === id);
    expect(calls.every(([, msg]) => msg === 'ALERT support-email-failed')).toBe(true);
    const logged = JSON.stringify(calls);
    expect(logged).toContain('"attempt":2');
    expect(logged).not.toContain(input.message);
    expect(logged).not.toContain(owner.email);
  });

  it('the cross-shop list refuses a tenant transaction; claims run in the request\'s own shop (RLS)', async () => {
    await expect(
      appDb.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.shop_id', 'shop_x', true)`;
        return tx.$queryRaw`SELECT * FROM app_support_emails_due(5, 15, 14, 10)`;
      }),
    ).rejects.toThrow(/daily job/);
    const a = await ownerWithShop(app);
    const provider = app.get<EmailProvider>(EMAIL_PROVIDER);
    const spy = vi.spyOn(provider, 'send').mockRejectedValueOnce(new Error('provider down'));
    const id = (await a.agent.post('/api/support/requests').send(input).expect(201)).body.id as string;
    spy.mockRestore();
    await age(id, HOUR);
    const seen: { id: string; shopId: string; user: unknown }[] = [];
    await retrySupportEmails(appDb, { ...bounds, limit: 500, send: async (r) => void seen.push(r) });
    expect(seen.find((r) => r.id === id)).toMatchObject({ shopId: a.shopId, user: { email: a.email } });
  });
});

describe('OB1: getting started additions and skips', () => {
  it('new items; skip/unskip; tour opened; shop_details and subscribe cannot be skipped', async () => {
    const owner = await ownerWithShop(app);
    const items = async () => DashboardSummary.parse((await owner.agent.get('/api/dashboard').expect(200)).body).gettingStarted!.items;
    let list = await items();
    expect(list.map((i) => i.key)).toEqual(['watch_tour', 'shop_details', 'tax_rates', 'price_list', 'import_customers', 'products', 'invite_team', 'print_test', 'open_register', 'first_ticket', 'two_factor', 'subscribe']);
    await owner.agent.post('/api/onboarding/skips').send({ itemKey: 'import_customers' }).expect(204);
    await owner.agent.post('/api/onboarding/skips').send({ itemKey: 'import_customers' }).expect(204);
    const bad = await owner.agent.post('/api/onboarding/skips').send({ itemKey: 'shop_details' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('ITEM_NOT_SKIPPABLE');
    await owner.agent.post('/api/onboarding/tour-opened').expect(204);
    list = await items();
    expect(list.find((i) => i.key === 'import_customers')).toMatchObject({ done: false, skipped: true });
    expect(list.find((i) => i.key === 'watch_tour')).toMatchObject({ done: true });
    await owner.agent.delete('/api/onboarding/skips/import_customers').expect(204);
    expect((await items()).find((i) => i.key === 'import_customers')?.skipped).toBeUndefined();

    // import_tickets only with the pilot flag.
    await setFlag(appDb, { shop: owner.shopId, flag: 'import.openTickets', on: true, note: 'pilot' });
    expect((await items()).map((i) => i.key)).toContain('import_tickets');

    // A completed import batch marks the import item done; an undone one does not.
    const batch = (status: string) => ({
      shopId: owner.shopId, kind: 'CUSTOMERS', status, fileName: 'c.csv', previewId: randomUUID(), rowCount: 1, mapping: {}, createdByUserId: owner.userId,
      ...(status === 'UNDONE' ? { undoneAt: new Date() } : {}),
    });
    await adminDb.importBatch.create({ data: batch('UNDONE') });
    expect((await items()).find((i) => i.key === 'import_customers')?.done).toBe(false);
    await adminDb.importBatch.create({ data: batch('COMPLETED_WITH_ERRORS') });
    expect((await items()).find((i) => i.key === 'import_customers')?.done).toBe(true);
    expect((await items()).find((i) => i.key === 'import_tickets')?.done).toBe(false);
  });
});

describe('PB6: feature flags', () => {
  it('flags:set per shop is audited and shows in /api/me; --clear goes back to the default', async () => {
    const owner = await ownerWithShop(app);
    expect(MeResponse.parse((await owner.agent.get('/api/me')).body).flags?.['help.videos']).toBe(false);
    const r = await setFlag(appDb, { shop: owner.shopId, flag: 'help.videos', on: true, note: 'videos recorded' });
    expect(r.changed).toHaveLength(1);
    expect(MeResponse.parse((await owner.agent.get('/api/me')).body).flags?.['help.videos']).toBe(true);
    const audit = await adminDb.auditLog.findFirstOrThrow({ where: { shopId: owner.shopId, action: 'flags.changed' } });
    expect(audit.after).toMatchObject({ 'help.videos': true, note: 'videos recorded' });
    await setFlag(appDb, { shop: owner.shopId, flag: 'help.videos', clear: true, note: 'reset' });
    expect(MeResponse.parse((await owner.agent.get('/api/me')).body).flags?.['help.videos']).toBe(false);
    await expect(setFlag(appDb, { shop: owner.shopId, flag: 'nope', on: true, note: 'x' })).rejects.toThrow(/--flag/);
    await expect(setFlag(appDb, { shop: owner.shopId, flag: 'help.videos', on: true, note: '' })).rejects.toThrow(/--note/);
  });

  it('--all-pilots reaches every shop created with a pilot code (SECURITY DEFINER id list)', async () => {
    const { code } = await createPilotCode(appDb, { expires: future(), note: 'all pilots' });
    const agent = agentFor(coded);
    await signUp(agent, 'Pilot Two', uniqueEmail('p2'), { pilotCode: code });
    const shop = await agent.post('/api/shops').send({ name: 'P2', country: 'US' }).expect(201);
    const r = await setFlag(appDb, { allPilots: true, flag: 'import.openTickets', on: true, note: 'pilots' });
    expect(r.shops).toBeGreaterThanOrEqual(1);
    expect(await adminDb.shopFeatureFlag.count({ where: { shopId: shop.body.id, flagKey: 'import.openTickets', enabled: true } })).toBe(1);
  });

  it('FLAGS_FORCE_OFF wins over a shop override', async () => {
    const killed = await createTestApp({ flags: { forceOff: ['security.2faPrompt'], forceOn: [] } });
    try {
      const owner = await ownerWithShop(killed);
      const me = MeResponse.parse((await owner.agent.get('/api/me')).body);
      expect(me.flags?.['security.2faPrompt']).toBe(false);
      expect(me.user.showTwoFactorPrompt).toBe(false);
    } finally {
      await killed.close();
    }
  });
});

describe('AS1.6: pnpm auth:reset-2fa', () => {
  it('removes the secret and backup codes, signs out everywhere, emails and audits', async () => {
    const agent = agentFor(app);
    const { email, userId } = await signUp(agent, 'Lost Phone');
    const enable = await agent.post('/api/auth/two-factor/enable').send({ password: TEST_PASSWORD }).expect(200);
    await agent.post('/api/auth/two-factor/verify-totp').send({ code: totp(secretOf(enable.body.totpURI)) }).expect(200);
    const sent: string[] = [];
    const r = await resetTwoFactor(appDb, { email, note: 'verified by video call', appUrl: APP_URL, supportEmail: SUPPORT, send: async (m) => void sent.push(m.subject) });
    expect(r).toMatchObject({ wasEnabled: true, removed: 1 });
    expect(sent).toEqual(['Two-step verification was reset by RepairOS support']);
    await agent.get('/api/me').expect(401);
    expect((await adminDb.user.findUniqueOrThrow({ where: { id: userId } })).twoFactorEnabled).toBe(false);
    expect(await adminDb.platformAuditLog.count({ where: { userId, action: 'auth.2fa_reset' } })).toBe(1);
    // Signs in with the password only now.
    await agentFor(app).post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
    await expect(resetTwoFactor(appDb, { email, note: '', appUrl: APP_URL, supportEmail: null, send: async () => undefined })).rejects.toThrow(/--note/);
  });
});

describe('BUG-S6-04: checkout refuses a complimentary shop that has nothing to pay', () => {
  it('409 SUBSCRIPTION_NOT_NEEDED with no end date or more than 14 days left; allowed in the last 14 days', async () => {
    const fake = await createTestApp({ billing: { ...(await import('./helpers')).testConfig().billing, provider: 'fake' } });
    try {
      const owner = await ownerWithShop(fake);
      await adminDb.shopBilling.updateMany({ where: { shopId: owner.shopId }, data: { status: 'COMPLIMENTARY', complimentaryUntil: null } });
      const res = await owner.agent.post('/api/billing/checkout').set('Idempotency-Key', randomUUID()).send({ interval: 'month' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SUBSCRIPTION_NOT_NEEDED');
      await adminDb.shopBilling.updateMany({ where: { shopId: owner.shopId }, data: { complimentaryUntil: new Date(Date.now() + 60 * 86_400_000) } });
      expect((await owner.agent.post('/api/billing/checkout').set('Idempotency-Key', randomUUID()).send({ interval: 'month' })).status).toBe(409);
      await adminDb.shopBilling.updateMany({ where: { shopId: owner.shopId }, data: { complimentaryUntil: new Date(Date.now() + 5 * 86_400_000) } });
      expect((await owner.agent.post('/api/billing/checkout').set('Idempotency-Key', randomUUID()).send({ interval: 'month' })).status).toBe(200);
    } finally {
      await fake.close();
    }
  });
});

describe('S11 / SEC-14: shop creation limit is shared across instances (Redis)', () => {
  it('5 per user per hour counted on either instance', async () => {
    const prefix = `rl-shop-${Date.now()}`;
    const a = await createTestApp({ rateLimitPrefix: prefix, shopCreatePerHour: 2, shopOwnedLimit: 10, billing: { ...(await import('./helpers')).testConfig().billing, provider: 'none' } });
    const b = await createTestApp({ rateLimitPrefix: prefix, shopCreatePerHour: 2, shopOwnedLimit: 10, billing: { ...(await import('./helpers')).testConfig().billing, provider: 'none' } });
    try {
      const agentA = agentFor(a);
      const { email } = await signUp(agentA, 'Multi Shop');
      const agentB = agentFor(b);
      await agentB.post('/api/auth/sign-in/email').send({ email, password: TEST_PASSWORD }).expect(200);
      await agentA.post('/api/shops').send({ name: 'One', country: 'US' }).expect(201);
      await agentB.post('/api/shops').send({ name: 'Two', country: 'US' }).expect(201);
      const third = await agentA.post('/api/shops').send({ name: 'Three', country: 'US' });
      expect(third.status).toBe(429);
      expect((await agentB.post('/api/shops').send({ name: 'Four', country: 'US' })).status).toBe(429);
      expect(MeResponse.parse((await agentB.get('/api/me')).body).shopCreation).toMatchObject({ allowed: false, reason: 'RATE' });
    } finally {
      await a.close();
      await b.close();
    }
  });
});
