/**
 * Review H1 (public page client IP) and H2 (tokens in logs via absolute URLs).
 *
 * H1: the web app's server-side loader forwards the browser's IP in `X-RepairOS-Client-IP` with
 * `X-RepairOS-Internal: <INTERNAL_SSR_SECRET>`. The per-IP limits must count each real client when the secret matches,
 * and ignore a forwarded IP without it (or with a wrong one). With `TRUST_PROXY=loopback`, `X-Forwarded-For` from a
 * non-loopback peer is ignored.
 */
import { networkInterfaces } from 'node:os';
import { Writable } from 'node:stream';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { PublicLinkResponse } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clientIp } from '../src/common/client-ip';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { agentFor, createTestApp } from './helpers';
import { checkIn, InMemoryQuotePort, quiesce } from './s3b';

const SECRET = 'test-internal-ssr-secret-0123456789abcdef';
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
  app = await createTestApp({ logLevel: 'info', internalSsrSecret: SECRET }, { logDestination: sink, overrides: { publicTicketPort: port } });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  await quiesce(adminDb);
  shop = await ownerWithShop(app, { shopName: 'Client IP Shop', country: 'US' });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const tokenOf = (url: string) => url.match(/\/s\/([A-Za-z0-9_-]{22})/)![1]!;
async function linkFor(ticketId: string): Promise<string> {
  return tokenOf(((await shop.agent.post(`/api/tickets/${ticketId}/public-link/copy`).expect(200)).body as PublicLinkResponse).url);
}
const BAD = (i: number) => `${'C'.repeat(20)}${String(i).padStart(2, '0')}`;

/** A request as the web server's loader sends it (same peer for every customer). */
function ssr(path: string, clientIpValue: string, secret: string | null = SECRET) {
  const r = agentFor(app).get(path).set('X-RepairOS-Client-IP', clientIpValue);
  return secret === null ? r : r.set('X-RepairOS-Internal', secret);
}

describe('public page client IP (review H1)', () => {
  it('with the secret, the invalid-token guard counts per real client: one attacker does not lock out other customers', async () => {
    const t = await checkIn(shop.agent);
    const good = await linkFor(t.id);
    for (let i = 0; i < 20; i++) await ssr(`/api/public/s/${BAD(i)}`, '198.51.100.11').expect(404);
    await ssr(`/api/public/s/${good}`, '198.51.100.11').expect(429);
    // Another customer behind the same web server is not blocked.
    await ssr(`/api/public/s/${good}`, '198.51.100.12').expect(200);
  });

  it('with the secret, the per-IP page limit (60/min) is per real client', async () => {
    const tokens: string[] = [];
    for (let i = 0; i < 3; i++) tokens.push(await linkFor((await checkIn(shop.agent)).id));
    // 60 views from one client spread over 3 tokens (under the per-token limit of 30).
    for (let i = 0; i < 60; i++) await ssr(`/api/public/s/${tokens[i % 3]}`, '198.51.100.21').expect(200);
    await ssr(`/api/public/s/${tokens[0]}`, '198.51.100.21').expect(429);
    await ssr(`/api/public/s/${tokens[1]}`, '198.51.100.22').expect(200);
  });

  it('a spoofed X-RepairOS-Client-IP without the secret, or with a wrong one, is ignored', async () => {
    const t = await checkIn(shop.agent);
    const good = await linkFor(t.id);
    // Each request names a new "client" but carries no / a wrong secret: all count against the real peer.
    const peer = '198.51.100.31'; // the peer as express sees it (X-Forwarded-For from loopback, TRUST_PROXY=loopback)
    for (let i = 0; i < 20; i++) {
      const r = agentFor(app).get(`/api/public/s/${BAD(i)}`).set('X-Forwarded-For', peer).set('X-RepairOS-Client-IP', `203.0.113.${i + 1}`);
      if (i % 2) r.set('X-RepairOS-Internal', 'wrong-secret');
      await r.expect(404);
    }
    await agentFor(app).get(`/api/public/s/${good}`).set('X-Forwarded-For', peer).set('X-RepairOS-Client-IP', '203.0.113.99').set('X-RepairOS-Internal', 'nope').expect(429);
    // The forwarded value must be an IP address.
    const r = agentFor(app).get(`/api/public/s/${good}`).set('X-Forwarded-For', '198.51.100.32').set('X-RepairOS-Client-IP', 'not-an-ip').set('X-RepairOS-Internal', SECRET);
    await r.expect(200);
  });

  it('the forwarded IP is recorded on the quote decision; both internal headers stay out of the log', async () => {
    const t = await checkIn(shop.agent);
    const token = await linkFor(t.id);
    const rev = port.addRevision(t.id);
    await agentFor(app)
      .post(`/api/public/s/${token}/quote/${rev.id}/decision`)
      .set('X-RepairOS-Client-IP', '198.51.100.41')
      .set('X-RepairOS-Internal', SECRET)
      .send({ decision: 'DECLINED' })
      .expect(200);
    expect(port.decisions.at(-1)!.ip).toBe('198.51.100.41');
    const all = logLines.join('\n');
    expect(all).not.toContain(SECRET);
    expect(all).not.toMatch(/x-repairos-(internal|client-ip)/i);
  });
});

describe('TRUST_PROXY=loopback ignores X-Forwarded-For from a non-loopback peer (review H1)', () => {
  it('express resolves req.ip to the peer, and clientIp() without the secret keeps it', () => {
    const ex = express();
    ex.set('trust proxy', 'loopback');
    const req = Object.create(ex.request) as express.Request;
    Object.assign(req, { app: ex, headers: { 'x-forwarded-for': '203.0.113.50', 'x-repairos-client-ip': '203.0.113.51' } });
    Object.defineProperty(req, 'socket', { value: { remoteAddress: '198.51.100.60' } });
    Object.defineProperty(req, 'connection', { value: { remoteAddress: '198.51.100.60' } });
    expect(req.ip).toBe('198.51.100.60');
    expect(clientIp(req, SECRET)).toBe('198.51.100.60');
    // From loopback the same header is trusted (the web app's local proxy).
    const local = Object.create(ex.request) as express.Request;
    Object.assign(local, { app: ex, headers: { 'x-forwarded-for': '203.0.113.50' } });
    Object.defineProperty(local, 'socket', { value: { remoteAddress: '127.0.0.1' } });
    Object.defineProperty(local, 'connection', { value: { remoteAddress: '127.0.0.1' } });
    expect(local.ip).toBe('203.0.113.50');
  });

  const external = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

  it.skipIf(!external)('over a real socket from a non-loopback address, spoofed X-Forwarded-For does not get around the limits', async () => {
    const t = await checkIn(shop.agent);
    const good = await linkFor(t.id);
    const app3 = await createTestApp({ internalSsrSecret: SECRET, trustProxy: 'loopback' }, { overrides: { publicTicketPort: port } });
    try {
      await app3.listen(0, '0.0.0.0');
      const { port: listenPort } = app3.getHttpServer().address() as import('node:net').AddressInfo;
      const base = `http://${external}:${listenPort}`;
      for (let i = 0; i < 20; i++) {
        await request(base).get(`/api/public/s/${BAD(i)}`).set('X-Forwarded-For', `203.0.113.${100 + i}`).expect(404);
      }
      await request(base).get(`/api/public/s/${good}`).set('X-Forwarded-For', '203.0.113.200').expect(429);
    } finally {
      await app3.close();
    }
  });
});

describe('webhook routes are rate limited per IP (review L10)', () => {
  it('over WEBHOOK_RATE_LIMIT_MAX per minute from one IP → 429 before any signature work; other IPs unaffected', async () => {
    const limited = await createTestApp({ webhookRateLimitPerMinute: 3 });
    try {
      const hit = (ip: string) => agentFor(limited).post('/api/webhooks/resend').set('X-Forwarded-For', ip).set('Content-Type', 'application/json').send('{}');
      for (let i = 0; i < 3; i++) expect((await hit('198.51.100.70')).status).toBe(403); // bad signature
      const r = await hit('198.51.100.70');
      expect(r.status).toBe(429);
      expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
      expect((await hit('198.51.100.71')).status).toBe(403);
      const tw = await agentFor(limited).post(`/api/webhooks/twilio/${'K'.repeat(22)}/status`).set('X-Forwarded-For', '198.51.100.70');
      expect(tw.status).toBe(429);
    } finally {
      await limited.close();
    }
  });
});

describe('tokens in logs (review H2)', () => {
  it('the no-JS decision form redirects with a relative Location; the token never reaches the log', async () => {
    const t = await checkIn(shop.agent);
    const token = await linkFor(t.id);
    const rev = port.addRevision(t.id);
    const before = logLines.length;
    const form = await agentFor(app)
      .post(`/api/public/s/${token}/quote/${rev.id}/decision`)
      .type('form')
      .send('decision=DECLINED&reason=Too+expensive')
      .expect(303);
    expect(form.headers.location).toBe(`/s/${token}#quote`);
    expect(form.headers.location).not.toMatch(/^https?:/);
    const logged = logLines.slice(before).join('\n');
    expect(logged).toContain('/s/[REDACTED]');
    expect(logged).not.toContain(token);
  });
});
