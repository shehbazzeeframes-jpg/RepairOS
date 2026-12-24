import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';
import { jsonHeaders, payForShopApi, sql } from './stack';

/*
 * Sprint 6 real-stack helpers. The stack runs BILLING_PROVIDER=fake (the development default), so a subscription is
 * the same two calls the fake checkout page makes: POST /api/billing/checkout → its `?session=` → test/checkout_pay.
 */


/** Subscribes a shop (the context's active shop, or `shopId`) through the fake provider; returns the session id. */
export async function subscribeApi(ctx: APIRequestContext, opts: { interval?: 'month' | 'year'; shopId?: string } = {}): Promise<string> {
  if (opts.shopId) return payForShopApi(ctx, opts.shopId);
  const res = await ctx.post('/api/billing/checkout', { headers: { ...jsonHeaders, 'idempotency-key': randomUUID() }, data: { interval: opts.interval ?? 'month' } });
  expect(res.status(), `checkout: ${await res.text()}`).toBe(200);
  const u = new URL(((await res.json()) as { url: string }).url);
  expect(u.pathname).toBe('/settings/billing/test-checkout');
  const sessionId = u.searchParams.get('session')!;
  const pay = await ctx.post('/api/billing/test/checkout_pay', { headers: jsonHeaders, data: { sessionId } });
  expect(pay.status(), `checkout_pay: ${await pay.text()}`).toBe(200);
  const sync = await ctx.post('/api/billing/sync', { headers: jsonHeaders, data: { sessionId } });
  expect(sync.status(), `sync: ${await sync.text()}`).toBe(200);
  return sessionId;
}

/** Fake provider test action (staging / development test clock). */
export async function testActionApi(ctx: APIRequestContext, action: string, data: Record<string, unknown> = {}) {
  const res = await ctx.post(`/api/billing/test/${action}`, { headers: jsonHeaders, data });
  expect(res.status(), `${action}: ${await res.text()}`).toBe(200);
  return res.json();
}

/** Moves a trial's end so the TRIAL_ENDING banner shows (banners start at 4 days left). */
export function setTrialDaysLeft(shopId: string, days: number) {
  sql(`update shop_billing set "trialEndsAt" = now() + interval '${days} days' - interval '1 hour', version = version + 1 where "shopId" = '${shopId}'`);
}

/** First non-empty line and last non-empty line of a CSV file (bytes kept for the BOM check). */
export function csvEnds(bytes: Buffer): { bom: boolean; header: string; last: string } {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const lines = bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  return { bom, header: lines[0] ?? '', last: lines[lines.length - 1] ?? '' };
}
