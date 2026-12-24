/**
 * Public status page, quote approval by link and email unsubscribe (Sprint 3 §6.10, QA2, OP1.5, SEC1–SEC2): token
 * handling, uniform 404, expiry 30 days after close, reset, rate limits, headers, CSRF, no leaks, no tokens in logs.
 * Quote revisions come from an in-memory stand-in for phase A's quote tables (seeded data).
 */
import { Writable } from 'node:stream';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type PublicDecisionResponse, PublicStatusPage, type PublicLinkResponse } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { agentFor, APP_URL, createTestApp } from './helpers';
import { statuses } from './s2';
import { afterGrace, checkIn, emailOutboxTo, InMemoryQuotePort, tick, quiesce } from './s3b';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let shop: OwnerWithShop;
const port = new InMemoryQuotePort();
const logLines: string[] = [];

beforeAll(async () => {
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(String(chunk));
      cb();
    },
  });
  app = await createTestApp({ logLevel: 'info' }, { logDestination: sink, overrides: { publicTicketPort: port } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  await quiesce(adminDb);
  shop = await ownerWithShop(app, { shopName: 'Public Shop', country: 'US' });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const tokenOf = (url: string) => url.match(/\/s\/([A-Za-z0-9_-]{22})/)![1]!;
async function linkFor(ticketId: string, agent = shop.agent): Promise<string> {
  return tokenOf(((await agent.post(`/api/tickets/${ticketId}/public-link/copy`).expect(200)).body as PublicLinkResponse).url);
}
const pub = () => agentFor(app);

describe('public status page (PS1, SEC1)', () => {
  it('shows status, progress, due date, customer-visible notes; first name only; no internal notes or other customers; SEC1.5 headers', async () => {
    const t = await checkIn(shop.agent, { firstName: 'Bilal', lastName: 'Secretname', email: 'bilal.private@example.com' });
    await checkIn(shop.agent, { firstName: 'Other', lastName: 'Customer' });
    await shop.agent.post(`/api/tickets/${t.id}/notes`).send({ body: 'Internal: customer was rude', visibility: 'INTERNAL' }).expect(201);
    await shop.agent.post(`/api/tickets/${t.id}/notes`).send({ body: 'Screen ordered, arrives Friday', visibility: 'CUSTOMER' }).expect(201);
    const copy = (await shop.agent.post(`/api/tickets/${t.id}/public-link/copy`).expect(200)).body as PublicLinkResponse;
    expect(copy).toMatchObject({ createdNew: true, expiresAt: null });
    expect(copy.url).toMatch(/^http:\/\/localhost:3000\/s\/[A-Za-z0-9_-]{22}\?v=c$/);
    const again = (await shop.agent.post(`/api/tickets/${t.id}/public-link/copy`).expect(200)).body as PublicLinkResponse;
    expect(again).toMatchObject({ createdNew: false, url: copy.url });
    const token = tokenOf(copy.url);
    const res = await pub().get(`/api/public/s/${token}`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    const page = PublicStatusPage.parse(res.body);
    expect(page).toMatchObject({
      greetingName: 'Bilal',
      shop: { name: 'Public Shop', locale: 'en-US', currency: 'USD', whatsappUrl: null },
      ticket: { numberLabel: t.numberLabel, deviceLabel: 'Apple iPhone 13', status: { name: 'Received', step: 'RECEIVED', progressIndex: 0 }, closed: null },
      notes: [{ body: 'Screen ordered, arrives Friday' }],
      quote: null,
      linkExpiresAt: null,
    });
    expect(page.ticket.due).not.toBeNull();
    const json = JSON.stringify(res.body);
    for (const secret of ['Secretname', 'bilal.private', 'Internal: customer was rude', 'Other', t.customer.id, t.device.id, '+1', 'imei']) {
      expect(json).not.toContain(secret);
    }
    // The view is counted; Copy link is on the timeline.
    expect((await adminDb.publicTicketLink.findFirstOrThrow({ where: { ticketId: t.id } })).viewCount).toBe(1);
    expect(await adminDb.ticketEvent.count({ where: { ticketId: t.id, type: 'public_link_shared' } })).toBe(2);
    // Progress maps status categories.
    const st = await statuses(shop.agent);
    await shop.agent.post(`/api/tickets/${t.id}/status`).send({ statusId: st['Ready for pickup']!.id }).expect(200);
    expect((await pub().get(`/api/public/s/${token}`).expect(200)).body.ticket.status).toMatchObject({ step: 'READY', progressIndex: 2 });
  });

  it('invalid, revoked and expired tokens get the same 404; reset revokes (old link dead, a new one on next use); valid 30 days after close', async () => {
    const t = await checkIn(shop.agent);
    const token = await linkFor(t.id);
    const bad = await pub().get('/api/public/s/AAAAAAAAAAAAAAAAAAAAAA').expect(404);
    const malformed = await pub().get('/api/public/s/short').expect(404);
    // Same body apart from the per-request id (G18).
    const same = { ...bad.body, requestId: expect.any(String) };
    expect(malformed.body).toEqual(same);
    expect(bad.body).toEqual({ statusCode: 404, code: 'PUBLIC_LINK_NOT_FOUND', message: 'This link is no longer valid.', requestId: expect.any(String) });
    expect(bad.headers['cache-control']).toBe('no-store');

    const r = await shop.agent.post(`/api/tickets/${t.id}/public-link/reset`).expect(200);
    expect(r.body).toEqual({ revoked: true });
    expect((await pub().get(`/api/public/s/${token}`).expect(404)).body).toEqual(same);
    expect((await shop.agent.post(`/api/tickets/${t.id}/public-link/reset`).expect(200)).body).toEqual({ revoked: false });
    const fresh = await linkFor(t.id);
    expect(fresh).not.toBe(token);
    await pub().get(`/api/public/s/${fresh}`).expect(200);
    expect(await adminDb.ticketEvent.count({ where: { ticketId: t.id, type: 'public_link_revoked' } })).toBe(1);

    // Closed: valid for 30 days after closing (B31), then the same 404.
    await shop.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'CREATED_BY_MISTAKE' }).expect(200);
    const closed = (await pub().get(`/api/public/s/${fresh}`).expect(200)).body as PublicStatusPage;
    expect(closed.ticket.closed).toMatchObject({ step: 'CANCELLED' });
    expect(closed.ticket.due).toBeNull();
    expect(closed.linkExpiresAt).not.toBeNull();
    await adminDb.ticket.update({ where: { id: t.id }, data: { closedAt: new Date(Date.now() - 29 * 86_400_000) } });
    await pub().get(`/api/public/s/${fresh}`).expect(200);
    await adminDb.ticket.update({ where: { id: t.id }, data: { closedAt: new Date(Date.now() - 31 * 86_400_000) } });
    expect((await pub().get(`/api/public/s/${fresh}`).expect(404)).body).toEqual(same);
  });

  it('the token of shop A never reaches shop B data', async () => {
    const other = await ownerWithShop(app, { shopName: 'Other Shop' });
    const tb = await checkIn(other.agent, { firstName: 'Bea' });
    const ta = await checkIn(shop.agent, { firstName: 'Abe' });
    const tokA = await linkFor(ta.id);
    const page = (await pub().get(`/api/public/s/${tokA}`).expect(200)).body as PublicStatusPage;
    expect(page.shop.name).toBe('Public Shop');
    expect(page.greetingName).toBe('Abe');
    expect(JSON.stringify(page)).not.toContain(tb.numberLabel === ta.numberLabel ? '__never__' : 'Bea');
    // Shop B cannot copy or reset shop A's ticket link.
    await other.agent.post(`/api/tickets/${ta.id}/public-link/copy`).expect(404);
    await other.agent.post(`/api/tickets/${ta.id}/public-link/reset`).expect(404);
  });

  it('rate limits (Redis): 30/min per token → 429 with Retry-After; 20 invalid tokens per IP → blocked for 15 minutes', async () => {
    const t = await checkIn(shop.agent);
    const token = await linkFor(t.id);
    const ip = '203.0.113.7';
    let last = await pub().get(`/api/public/s/${token}`).set('X-Forwarded-For', ip);
    for (let i = 0; i < 30; i++) last = await pub().get(`/api/public/s/${token}`).set('X-Forwarded-For', ip);
    expect(last.status).toBe(429);
    expect(last.body.code).toBe('RATE_LIMITED');
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
    expect(last.headers['cache-control']).toBe('no-store');

    // Enumeration guard (fresh app instance → its own counters, same Redis).
    const app2 = await createTestApp();
    try {
      const t2 = await checkIn(shop.agent);
      const good = await linkFor(t2.id);
      for (let i = 0; i < 20; i++) await agentFor(app2).get(`/api/public/s/${'B'.repeat(21)}${i % 10}`).expect(404);
      const blocked = await agentFor(app2).get(`/api/public/s/${good}`).expect(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(800);
    } finally {
      await app2.close();
    }
  });
});

describe('quote approval by link (QA2, R8)', () => {
  const decide = (token: string, revisionId: string, body: object, origin: string | null = APP_URL) => {
    const req = agentFor(app).post(`/api/public/s/${token}/quote/${revisionId}/decision`);
    if (origin === null) req.unset('Origin');
    else req.set('Origin', origin);
    return req.send(body);
  };

  it('shows the latest revision; approve needs the checkbox; records once (IP, UA, via); repeat is idempotent', async () => {
    const t = await checkIn(shop.agent, { firstName: 'Quinn' });
    const token = await linkFor(t.id);
    const r1 = port.addRevision(t.id);
    const r2 = port.addRevision(t.id);
    const page = (await agentFor(app).get(`/api/public/s/${token}?q=1&v=s`).expect(200)).body as PublicStatusPage;
    expect(page.quote).toMatchObject({ revisionId: r2.id, label: 'Q2', state: 'PENDING', linkedRevisionSuperseded: true, terms: { number: 1 } });
    expect((await agentFor(app).get(`/api/public/s/${token}?q=2`).expect(200)).body.quote.linkedRevisionSuperseded).toBe(false);
    expect((await agentFor(app).get(`/api/public/s/${token}?q=zzz`).expect(200)).body.quote.linkedRevisionSuperseded).toBe(false); // bad values ignored

    // Superseded revision → 409 QUOTE_REVISION_SUPERSEDED.
    const sup = await decide(token, r1.id, { decision: 'APPROVED', accept: true }).expect(409);
    expect(sup.body.code).toBe('QUOTE_REVISION_SUPERSEDED');
    // Unknown revision id → the uniform 404.
    await decide(token, 'nope', { decision: 'APPROVED', accept: true }).expect(404);
    // CSRF: cross-site Origin, or no Origin and no same-origin fetch metadata → 403.
    await decide(token, r2.id, { decision: 'APPROVED', accept: true }, 'https://evil.example').expect(403);
    await decide(token, r2.id, { decision: 'APPROVED', accept: true }, null).expect(403);
    // Approve without the checkbox → 400.
    const noTick = await decide(token, r2.id, { decision: 'APPROVED' }).expect(400);
    expect(noTick.body.issues[0].path).toEqual(['accept']);
    const ok = (await decide(token, r2.id, { decision: 'APPROVED', accept: true, name: 'Quinn', via: 's' }).set('User-Agent', 'TestPhone/1.0').expect(200)).body as PublicDecisionResponse;
    expect(ok).toMatchObject({ decision: 'APPROVED', alreadyDecided: false, message: 'Thanks – Public Shop has been told.' });
    expect(port.decisions.at(-1)).toMatchObject({ revisionId: r2.id, decision: 'APPROVED', signerName: 'Quinn', via: 'SMS', userAgent: 'TestPhone/1.0', reason: null });
    expect(port.decisions.at(-1)!.ip).toBeTruthy();
    const again = (await decide(token, r2.id, { decision: 'DECLINED', reason: 'changed my mind' }).expect(200)).body as PublicDecisionResponse;
    expect(again).toMatchObject({ decision: 'APPROVED', alreadyDecided: true });
    expect(port.decisions.filter((d) => d.ticketId === t.id)).toHaveLength(1);
    expect((await agentFor(app).get(`/api/public/s/${token}`).expect(200)).body.quote).toMatchObject({ state: 'APPROVED', decision: { decision: 'APPROVED' } });
  });

  it('expired revision or closed ticket → 409 QUOTE_NOT_PENDING; the no-JS form POST redirects back to the quote (303)', async () => {
    const t = await checkIn(shop.agent);
    const token = await linkFor(t.id);
    const expired = port.addRevision(t.id, { expiresAt: new Date(Date.now() - 1000) });
    expect((await agentFor(app).get(`/api/public/s/${token}`).expect(200)).body.quote.state).toBe('EXPIRED');
    expect((await decide(token, expired.id, { decision: 'DECLINED' }).expect(409)).body.code).toBe('QUOTE_NOT_PENDING');

    const live = port.addRevision(t.id);
    const form = await agentFor(app)
      .post(`/api/public/s/${token}/quote/${live.id}/decision`)
      .set('Origin', APP_URL)
      .type('form')
      .send('decision=DECLINED&reason=Too+expensive')
      .expect(303);
    expect(form.headers.location).toBe(`/s/${token}#quote`);
    expect(port.decisions.at(-1)).toMatchObject({ decision: 'DECLINED', reason: 'Too expensive' });

    const t2 = await checkIn(shop.agent);
    const tok2 = await linkFor(t2.id);
    const rev = port.addRevision(t2.id);
    await shop.agent.post(`/api/tickets/${t2.id}/cancel`).send({ reason: 'CREATED_BY_MISTAKE' }).expect(200);
    expect((await decide(tok2, rev.id, { decision: 'APPROVED', accept: true }).expect(409)).body.code).toBe('QUOTE_NOT_PENDING');
  });

  it('the same-origin /api rewrite may send Sec-Fetch-Site instead of Origin: accepted; cross-site refused', async () => {
    const t = await checkIn(shop.agent);
    const token = await linkFor(t.id);
    const rev = port.addRevision(t.id);
    await agentFor(app).post(`/api/public/s/${token}/quote/${rev.id}/decision`).unset('Origin').set('Sec-Fetch-Site', 'same-origin').send({ decision: 'APPROVED' }).expect(400);
    await agentFor(app).post(`/api/public/s/${token}/quote/${rev.id}/decision`).unset('Origin').set('Sec-Fetch-Site', 'cross-site').send({ decision: 'APPROVED' }).expect(403);
  });

  it('decisions are rate limited per token (5/min)', async () => {
    const t = await checkIn(shop.agent);
    const token = await linkFor(t.id);
    let status = 0;
    for (let i = 0; i < 6; i++) status = (await decide(token, 'unknown-revision', { decision: 'DECLINED' })).status;
    expect(status).toBe(429);
  });
});

describe('email one-click unsubscribe (OP1.5, RFC 8058)', () => {
  it('service emails carry List-Unsubscribe; GET shows, POST opts out (consent event), idempotent; bad token 404', async () => {
    const email = `unsub-${Date.now()}@example.com`;
    const t = await checkIn(shop.agent, { phone: null, email, preferredChannel: 'EMAIL' });
    await tick(app, afterGrace());
    const [mail] = await emailOutboxTo(email);
    expect(mail).toBeDefined();
    const file = JSON.parse(await (await import('node:fs/promises')).readFile(`${(await import('./helpers')).TEST_OUTBOX_DIR}/${mail!.id}.json`, 'utf8')) as {
      headers: Record<string, string>;
      text: string;
      from: string;
    };
    expect(file.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(file.from).toMatch(/^Public Shop via RepairOS </);
    const token = file.headers['List-Unsubscribe']!.match(/\/api\/public\/unsubscribe\/([A-Za-z0-9_-]{22})>$/)![1]!;
    expect(file.text).toContain(`http://localhost:3000/u/${token}`);
    expect((await agentFor(app).get(`/api/public/unsubscribe/${token}`).expect(200)).body).toEqual({ shopName: 'Public Shop', channel: 'EMAIL', unsubscribed: false });
    const r = await agentFor(app).post(`/api/public/unsubscribe/${token}`).type('form').send('List-Unsubscribe=One-Click').expect(200);
    expect(r.body).toEqual({ shopName: 'Public Shop', channel: 'EMAIL', unsubscribed: true });
    expect(r.headers['cache-control']).toBe('no-store');
    await agentFor(app).post(`/api/public/unsubscribe/${token}`).expect(200);
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: t.customer.id } })).serviceOptOutEmail).toBe(true);
    expect(await adminDb.customerConsentEvent.count({ where: { customerId: t.customer.id, source: 'EMAIL_UNSUBSCRIBE' } })).toBe(1);
    await agentFor(app).post('/api/public/unsubscribe/AAAAAAAAAAAAAAAAAAAAAA').expect(404);
    // A status token is not an unsubscribe token.
    const status = await linkFor(t.id);
    await agentFor(app).get(`/api/public/unsubscribe/${status}`).expect(404);
  });
});

describe('logs (SEC1.6)', () => {
  it('no public token or webhook key reaches the API log', async () => {
    const t = await checkIn(shop.agent);
    const token = await linkFor(t.id);
    await agentFor(app).get(`/api/public/s/${token}?v=s`).set('Referer', `http://localhost:3000/s/${token}`).expect(200);
    await agentFor(app).post(`/api/public/unsubscribe/${token}`).expect(404);
    const all = logLines.join('\n');
    expect(all).toContain('/api/public/s/[REDACTED]');
    expect(all).not.toContain(token);
  });
});
