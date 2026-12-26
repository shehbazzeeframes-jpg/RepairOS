import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, request as pwRequest, type APIRequestContext, type Page } from '@playwright/test';

/** Runs SQL against the QA database as the owner role (test setup only, e.g. to age an invite). */
export function sql(query: string): string {
  const root = new URL('../../../', import.meta.url).pathname;
  const env = readFileSync(`${root}.env`, 'utf8');
  const url = /^DATABASE_URL=(.*)$/m.exec(env)?.[1]?.trim();
  if (!url) throw new Error('DATABASE_URL missing');
  return execFileSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-qtA', '-c', query], {
    encoding: 'utf8',
  }).trim();
}

/** Real-stack helpers. Everything goes through the web origin (Next rewrites /api to the API). */
export const BASE = process.env.REAL_BASE_URL ?? 'http://localhost:3200';
export const PASSWORD = 'Password123!';

export const SEED = {
  owner: 'owner@demo.test',
  manager: 'manager@demo.test',
  frontdesk: 'frontdesk@demo.test',
  tech: 'tech@demo.test',
  former: 'former@demo.test',
  pkOwner: 'owner.pk@demo.test',
  usShopId: 'seed_shop_us_demo',
  usShop: 'Demo Phone Repair',
  pkShop: 'Lahore Mobile Clinic',
} as const;

let counter = 0;
/** A unique, lower-case address for this run. */
export function uniqueEmail(prefix: string): string {
  counter += 1;
  return `${prefix}.${Date.now().toString(36)}${counter}@qa.test`;
}

const jsonHeaders = { 'content-type': 'application/json', origin: BASE };

/** A fresh API client (own cookie jar) signed in as `email`. */
export async function apiAs(email: string, password = PASSWORD): Promise<APIRequestContext> {
  const ctx = await pwRequest.newContext({ baseURL: BASE, extraHTTPHeaders: { origin: BASE } });
  const res = await ctx.post('/api/auth/sign-in/email', {
    data: { email, password },
    headers: jsonHeaders,
  });
  expect(res.status(), `sign in ${email}: ${await res.text()}`).toBe(200);
  return ctx;
}

let signupModeCache: Promise<'code' | 'open'> | null = null;
/** The API's SIGNUP_MODE (G28), from GET /api/public/signup-config; an API without the route is treated as open. */
export function signupMode(): Promise<'code' | 'open'> {
  signupModeCache ??= (async () => {
    const ctx = await pwRequest.newContext({ baseURL: BASE, extraHTTPHeaders: { origin: BASE } });
    try {
      const res = await ctx.get('/api/public/signup-config');
      if (!res.ok()) return 'open';
      return ((await res.json()) as { mode?: string }).mode === 'code' ? 'code' : 'open';
    } finally {
      await ctx.dispose();
    }
  })();
  return signupModeCache;
}

/**
 * Signs up a new account and returns a signed-in API client (BUG-S7QA-06). Since Sprint 7 sign-up never signs in
 * (SEC-06) and, with SIGNUP_MODE=code, needs a pilot code (G28): this reuses the Sprint 7 QA helpers (`sprint7qa.ts`)
 * for the pilot code, the per-client IP and the sign-up/sign-in calls. Imported lazily: sprint7qa.ts imports this file.
 * - `inviteToken`: signs up through an invite instead of a pilot code (PB1.4); the API marks that email verified.
 * - `verify`: follows the verification email (AS4: Invite and Subscribe need a verified email).
 */
export async function signUpApi(
  name: string,
  email: string,
  password = PASSWORD,
  opts: { inviteToken?: string; verify?: boolean } = {},
): Promise<APIRequestContext> {
  const qa = await import('./sprint7qa');
  const ctx = await qa.newCtx();
  const up = opts.inviteToken
    ? await ctx.post('/api/auth/sign-up/email', { headers: jsonHeaders, data: { name, email, password, inviteToken: opts.inviteToken } })
    : await qa.signUp(ctx, name, email, password, (await signupMode()) === 'code' ? qa.sharedCode() : null);
  expect(up.status(), `sign up ${email}: ${await up.text()}`).toBe(200);
  const inRes = await qa.signIn(ctx, email, password);
  expect(inRes.status(), `sign in ${email}: ${await inRes.text()}`).toBe(200);
  if (opts.verify) await qa.verifyEmail(ctx, email);
  return ctx;
}

export async function createShopApi(
  ctx: APIRequestContext,
  name: string,
  country: 'US' | 'GB' | 'PK',
) {
  let res = await ctx.post('/api/shops', { data: { name, country }, headers: jsonHeaders });
  if (res.status() === 403) {
    // Sprint 6 F28: an unpaid owned shop blocks the next one. Older specs only need "a second shop", so pay for the
    // blocking shop through the fake provider (BILLING_PROVIDER=fake) and try again.
    const body = (await res.json()) as { code?: string; details?: { reason?: string; blockingShop?: { id: string } | null } };
    if (body.code === 'SHOP_LIMIT_REACHED' && body.details?.reason === 'UNPAID_SHOP' && body.details.blockingShop) {
      await payForShopApi(ctx, body.details.blockingShop.id);
      res = await ctx.post('/api/shops', { data: { name, country }, headers: jsonHeaders });
    }
  }
  expect(res.status(), `create shop: ${await res.text()}`).toBe(201);
  return (await res.json()) as { id: string; name: string };
}

/** Subscribes `shopId` (made the active shop first) with the fake provider's checkout: checkout → pay → sync. */
export async function payForShopApi(ctx: APIRequestContext, shopId: string) {
  const sw = await ctx.post('/api/me/active-shop', { headers: jsonHeaders, data: { shopId } });
  expect(sw.status(), `active shop: ${await sw.text()}`).toBe(200);
  const co = await ctx.post('/api/billing/checkout', { headers: { ...jsonHeaders, 'idempotency-key': randomUUID() }, data: { interval: 'month' } });
  expect(co.status(), `checkout: ${await co.text()}`).toBe(200);
  const sessionId = new URL(((await co.json()) as { url: string }).url).searchParams.get('session')!;
  const pay = await ctx.post('/api/billing/test/checkout_pay', { headers: jsonHeaders, data: { sessionId } });
  expect(pay.status(), `checkout_pay: ${await pay.text()}`).toBe(200);
  const sync = await ctx.post('/api/billing/sync', { headers: jsonHeaders, data: { sessionId } });
  expect(sync.status(), `sync: ${await sync.text()}`).toBe(200);
  return sessionId;
}

/**
 * A brand-new, verified owner with a brand-new shop (keeps tests independent of each other and of the seed). Verified
 * because the older specs invite staff and subscribe, which Sprint 7 gates on a verified email (AS4).
 */
export async function newOwnerShop(country: 'US' | 'GB' | 'PK', label = 'Owner') {
  const email = uniqueEmail(label.toLowerCase().replace(/\W+/g, ''));
  const name = `${label} ${country}`;
  const ctx = await signUpApi(name, email, PASSWORD, { verify: true });
  const shop = await createShopApi(
    ctx,
    `QA ${country} ${Date.now().toString(36)}${counter}`,
    country,
  );
  return { email, name, ctx, shop };
}

export async function inviteApi(ctx: APIRequestContext, email: string, role: string) {
  return ctx.post('/api/staff/invites', { data: { email, role }, headers: jsonHeaders });
}

export interface OutboxItem {
  id: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  createdAt: string;
}

/** Newest outbox email to `to` matching `subject` (polls: the worker sends asynchronously). */
export async function waitForEmail(
  to: string,
  subject: RegExp,
  after?: string,
): Promise<OutboxItem> {
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  let found: OutboxItem | undefined;
  await expect
    .poll(
      async () => {
        const res = await ctx.get('/api/dev/outbox');
        const { items } = (await res.json()) as { items: OutboxItem[] };
        found = items.find(
          (i) =>
            i.to.toLowerCase() === to.toLowerCase() &&
            subject.test(i.subject) &&
            (!after || i.id !== after),
        );
        return !!found;
      },
      { timeout: 20_000, message: `email to ${to} matching ${subject}` },
    )
    .toBe(true);
  await ctx.dispose();
  return found!;
}

export function inviteLinkFrom(item: OutboxItem): string {
  const m = /https?:\/\/[^\s"<>]+\/invite\/[A-Za-z0-9_-]+/.exec(item.text);
  if (!m) throw new Error(`No invite link in email ${item.id}`);
  return m[0];
}

export function resetLinkFrom(item: OutboxItem): string {
  const m = /https?:\/\/[^\s"<>]+\/reset-password[^\s"<>]*/.exec(item.text);
  if (!m) throw new Error(`No reset link in email ${item.id}`);
  return m[0];
}

/** Invites `email` as `role` from `ownerCtx`, then signs the person up and accepts through the API. */
export async function addMemberApi(
  ownerCtx: APIRequestContext,
  email: string,
  role: string,
  name = 'QA Person',
) {
  const res = await inviteApi(ownerCtx, email, role);
  expect(res.status(), `invite ${email}: ${await res.text()}`).toBe(201);
  const link = inviteLinkFrom(await waitForEmail(email, /invited you to join/));
  const token = link.split('/invite/')[1]!;
  // Through the invite (no pilot code needed in SIGNUP_MODE=code), as a new staff member does.
  const ctx = await signUpApi(name, email, PASSWORD, { inviteToken: token });
  const acc = await ctx.post(`/api/invites/${token}/accept`, { headers: jsonHeaders, data: {} });
  expect(acc.status(), `accept: ${await acc.text()}`).toBeLessThan(300);
  return ctx;
}

/** Invites an existing account and accepts with that account's API client. */
export async function inviteExistingApi(
  ownerCtx: APIRequestContext,
  memberCtx: APIRequestContext,
  email: string,
  role: string,
) {
  const res = await inviteApi(ownerCtx, email, role);
  expect(res.status(), `invite ${email}: ${await res.text()}`).toBe(201);
  const token = inviteLinkFrom(await waitForEmail(email, /invited you to join/)).split(
    '/invite/',
  )[1]!;
  const acc = await memberCtx.post(`/api/invites/${token}/accept`, {
    headers: jsonHeaders,
    data: {},
  });
  expect(acc.status(), `accept: ${await acc.text()}`).toBeLessThan(300);
}

/** Signs in through the real sign-in form. */
export async function uiSignIn(page: Page, email: string, password = PASSWORD) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/\/sign-in/);
}

/** Signs the page's browser context in via the API (shares the context's cookie jar). Faster than the form. */
export async function signInContext(page: Page, email: string, password = PASSWORD) {
  const res = await page.request.post('/api/auth/sign-in/email', {
    data: { email, password },
    headers: jsonHeaders,
  });
  expect(res.status(), `sign in ${email}`).toBe(200);
}

export function toast(page: Page, text: string | RegExp) {
  return page.getByRole('region', { name: 'Notifications' }).getByText(text);
}

export { jsonHeaders };

/** Screenshot evidence path under docs/qa/sprint1/. */
export function shot(name: string): string {
  return new URL(`../../../docs/qa/sprint1/${name}.png`, import.meta.url).pathname;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Audit events for the active shop over the last few days (API requires from/to). */
export async function auditEvents(
  ctx: APIRequestContext,
  extra = '',
): Promise<{ id: string; action: string; [k: string]: unknown }[]> {
  const now = Date.now();
  const from = isoDate(new Date(now - 3 * 86400_000));
  const to = isoDate(new Date(now + 86400_000));
  const res = await ctx.get(`/api/audit-events?from=${from}&to=${to}&limit=100${extra}`);
  expect(res.status(), `audit list: ${await res.text()}`).toBe(200);
  return (await res.json()).items;
}
