import { describe, expect, it } from 'vitest';
import { countLabel, pluralNoun } from './plural';

describe('countLabel / pluralNoun (BUG-S7QA-04)', () => {
  it('uses the singular for one and the plural otherwise', () => {
    expect(countLabel(1, 'row')).toBe('1 row');
    expect(countLabel(0, 'row')).toBe('0 rows');
    expect(countLabel(2, 'customer')).toBe('2 customers');
    expect(countLabel(1, 'open repair')).toBe('1 open repair');
    expect(countLabel(3, 'person', 'en', 'people')).toBe('3 people');
    expect(pluralNoun(1, 'device')).toBe('device');
    expect(pluralNoun(5, 'device')).toBe('devices');
  });

  it('formats the number in the shop locale', () => {
    expect(countLabel(12370, 'row', 'en-GB')).toBe('12,370 rows');
    expect(countLabel(1, 'error', 'en-PK')).toBe('1 error');
  });

  it('falls back to English for a bad locale tag', () => {
    expect(countLabel(1, 'row', 'not a locale')).toBe('1 row');
  });
});
