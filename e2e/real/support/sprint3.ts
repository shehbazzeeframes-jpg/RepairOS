import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, request as pwRequest, type APIRequestContext } from '@playwright/test';
import { BASE, jsonHeaders, sql } from './stack';
import { call, checkIn, ok, type Json, type Shop2 } from './sprint2';

/** Sprint 3 real-stack helpers. Everything goes through the web origin like Sprints 1–2. */

const ROOT = new URL('../../../', import.meta.url).pathname;

export function shot3(name: string): string {
  return new URL(`../../../docs/qa/sprint3/${name}.png`, import.meta.url).pathname;
}

export function fixture(name: string): Buffer {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
}

/** Reads one variable of the repo-root .env (test setup only). */
export function envVar(name: string): string | undefined {
  const env = readFileSync(`${ROOT}.env`, 'utf8');
  return new RegExp(`^${name}=(.*)$`, 'm').exec(env)?.[1]?.trim().replace(/^"|"$/g, '');
}

// ---------- Tax ----------

/** Sets the default goods+services rate of a fresh single-rate shop (e.g. US 8.875% = 8875). */
export async function setOnlyRate(ctx: APIRequestContext, rateMilliPct: number, name?: string) {
  const rates = (await ok(ctx, 'GET', '/api/shop/tax-rates')).items as Json[];
  const r = rates[0]!;
  return ok(ctx, 'PATCH', `/api/shop/tax-rates/${r.id}`, { rateMilliPct, ...(name ? { name } : {}) });
}

// ---------- Price list ----------

export function price(amountMinor: number, currency: 'USD' | 'GBP' | 'PKR') {
  return { amountMinor, currency };
}

export async function createService(ctx: APIRequestContext, body: Json): Promise<Json> {
  const r = await call(ctx, 'POST', '/api/services', body);
  expect(r.status, `create service: ${JSON.stringify(r.body)}`).toBe(201);
  return r.body;
}

export async function createProduct(ctx: APIRequestContext, body: Json): Promise<Json> {
  const r = await call(ctx, 'POST', '/api/products', body);
  expect(r.status, `create product: ${JSON.stringify(r.body)}`).toBe(201);
  return r.body;
}

// ---------- Ticket lines ----------

export async function items(ctx: APIRequestContext, ticketId: string): Promise<Json> {
  return ok(ctx, 'GET', `/api/tickets/${ticketId}/items`);
}

export async function addLine(ctx: APIRequestContext, ticketId: string, body: Json) {
  const v = (await items(ctx, ticketId)).itemsVersion;
  return call(ctx, 'POST', `/api/tickets/${ticketId}/items`, { itemsVersion: v, ...body });
}

export async function addCustom(
  ctx: APIRequestContext,
  ticketId: string,
  description: string,
  amountMinor: number,
  currency: 'USD' | 'GBP' | 'PKR',
  extra: Json = {},
) {
  const r = await addLine(ctx, ticketId, {
    item: { kind: 'CUSTOM', description, unitPrice: price(amountMinor, currency), ...(extra.taxClass ? { taxClass: extra.taxClass } : {}) },
    ...(extra.quantity ? { quantity: extra.quantity } : {}),
  });
  expect(r.status, `add custom: ${JSON.stringify(r.body)}`).toBe(201);
  return r.body;
}

export async function patchLine(ctx: APIRequestContext, ticketId: string, itemId: string, body: Json) {
  const v = (await items(ctx, ticketId)).itemsVersion;
  return call(ctx, 'PATCH', `/api/tickets/${ticketId}/items/${itemId}`, { itemsVersion: v, ...body });
}

/** A ticket for a customer with a phone (mobile, SMS-preferred) and an email. */
export async function ticketFor(ctx: APIRequestContext, cust: Json, body: Json = {}): Promise<Json> {
  return checkIn(ctx, { newCustomer: cust, ...body });
}

export async function sendQuote(ctx: APIRequestContext, ticketId: string, body: Json = {}) {
  const v = (await items(ctx, ticketId)).itemsVersion;
  return call(ctx, 'POST', `/api/tickets/${ticketId}/quote/send`, { itemsVersion: v, ...body });
}

// ---------- Messaging ----------

export interface OutboxMsg {
  id: string;
  channel: 'email' | 'sms' | 'whatsapp';
  to: string;
  subject: string;
  text: string;
  html: string;
  createdAt: string;
}

export async function outbox(): Promise<OutboxMsg[]> {
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  const res = await ctx.get('/api/dev/outbox');
  const { items } = (await res.json()) as { items: OutboxMsg[] };
  await ctx.dispose();
  return items;
}

/** Polls the dev outbox (the worker sends asynchronously; the scheduler ticks every 15 s). */
export async function waitOutbox(pred: (m: OutboxMsg) => boolean, timeout = 30_000, what = 'outbox message'): Promise<OutboxMsg> {
  let found: OutboxMsg | undefined;
  await expect
    .poll(
      async () => {
        found = (await outbox()).find(pred);
        return !!found;
      },
      { timeout, intervals: [1000, 2000, 3000], message: what },
    )
    .toBe(true);
  return found!;
}

/** Messages of a ticket (API). */
export async function ticketMessages(ctx: APIRequestContext, ticketId: string): Promise<Json[]> {
  return (await ok(ctx, 'GET', `/api/tickets/${ticketId}/messages`)).items as Json[];
}

/** Polls a ticket's messages until one matches. */
export async function waitMessage(ctx: APIRequestContext, ticketId: string, pred: (m: Json) => boolean, timeout = 100_000, what = 'ticket message'): Promise<Json> {
  let found: Json | undefined;
  await expect
    .poll(
      async () => {
        found = (await ticketMessages(ctx, ticketId)).find(pred);
        return !!found;
      },
      { timeout, intervals: [2000, 3000, 5000], message: what },
    )
    .toBe(true);
  return found!;
}

/**
 * Test setup for SMS: the assisted setup (B24) is done by RepairOS staff, so there is no API to activate an account.
 * Requests it through the API (PENDING), then marks it ACTIVE with a subaccount SID, a from number and an auth token
 * encrypted exactly as the API does (`encryptAuthToken` of @repairos/notifications with FIELD_ENCRYPTION_KEY).
 * Returns the webhook key and the plain auth token (for computing X-Twilio-Signature).
 */
export async function activateSms(s: Shop2, fromNumber: string): Promise<{ webhookKey: string; authToken: string; accountSid: string }> {
  const req = await call(s.owner.ctx, 'POST', '/api/shop/messaging-accounts/request', {
    channel: 'SMS',
    businessDetails: { legalName: s.shop.name, contactName: 'QA Owner', contactEmail: s.owner.email, monthlyVolume: 200 },
  });
  expect(req.status, `request SMS: ${JSON.stringify(req.body)}`).toBe(201);
  const accountId = req.body.id as string;
  const authToken = randomBytes(16).toString('hex');
  const accountSid = `AC${randomBytes(16).toString('hex')}`;
  const script = `
    import { parseFieldKeyring } from '@repairos/db';
    import { encryptAuthToken } from './dist/index.js';
    const e = encryptAuthToken(parseFieldKeyring(process.env.FIELD_ENCRYPTION_KEY), process.argv[1], process.argv[2], process.argv[3]);
    console.log(JSON.stringify({ enc: Buffer.from(e.authTokenEnc).toString('hex'), iv: Buffer.from(e.authTokenIv).toString('hex'), tag: Buffer.from(e.authTokenTag).toString('hex'), v: e.authTokenKeyVersion }));`;
  const out = execFileSync('node', ['--input-type=module', '-e', script, s.shop.id, accountId, authToken], {
    cwd: `${ROOT}packages/notifications`,
    env: { ...process.env, FIELD_ENCRYPTION_KEY: envVar('FIELD_ENCRYPTION_KEY') ?? '' },
    encoding: 'utf8',
  });
  const e = JSON.parse(out) as { enc: string; iv: string; tag: string; v: number };
  sql(`UPDATE messaging_accounts SET status='ACTIVE', "subaccountSid"='${accountSid}', "fromNumber"='${fromNumber}',
       "authTokenEnc"='\\x${e.enc}', "authTokenIv"='\\x${e.iv}', "authTokenTag"='\\x${e.tag}', "authTokenKeyVersion"=${e.v}
       WHERE id='${accountId}'`);
  const webhookKey = sql(`SELECT "webhookKey" FROM messaging_accounts WHERE id='${accountId}'`);
  return { webhookKey, authToken, accountSid };
}

/** X-Twilio-Signature: base64(HMAC-SHA1(authToken, url + concat(sorted key+value))). */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

/** The public API URL the API signs against (PUBLIC_WEBHOOK_BASE_URL, dev default API_URL). */
export function publicApiUrl(): string {
  return (envVar('PUBLIC_WEBHOOK_BASE_URL') || envVar('API_URL') || 'http://localhost:4000').replace(/\/+$/, '');
}

export async function postTwilio(webhookKey: string, kind: 'inbound' | 'status', params: Record<string, string>, signature: string | null) {
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  const res = await ctx.post(`/api/webhooks/twilio/${webhookKey}/${kind}`, {
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(signature ? { 'x-twilio-signature': signature } : {}) },
    data: new URLSearchParams(params).toString(),
  });
  const out = { status: res.status(), text: await res.text() };
  await ctx.dispose();
  return out;
}

export async function messagingSettings(ctx: APIRequestContext): Promise<Json> {
  return ok(ctx, 'GET', '/api/shop/messaging-settings');
}

export async function patchMessaging(ctx: APIRequestContext, body: Json): Promise<Json> {
  const v = (await messagingSettings(ctx)).version;
  return ok(ctx, 'PATCH', '/api/shop/messaging-settings', { version: v, ...body });
}

/** Turns quiet hours off (tests run at any time of day). */
export async function noQuietHours(ctx: APIRequestContext) {
  return patchMessaging(ctx, { quietHoursEnabled: false });
}

// ---------- Files ----------

export async function uploadPhoto(
  ctx: APIRequestContext,
  ticketId: string,
  file: { name: string; mimeType: string; buffer: Buffer },
  fields: Record<string, string> = {},
) {
  const res = await ctx.post(`/api/tickets/${ticketId}/attachments`, {
    headers: { origin: BASE },
    multipart: { file, ...fields },
  });
  const text = await res.text();
  let body: Json = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status(), body };
}

export async function stage(ctx: APIRequestContext, purpose: 'TICKET_PHOTO' | 'SIGNATURE', file: { name: string; mimeType: string; buffer: Buffer }) {
  const res = await ctx.post('/api/attachments/staged', { headers: { origin: BASE }, multipart: { file, purpose } });
  const body = await res.json().catch(() => ({}));
  return { status: res.status(), body: body as Json };
}

export const jpeg = (name = 'gps-photo.jpg') => ({ name, mimeType: 'image/jpeg', buffer: fixture('gps-photo.jpg') });

/** JPEG segment markers (APPn ids) and the SOF size: proves EXIF/GPS/XMP are gone. */
export function jpegInfo(buf: Buffer): { apps: string[]; width: number; height: number; hasGpsBytes: boolean } {
  expect(buf[0]).toBe(0xff);
  expect(buf[1]).toBe(0xd8);
  const apps: string[] = [];
  let width = 0;
  let height = 0;
  let i = 2;
  while (i < buf.length - 4) {
    if (buf[i] !== 0xff) break;
    const marker = buf[i + 1]!;
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xe0 && marker <= 0xef) {
      const id = buf.subarray(i + 4, i + 4 + Math.min(len - 2, 30)).toString('latin1').split('\0')[0]!;
      apps.push(`APP${marker - 0xe0}:${id}`);
    }
    if (marker >= 0xc0 && marker <= 0xc2) {
      height = buf.readUInt16BE(i + 5);
      width = buf.readUInt16BE(i + 7);
    }
    if (marker === 0xda) break;
    i += 2 + len;
  }
  return { apps, width, height, hasGpsBytes: buf.includes(Buffer.from('QACamMake')) || buf.includes(Buffer.from('QA-Secret-Software')) };
}

/**
 * Since Sprint 3 (PH6) the customer export is a ZIP: returns the text of its `customer.json` (unzip via a temp file).
 */
export function customerJsonFromExport(zip: Buffer): string {
  const dir = new URL(`../../test-results/zips/`, import.meta.url).pathname;
  mkdirSync(dir, { recursive: true });
  const file = `${dir}${randomBytes(6).toString('hex')}.zip`;
  writeFileSync(file, zip);
  return execFileSync('unzip', ['-p', file, 'customer.json'], { encoding: 'utf8' });
}

export { sql, jsonHeaders };
