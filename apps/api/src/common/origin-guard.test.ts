import { describe, expect, it } from 'vitest';
import { normalisePath, originExempt } from './origin-guard';

describe('origin guard path rule (review S2)', () => {
  it('normalises case, repeated and trailing slashes and percent-encoding', () => {
    expect(normalisePath('/API/Customers/')).toBe('/api/customers');
    expect(normalisePath('//api///customers')).toBe('/api/customers');
    expect(normalisePath('/api/%63ustomers')).toBe('/api/customers');
    expect(normalisePath('/api/%2563ustomers')).toBe('/api/customers');
    expect(normalisePath('/')).toBe('/');
  });

  it('refuses paths it cannot read safely (never exempt)', () => {
    expect(normalisePath('/api/%E0%A4%A')).toBeNull();
    expect(normalisePath('/api/auth/../customers')).toBeNull();
    expect(normalisePath('/api/auth/%2e%2e/customers')).toBeNull();
    expect(normalisePath('/api/auth\\..\\customers')).toBeNull();
    expect(normalisePath('/api/%252525252563ustomers')).toBeNull();
  });

  it('exempts only safe methods and the listed prefixes, in any spelling', () => {
    expect(originExempt('GET', '/api/customers')).toBe(true);
    expect(originExempt('post', '/api/customers')).toBe(false);
    expect(originExempt('POST', '/API/customers')).toBe(false);
    expect(originExempt('POST', '/customers')).toBe(false);
    expect(originExempt('POST', '/api/Webhooks/twilio/x')).toBe(true);
    expect(originExempt('POST', '/API/AUTH/sign-in/email')).toBe(true);
    expect(originExempt('POST', '/api/authx')).toBe(false);
    expect(originExempt('POST', '/api/auth/../customers')).toBe(false);
    expect(originExempt('DELETE', '/api/public-ish')).toBe(false);
  });
});
