import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { expect, request as pwRequest, type APIRequestContext } from '@playwright/test';
import { BASE, sql, waitForEmail } from './stack';

/**
 * Sprint 7 QA helpers (real stack). Sign-up runs in SIGNUP_MODE=code, so new accounts use a pilot code created with
 * the support CLI. Every sign-up sends its own X-Forwarded-For (the API trusts the loopback web proxy), so the
 * 10-per-IP-per-hour pilot-code bucket and the sign-up limit don't run out during a QA run.
 */

export type Ctx = APIRequestContext;
export const ROOT = new URL('../../../', import.meta.url).pathname;
/** Strong enough for the Sprint 7 policy (10+ characters, not on the common list). */
export const STRONG = 'Qa7-Strong-Counter-Pass!';

export function shot7(name: string): string {
  return `${ROOT}docs/qa/sprint7/${name}.png`;
}

/** A random documentation-range client IP for X-Forwarded-For. */
export function fakeIp(): string {
  return `198.51.${randomInt(0, 255)}.${randomInt(1, 254)}`;
}

let n = 0;
export function email7(prefix: string): string {
  n += 1;
  return `${prefix}.${Date.now().toString(36)}${n}@qa7.test`;
}

/** Runs a support CLI (`pnpm pilot:code …`, `pnpm flags:set …`) against the QA database; returns stdout. */
export function cli(script: string, args: string[]): string {
  return execFileSync('pnpm', ['-s', script, ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Creates a pilot code through the CLI and returns it (e.g. "ABCD-2345"). */
export function pilotCode(opts: { market?: 'US' | 'GB' | 'PK'; uses?: number; days?: number; note?: string } = {}): { code: string; id: string } {
  const args = ['--uses', String(opts.uses ?? 1), '--expires', '2027-06-30', '--note', opts.note ?? 'QA sprint 7'];
  if (opts.market) args.push('--market', opts.market);
  if (opts.days) args.push('--complimentary-days', String(opts.days));
  const out = cli('pilot:code', args);
  const code = /"code":\s*"([A-Z0-9-]+)"/.exec(out)?.[1];
  const id = /"id":\s*"([a-z0-9]+)"/.exec(out)?.[1];
  if (!code || !id) throw new Error(`pilot:code output: ${out}`);
  return { code, id };
}

let shared: string | null = null;
/** One multi-use code for accounts the tests only need as "a user". */
export function sharedCode(): string {
  shared ??= pilotCode({ uses: 500, note: 'QA sprint 7 shared' }).code;
  return shared;
}

export const json = { 'content-type': 'application/json', origin: BASE };

export async function newCtx(ip = fakeIp(), extra: Record<string, string> = {}): Promise<Ctx> {
  return pwRequest.newContext({ baseURL: BASE, extraHTTPHeaders: { origin: BASE, 'x-forwarded-for': ip, ...extra } });
}

export async function signUp(ctx: Ctx, name: string, email: string, password = STRONG, pilot: string | null = sharedCode()) {
  return ctx.post('/api/auth/sign-up/email', { headers: json, data: { name, email, password, ...(pilot ? { pilotCode: pilot } : {}) } });
}

export async function signIn(ctx: Ctx, email: string, password = STRONG) {
  return ctx.post('/api/auth/sign-in/email', { headers: json, data: { email, password } });
}

/** A brand-new account, signed in (sign-up never signs in since SEC-06). */
export async function newUser(label = 'qa', opts: { verify?: boolean; pilot?: string | null } = {}) {
  const email = email7(label);
  const ctx = await newCtx();
  const up = await signUp(ctx, `QA ${label}`, email, STRONG, opts.pilot === undefined ? sharedCode() : opts.pilot);
  expect(up.status(), `sign up ${email}: ${await up.text()}`).toBe(200);
  const inRes = await signIn(ctx, email);
  expect(inRes.status(), `sign in ${email}: ${await inRes.text()}`).toBe(200);
  if (opts.verify) await verifyEmail(ctx, email);
  return { ctx, email };
}

/** Follows the verification link from the outbox with the user's own client. */
export async function verifyEmail(ctx: Ctx, email: string) {
  const mail = await waitForEmail(email, /verify|confirm/i);
  const link = /https?:\/\/[^\s"<>]+verify-email\?token=[^\s"<>]+/.exec(mail.text)?.[0];
  expect(link, `verification link in ${mail.subject}`).toBeTruthy();
  const path = link!.replace(/^https?:\/\/[^/]+/, '');
  const res = await ctx.get(path.replace(/&amp;/g, '&'), { maxRedirects: 0 });
  expect([200, 302]).toContain(res.status());
  return res;
}

export async function newShop(ctx: Ctx, country: 'US' | 'GB' | 'PK' = 'US', name = `QA7 ${country} ${Date.now().toString(36)}${++n}`) {
  const res = await ctx.post('/api/shops', { headers: json, data: { name, country } });
  expect(res.status(), `create shop: ${await res.text()}`).toBe(201);
  const body = await res.json();
  const id = (body.id ?? body.shop?.id) as string;
  await switchShop(ctx, id);
  return { id, name };
}

export async function switchShop(ctx: Ctx, shopId: string) {
  const res = await ctx.post('/api/me/active-shop', { headers: json, data: { shopId } });
  expect(res.status(), `switch shop: ${await res.text()}`).toBeLessThan(300);
}

// ---------- TOTP (RFC 6238, SHA-1, 6 digits, 30 s; what Better Auth's twoFactor plugin uses) ----------

function base32Decode(s: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.replace(/=+$/, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error(`bad base32 ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(secretB32: string, at = Date.now(), stepOffset = 0): string {
  const counter = Math.floor(at / 1000 / 30) + stepOffset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32Decode(secretB32)).update(buf).digest();
  const off = h[h.length - 1]! & 0xf;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 1_000_000).padStart(6, '0');
}

const lastUsedStep = new Map<string, number>();
const stepNow = () => Math.floor(Date.now() / 1000 / 30);

/**
 * BUG-S7QA-03: the API accepts each TOTP time step once per user. A right code for a new request: the current step if
 * this secret hasn't used it, else the next one (±1 step is accepted), else waits for the next step (≤ 30 s).
 */
export async function freshTotp(secretB32: string): Promise<string> {
  for (;;) {
    const now = Date.now();
    const current = Math.floor(now / 1000 / 30);
    const target = Math.max(current, (lastUsedStep.get(secretB32) ?? Number.NEGATIVE_INFINITY) + 1);
    if (target <= current + 1) {
      lastUsedStep.set(secretB32, target);
      return totp(secretB32, target * 30_000);
    }
    await new Promise((r) => setTimeout(r, (current + 1) * 30_000 - now + 50));
  }
}

/** The last step `freshTotp` handed out for this secret (undefined if none). */
export function lastTotpStep(secretB32: string): number | undefined {
  return lastUsedStep.get(secretB32);
}

/** Waits until the current TOTP step is at least `step`. */
export async function waitForStep(step: number): Promise<void> {
  while (stepNow() < step) await new Promise((r) => setTimeout(r, step * 30_000 - Date.now() + 50));
}

/** A 6-digit code that is surely wrong right now (not within ±1 step). */
export function wrongCode(secret: string): string {
  const near = new Set([-1, 0, 1].map((o) => totp(secret, Date.now(), o)));
  for (let i = 0; ; i++) {
    const c = String((123456 + i * 7919) % 1_000_000).padStart(6, '0');
    if (!near.has(c)) return c;
  }
}

export function secretOf(totpURI: string): string {
  const s = new URL(totpURI).searchParams.get('secret');
  if (!s) throw new Error(`no secret in ${totpURI}`);
  return s;
}

/** Enrols 2FA for the signed-in ctx and returns the secret and backup codes. */
export async function enrol2fa(ctx: Ctx, password = STRONG) {
  const en = await ctx.post('/api/auth/two-factor/enable', { headers: json, data: { password } });
  expect(en.status(), `enable: ${await en.text()}`).toBe(200);
  const body = (await en.json()) as { totpURI: string; backupCodes: string[] };
  const secret = secretOf(body.totpURI);
  const v = await ctx.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: await freshTotp(secret) } });
  expect(v.status(), `verify-totp: ${await v.text()}`).toBe(200);
  return { secret, backupCodes: body.backupCodes, totpURI: body.totpURI };
}

export function idem(): string {
  return randomUUID();
}

export async function me(ctx: Ctx) {
  const res = await ctx.get('/api/me');
  expect(res.status(), `me: ${await res.text()}`).toBe(200);
  return res.json();
}

export function q(s: string) {
  return sql(s);
}

// ---------- People ----------

/** Invites `role` into the owner's active shop; the person signs up with the invite token (no pilot code needed). */
export async function addMember7(owner: Ctx, role: 'MANAGER' | 'FRONT_DESK' | 'TECHNICIAN', label = role.toLowerCase()) {
  const { inviteLinkFrom } = await import('./stack');
  const email = email7(label.replace(/_/g, ''));
  const inv = await owner.post('/api/staff/invites', { headers: json, data: { email, role } });
  expect(inv.status(), `invite: ${await inv.text()}`).toBe(201);
  const token = inviteLinkFrom(await waitForEmail(email, /invited you to join/)).split('/invite/')[1]!;
  const ctx = await newCtx();
  const up = await ctx.post('/api/auth/sign-up/email', { headers: json, data: { name: `QA ${role}`, email, password: STRONG, inviteToken: token } });
  expect(up.status(), `invitee sign-up: ${await up.text()}`).toBe(200);
  expect((await signIn(ctx, email)).status()).toBe(200);
  const acc = await ctx.post(`/api/invites/${token}/accept`, { headers: json, data: {} });
  expect(acc.status(), `accept: ${await acc.text()}`).toBeLessThan(300);
  return { ctx, email };
}

/** A verified owner with a fresh shop. */
export async function ownerShop(country: 'US' | 'GB' | 'PK' = 'US', label = 'own') {
  const u = await newUser(label, { verify: true });
  const shop = await newShop(u.ctx, country);
  return { ...u, shop };
}

// ---------- Imports ----------

export function csvBuf(rows: (string | number | null)[][]): Buffer {
  const cell = (v: string | number | null) => {
    const s = v === null ? '' : String(v);
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return Buffer.from(rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n', 'utf8');
}

export async function preview(ctx: Ctx, kind: 'customers' | 'tickets', file: Buffer, fields: Record<string, string> = {}, name = `${kind}.csv`) {
  return ctx.post(`/api/imports/${kind}/preview`, {
    headers: { origin: BASE },
    multipart: { file: { name, mimeType: 'text/csv', buffer: file }, ...fields },
  });
}

export async function previewOk(ctx: Ctx, kind: 'customers' | 'tickets', file: Buffer, fields: Record<string, string> = {}) {
  const r = await preview(ctx, kind, file, fields);
  expect(r.status(), `preview: ${await r.text()}`).toBe(200);
  return r.json();
}

export async function previewRows(ctx: Ctx, previewId: string, show = 'all') {
  const r = await ctx.get(`/api/imports/previews/${previewId}/rows?show=${show}&limit=100`);
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()).rows as any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export async function commit(ctx: Ctx, previewId: string, key = idem()) {
  return ctx.post(`/api/imports/previews/${previewId}/commit`, { headers: { ...json, 'Idempotency-Key': key }, data: {} });
}

const FINAL = ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'UNDONE'];
export async function waitBatch(ctx: Ctx, batchId: string, until: string[] = FINAL, timeout = 60_000) {
  let detail: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  await expect
    .poll(
      async () => {
        const r = await ctx.get(`/api/imports/${batchId}`);
        detail = await r.json();
        return until.includes(detail.status);
      },
      { timeout, intervals: [250, 500, 1000], message: `batch ${batchId} → ${until.join('|')}` },
    )
    .toBe(true);
  return detail;
}
