import { describe, expect, it } from 'vitest';
import { collectSignatureState } from './CollectDialog';

describe('Collect dialog pickup signature (§6.3)', () => {
  it('OFF: no pad; OPTIONAL: pad, can collect unsigned; REQUIRED: blocked until signed', () => {
    expect(collectSignatureState('OFF', false)).toEqual({ showPad: false, canCollect: true, blockedMessage: null });
    expect(collectSignatureState('OPTIONAL', false)).toEqual({ showPad: true, canCollect: true, blockedMessage: null });
    expect(collectSignatureState('REQUIRED', false)).toEqual({ showPad: true, canCollect: false, blockedMessage: "Get the customer's signature first" });
    expect(collectSignatureState('REQUIRED', true).canCollect).toBe(true);
  });
});
