import { describe, expect, it } from 'vitest';
import { addToPriceListLabel, withAddOption } from './ServicePicker';

describe('picker "Add “q” to your price list"', () => {
  it('is the last item for price-list managers only, from 2 characters', () => {
    expect(withAddOption([], 'water damage ', true)).toEqual([
      { id: 'add:water damage', label: 'Add “water damage” to your price list', auxiliaryData: { kind: 'ADD', query: 'water damage' } },
    ]);
    expect(withAddOption([], 'water', false)).toEqual([]);
    expect(withAddOption([], 'w', true)).toEqual([]);
    expect(addToPriceListLabel(' x y ')).toBe('Add “x y” to your price list');
  });
});
