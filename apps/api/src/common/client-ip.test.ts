import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { loadInternalSsrSecret } from '../config';
import { clientIp, secretMatches } from './client-ip';

const req = (headers: Record<string, string | string[]>, ip = '10.0.0.5') => ({ ip, headers, socket: { remoteAddress: ip } }) as unknown as Request;

describe('clientIp (review H1)', () => {
  it('uses X-RepairOS-Client-IP only with the matching secret', () => {
    expect(clientIp(req({ 'x-repairos-client-ip': '198.51.100.1', 'x-repairos-internal': 's3cret' }), 's3cret')).toBe('198.51.100.1');
    expect(clientIp(req({ 'x-repairos-client-ip': '2001:db8::1', 'x-repairos-internal': 's3cret' }), 's3cret')).toBe('2001:db8::1');
    expect(clientIp(req({ 'x-repairos-client-ip': '198.51.100.1' }), 's3cret')).toBe('10.0.0.5');
    expect(clientIp(req({ 'x-repairos-client-ip': '198.51.100.1', 'x-repairos-internal': 's3cre' }), 's3cret')).toBe('10.0.0.5');
    expect(clientIp(req({ 'x-repairos-client-ip': 'garbage', 'x-repairos-internal': 's3cret' }), 's3cret')).toBe('10.0.0.5');
    expect(clientIp(req({ 'x-repairos-client-ip': '198.51.100.1', 'x-repairos-internal': ['s3cret', 's3cret'] }), 's3cret')).toBe('10.0.0.5');
  });

  it('secretMatches refuses an empty secret', () => {
    expect(secretMatches('', '')).toBe(false);
    expect(secretMatches(undefined, 'x')).toBe(false);
  });

  it('INTERNAL_SSR_SECRET: dev default, required and strong in production', () => {
    expect(loadInternalSsrSecret(undefined, 'development')).toMatch(/^dev-/);
    expect(loadInternalSsrSecret('custom', 'test')).toBe('custom');
    expect(() => loadInternalSsrSecret(undefined, 'production')).toThrow(/INTERNAL_SSR_SECRET/);
    expect(() => loadInternalSsrSecret('short', 'production')).toThrow(/INTERNAL_SSR_SECRET/);
    expect(() => loadInternalSsrSecret(loadInternalSsrSecret(undefined, 'development'), 'production')).toThrow();
    expect(loadInternalSsrSecret('x'.repeat(40), 'production')).toBe('x'.repeat(40));
  });
});
