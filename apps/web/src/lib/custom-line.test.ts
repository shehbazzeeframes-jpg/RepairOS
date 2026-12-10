import { describe, expect, it } from 'vitest';
import { customLineTaxChoices } from './quote';

describe('custom line tax choices (decision L4)', () => {
  it('EXEMPT only with pos.discount', () => {
    expect(customLineTaxChoices(true).map((c) => c.value)).toEqual(['SERVICES', 'GOODS', 'EXEMPT']);
    expect(customLineTaxChoices(false).map((c) => c.value)).toEqual(['SERVICES', 'GOODS']);
  });
});
