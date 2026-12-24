import { describe, expect, it } from 'vitest';
import { durationText, invoiceStatusLabel, maskEmail, overShortText, paymentStateLabel, voidMinutesLeft, warrantyText } from './sales-display';

const money = (n: number) => `$${(n / 100).toFixed(2)}`;

describe('sales display', () => {
  it('over/short uses U+2212', () => {
    expect(overShortText(-500, money)).toBe('−$5.00 short');
    expect(overShortText(200, money)).toBe('+$2.00 over');
    expect(overShortText(0, money)).toBe('Matches');
  });
  it('payment state labels', () => {
    expect(paymentStateLabel('NONE', {}, money)).toBeNull();
    expect(paymentStateLabel('DEPOSIT', { depositMinor: 5000 }, money)).toBe('Deposit $50.00');
    expect(paymentStateLabel('BALANCE_DUE', { balanceDueMinor: 4000 }, money)).toBe('To pay $40.00');
    expect(paymentStateLabel('PAID', {}, money)).toBe('Paid');
  });
  it('invoice status: zero total reads No charge', () => {
    expect(invoiceStatusLabel('PAID', 0)).toBe('No charge');
    expect(invoiceStatusLabel('PARTIALLY_PAID', 100)).toBe('Partly paid');
  });
  it('warranty text', () => {
    expect(warrantyText({ status: 'ACTIVE', endsOn: '2027-03-12', daysLeft: 41 }, 'en-GB')).toBe('Under warranty until 12 Mar 2027 · 41 days left');
    expect(warrantyText({ status: 'EXPIRED', endsOn: '2027-01-03', daysLeft: null }, 'en-GB')).toBe('Warranty ended 3 Jan 2027');
    expect(warrantyText({ status: 'NONE', endsOn: null, daysLeft: null }, 'en-GB')).toBe('No warranty');
  });
  it('misc', () => {
    expect(maskEmail('jane@gmail.com')).toBe('j•••@gmail.com');
    expect(durationText('2026-01-01T09:00:00Z', '2026-01-01T18:02:00Z')).toBe('9 h 2 min');
    const now = Date.parse('2026-01-01T09:00:00Z');
    expect(voidMinutesLeft('2026-01-01T09:05:30Z', now)).toBe(6);
    expect(voidMinutesLeft('2026-01-01T08:00:00Z', now)).toBeNull();
  });
});
