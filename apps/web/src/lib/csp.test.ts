import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { proxy } from '../proxy';
import { newNonce, publicCsp, storageImgSources } from './csp';

describe('public pages CSP (M6)', () => {
  it('nonce scripts, strict-dynamic, no framing, no base, same-origin forms', () => {
    const csp = publicCsp('abc123', { imgSources: ['https://files.example'] });
    expect(csp.split('; ')).toEqual([
      "default-src 'self'",
      "script-src 'self' 'nonce-abc123' 'strict-dynamic'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https://files.example",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ]);
    expect(publicCsp('n', { dev: true, imgSources: [] })).toContain("'strict-dynamic' 'unsafe-eval'");
  });

  it('img-src names the storage hosts from the env', () => {
    expect(storageImgSources({ STORAGE_PUBLIC_BASE_URL: 'https://cdn.example.com/files/x' })).toEqual(['https://cdn.example.com']);
    expect(storageImgSources({ STORAGE_PROVIDER: 's3', S3_BUCKET: 'repairos', R2_ACCOUNT_ID: 'acc1' })).toEqual([
      'https://acc1.r2.cloudflarestorage.com',
      'https://repairos.acc1.r2.cloudflarestorage.com',
    ]);
    expect(storageImgSources({ STORAGE_PROVIDER: 's3', S3_BUCKET: 'repairos', S3_REGION: 'eu-west-2' })).toEqual([
      'https://repairos.s3.amazonaws.com',
      'https://repairos.s3.eu-west-2.amazonaws.com',
    ]);
    expect(storageImgSources({ STORAGE_PUBLIC_BASE_URL: "javascript:alert(1)" })).toEqual([]);
    expect(storageImgSources({})).toEqual([]);
  });

  it('a fresh nonce per request', () => {
    expect(newNonce()).not.toBe(newNonce());
    expect(newNonce()).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it('proxy.ts sets the CSP on /s/* and /u/* responses and passes it to the render; not elsewhere', () => {
    for (const path of ['/s/AbCdEfGhIjKlMnOpQrStUv', '/u/AbCdEfGhIjKlMnOpQrStUv']) {
      const res = proxy(new NextRequest(`http://localhost${path}`));
      const csp = res.headers.get('content-security-policy');
      expect(csp).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
      expect(res.headers.get('x-middleware-request-content-security-policy')).toBe(csp);
    }
    expect(proxy(new NextRequest('http://localhost/api/tickets')).headers.get('content-security-policy')).toBeNull();
  });
});
