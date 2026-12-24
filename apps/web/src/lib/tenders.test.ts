import { describe, expect, it } from 'vitest';
import { amountError, cashDue, cashTender, changeOf, giveBackText, last4Error, paidOf, referenceError, remainingOf, signedMoney, tenderText, toTenderInput, type TenderDraft } from './tenders';

const money = (n: number) => `$${(n / 100).toFixed(2)}`;

describe('tenders', () => {
  it('settles the rest with change', () => {
    const r = cashTender(5000, 4250, null, money);
    expect(r.ok && r.tender).toMatchObject({ amountMinor: 4250, tenderedMinor: 5000, changeMinor: 750, roundingMinor: 0 });
  });

  it('rounds cash due when the shop rounds (GBP/USD 5p)', () => {
    expect(cashDue(2497, 5)).toEqual({ dueMinor: 2495, roundingMinor: -2 });
    const r = cashTender(2495, 2497, 5, money);
    expect(r.ok && r.tender).toMatchObject({ amountMinor: 2497, changeMinor: 0, roundingMinor: -2 });
  });

  it('a smaller amount is a part payment, never rounded', () => {
    const r = cashTender(1000, 4250, 5, money);
    expect(r.ok && r.tender).toMatchObject({ amountMinor: 1000, changeMinor: 0, roundingMinor: 0 });
  });

  it('refuses zero and nothing left', () => {
    expect(cashTender(0, 100, null, money).ok).toBe(false);
    expect(cashTender(100, 0, null, money).ok).toBe(false);
  });

  it('sums tenders', () => {
    const ts: TenderDraft[] = [
      { method: 'CARD', amountMinor: 3000, cardLast4: '4242', reference: null },
      { method: 'CASH', amountMinor: 1250, tenderedMinor: 2000, roundingMinor: 0, changeMinor: 750 },
    ];
    expect(paidOf(ts)).toBe(4250);
    expect(remainingOf(4250, ts)).toBe(0);
    expect(changeOf(ts)).toBe(750);
    expect(toTenderInput(ts[0]!)).toEqual({ method: 'CARD', amountMinor: 3000, cardLast4: '4242', reference: null });
    expect(tenderText(ts[1]!, money)).toBe('Cash · $12.50 · tendered $20.00');
  });

  it('guards card fields (E15)', () => {
    expect(last4Error('')).toBeNull();
    expect(last4Error('42')).toBe('Enter exactly 4 digits');
    expect(last4Error('4242')).toBeNull();
    expect(referenceError('4242 4242 4242 4242')).toBe("Don't enter the full card number");
    expect(referenceError('0391')).toBeNull();
  });

  it('checks amounts and texts', () => {
    expect(amountError(null, 100, money)).toBe('Enter an amount');
    expect(amountError(200, 100, money)).toBe("Can't be more than $1.00");
    expect(amountError(100, 100, money)).toBeNull();
    expect(signedMoney(-2, money)).toBe('−$0.02');
    expect(signedMoney(2, money)).toBe('+$0.02');
    expect(giveBackText({ method: 'CARD', amountMinor: 2000, cardLast4: '4242' }, money)).toBe('Refund $20.00 on your terminal (…4242)');
  });
});
