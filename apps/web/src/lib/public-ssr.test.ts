import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { proxy } from '../proxy';
import { CLIENT_IP_HEADER, DEV_INTERNAL_SSR_SECRET, INTERNAL_SECRET_HEADER, clientIpFrom, internalSsrSecret, normalizeIp, ssrApiHeaders, ssrOutcome } from './public-ssr';

const h = (o: Record<string, string>) => new Headers(o);

describe('public page server loader (H1)', () => {
  it('SEC-13: takes the hop the platform appended (right-most by default, TRUST_PROXY hops), else x-real-ip', () => {
    const env = {};
    // A client-written left-most entry is never trusted.
    expect(clientIpFrom(h({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' }), env)).toBe('203.0.113.7');
    expect(clientIpFrom(h({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7, 10.0.0.1' }), { TRUST_PROXY: '2' })).toBe('203.0.113.7');
    expect(clientIpFrom(h({ 'x-forwarded-for': '203.0.113.7' }), { TRUST_PROXY: '3' })).toBe('203.0.113.7');
    expect(clientIpFrom(h({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' }), { TRUST_PROXY: 'loopback' })).toBe('203.0.113.7');
    // Vercel: its own header wins over anything in X-Forwarded-For.
    expect(clientIpFrom(h({ 'x-forwarded-for': '1.2.3.4', 'x-vercel-forwarded-for': '198.51.100.9' }), { VERCEL: '1' })).toBe('198.51.100.9');
    expect(clientIpFrom(h({ 'x-forwarded-for': '1.2.3.4', 'x-vercel-forwarded-for': '198.51.100.9' }), env)).toBe('1.2.3.4');
    expect(clientIpFrom(h({ 'x-real-ip': '198.51.100.4' }), env)).toBe('198.51.100.4');
    expect(clientIpFrom(h({ 'x-forwarded-for': 'garbage', 'x-real-ip': '2001:db8::1' }), env)).toBeNull();
    expect(clientIpFrom(h({}), env)).toBeNull();
    expect(normalizeIp('[2001:db8::1]:443')).toBe('2001:db8::1');
    expect(normalizeIp('203.0.113.7:5123')).toBe('203.0.113.7');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeIp('1.2.3.4\r\nX-Evil: 1')).toBeNull();
  });

  it('sends the browser IP with the shared secret, and never the values a browser sent', () => {
    const incoming = h({
      'x-forwarded-for': '203.0.113.7',
      [CLIENT_IP_HEADER]: '6.6.6.6',
      [INTERNAL_SECRET_HEADER]: 'forged',
      cookie: 'a=b',
    });
    expect(ssrApiHeaders(incoming, 's3cret')).toEqual({ Accept: 'application/json', [CLIENT_IP_HEADER]: '203.0.113.7', [INTERNAL_SECRET_HEADER]: 's3cret' });
    // No secret configured, or no IP: nothing to vouch for, so neither header is sent.
    expect(ssrApiHeaders(incoming, null)).toEqual({ Accept: 'application/json' });
    expect(ssrApiHeaders(h({ [CLIENT_IP_HEADER]: '6.6.6.6' }), 's3cret')).toEqual({ Accept: 'application/json' });
  });

  it('INTERNAL_SSR_SECRET: the API\'s dev/test default; production needs 32+ characters', () => {
    expect(DEV_INTERNAL_SSR_SECRET).toBe('dev-internal-ssr-secret-not-for-production');
    expect(internalSsrSecret({ NODE_ENV: 'development' })).toBe(DEV_INTERNAL_SSR_SECRET);
    expect(internalSsrSecret({ NODE_ENV: 'test', INTERNAL_SSR_SECRET: ' x ' })).toBe('x');
    const strong = 'k'.repeat(32);
    expect(internalSsrSecret({ NODE_ENV: 'production', INTERNAL_SSR_SECRET: strong })).toBe(strong);
    for (const v of [undefined, 'short', DEV_INTERNAL_SSR_SECRET, 'changeme']) {
      expect(internalSsrSecret({ NODE_ENV: 'production', INTERNAL_SSR_SECRET: v })).toBeNull();
    }
    expect(ssrApiHeaders(h({ 'x-real-ip': '198.51.100.4' }), null)).toEqual({ Accept: 'application/json' });
  });

  it('only a 404 is a dead end; 429, 5xx and other failures retry from the browser', () => {
    expect(ssrOutcome(404)).toBe('invalid');
    expect(ssrOutcome(200)).toBe('parse');
    for (const s of [429, 500, 502, 503, 400, 403]) expect(ssrOutcome(s)).toBe('retry');
  });

  it('proxy.ts strips client-supplied internal headers from proxied API requests', () => {
    const req = new NextRequest('http://localhost/api/public/s/abc', {
      headers: { [CLIENT_IP_HEADER]: '6.6.6.6', [INTERNAL_SECRET_HEADER]: 'forged', accept: 'application/json' },
    });
    const res = proxy(req);
    const kept = (res.headers.get('x-middleware-override-headers') ?? '').split(',');
    expect(kept).toContain('accept');
    expect(kept).not.toContain(CLIENT_IP_HEADER.toLowerCase());
    expect(kept).not.toContain(INTERNAL_SECRET_HEADER.toLowerCase());
  });
});
