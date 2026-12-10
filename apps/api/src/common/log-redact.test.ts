import { describe, expect, it } from 'vitest';
import { redactSecrets, serializeReq, serializeRes } from './log-redact';

const TOKEN = 'Ab3_-xYz0123456789abcd'; // 22 base64url characters

describe('redactSecrets: public tokens by shape (review H2)', () => {
  it('masks /s/ and /u/ tokens in absolute URLs, whatever precedes them', () => {
    expect(redactSecrets(`http://localhost:3000/s/${TOKEN}#quote`)).toBe('http://localhost:3000/s/[REDACTED]#quote');
    expect(redactSecrets(`https://shop.example/u/${TOKEN}`)).toBe('https://shop.example/u/[REDACTED]');
    expect(redactSecrets(`see https://x.test:8443/s/${TOKEN}?v=s now`)).toBe('see https://x.test:8443/s/[REDACTED]?v=s now');
    expect(redactSecrets(`foo/s/${TOKEN}`)).toBe('foo/s/[REDACTED]');
  });

  it('masks relative URLs', () => {
    expect(redactSecrets(`/s/${TOKEN}#quote`)).toBe('/s/[REDACTED]#quote');
    expect(redactSecrets(`/u/${TOKEN}`)).toBe('/u/[REDACTED]');
    expect(redactSecrets(`/api/public/s/${TOKEN}/quote/abc/decision`)).not.toContain(TOKEN);
  });

  it('leaves other paths alone (a longer segment is not a token)', () => {
    expect(redactSecrets('/api/customers/s/settings')).toBe('/api/customers/s/settings');
    expect(redactSecrets(`https://x.test/docs/${TOKEN}x`)).toBe(`https://x.test/docs/${TOKEN}x`);
  });

  it('serializeRes masks an absolute Location; serializeReq drops the SSR headers', () => {
    expect(serializeRes({ headers: { location: `http://localhost:3000/s/${TOKEN}#quote` } }).headers!.location).toBe('http://localhost:3000/s/[REDACTED]#quote');
    const req = serializeReq({ url: '/api/public/s/x', headers: { 'x-repairos-internal': 'secret', 'x-repairos-client-ip': '1.2.3.4', 'user-agent': 'ua' } });
    expect(req.headers).toEqual({ 'user-agent': 'ua' });
  });
});
