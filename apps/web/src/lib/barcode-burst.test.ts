import { describe, expect, it } from 'vitest';
import { BarcodeBurstDetector, isScanCharacter, type BurstKey } from './barcode-burst';

const base: Omit<BurstKey, 'key' | 'time'> = {
  isTyping: false,
  isModalOpen: false,
  hasModifier: false,
  isRepeat: false,
  isComposing: false,
};

/** Types `text` then Enter with `gap` ms between keys; returns every decision. */
function type(d: BarcodeBurstDetector, text: string, gap: number, start = 1000, extra = {}) {
  const out = [];
  let t = start;
  for (const key of [...text, 'Enter']) {
    out.push(d.handle({ ...base, ...extra, key, time: t }));
    t += gap;
  }
  return out;
}

describe('BarcodeBurstDetector', () => {
  it('recognises a scanner burst ending in Enter', () => {
    const d = new BarcodeBurstDetector();
    const out = type(d, 'T-1042', 8);
    expect(out.slice(0, 6).every((x) => x.type === 'hold')).toBe(true);
    expect(out[6]).toEqual({ type: 'scan', value: 'T-1042' });
  });

  it('accepts a slow Bluetooth scanner: per-key gaps, not a total budget (R11)', () => {
    const d = new BarcodeBurstDetector();
    // 12 characters at 30 ms = 360 ms in total, every gap under 60 ms.
    expect(type(d, 'REP-00001042', 30).at(-1)).toEqual({ type: 'scan', value: 'REP-00001042' });
  });

  it('treats a person typing outside a field as typing: held keys are replayed', () => {
    const d = new BarcodeBurstDetector();
    expect(d.handle({ ...base, key: 's', time: 0 })).toEqual({ type: 'hold' });
    // The hook's timer fires after the gap: the "s" shortcut is replayed.
    expect(d.expire(30)).toEqual([]);
    expect(d.expire(61)).toEqual(['s']);
    expect(d.pending).toEqual([]);
  });

  it('replays when a slow key follows a held one and keeps the new key held', () => {
    const d = new BarcodeBurstDetector();
    d.handle({ ...base, key: 'n', time: 0 });
    expect(d.handle({ ...base, key: 'm', time: 200 })).toEqual({
      type: 'replay-then-hold',
      keys: ['n'],
    });
    expect(d.pending).toEqual(['m']);
  });

  it('needs at least four characters', () => {
    const d = new BarcodeBurstDetector();
    expect(type(d, '104', 5).at(-1)).toEqual({ type: 'replay-then-pass', keys: ['1', '0', '4'] });
  });

  it('needs Enter soon after the last key', () => {
    const d = new BarcodeBurstDetector();
    for (const [i, key] of [...'T-1042'].entries()) d.handle({ ...base, key, time: i * 5 });
    expect(d.handle({ ...base, key: 'Enter', time: 500 })).toEqual({
      type: 'replay-then-pass',
      keys: [...'T-1042'],
    });
  });

  it('never looks at keys aimed at a field, so typing in inputs is untouched', () => {
    const d = new BarcodeBurstDetector();
    const out = type(d, 'T-1042', 5, 0, { isTyping: true });
    expect(out.every((x) => x.type === 'pass')).toBe(true);
  });

  it('is off while a dialog is open', () => {
    const d = new BarcodeBurstDetector();
    expect(type(d, 'T-1042', 5, 0, { isModalOpen: true }).every((x) => x.type === 'pass')).toBe(
      true,
    );
  });

  it('lets modifier chords, auto-repeat and IME composition through and flushes held keys', () => {
    const d = new BarcodeBurstDetector();
    d.handle({ ...base, key: 'T', time: 0 });
    expect(d.handle({ ...base, key: 'k', time: 5, hasModifier: true })).toEqual({
      type: 'replay-then-pass',
      keys: ['T'],
    });
    expect(d.handle({ ...base, key: 'a', time: 10, isRepeat: true })).toEqual({ type: 'pass' });
    expect(d.handle({ ...base, key: 'a', time: 15, isComposing: true })).toEqual({ type: 'pass' });
  });

  it('flushes on non-label keys (arrows, Escape, space)', () => {
    const d = new BarcodeBurstDetector();
    d.handle({ ...base, key: '1', time: 0 });
    expect(d.handle({ ...base, key: 'ArrowDown', time: 5 })).toEqual({
      type: 'replay-then-pass',
      keys: ['1'],
    });
    expect(d.handle({ ...base, key: ' ', time: 6 })).toEqual({ type: 'pass' });
  });

  it('caps the burst length', () => {
    const d = new BarcodeBurstDetector({ minLength: 4, maxGapMs: 60, maxLength: 5 });
    const out = type(d, 'ABCDEF', 5);
    expect(out[5]).toEqual({ type: 'replay-then-pass', keys: [...'ABCDE'] });
  });

  it('Enter with nothing held passes', () => {
    expect(new BarcodeBurstDetector().handle({ ...base, key: 'Enter', time: 0 })).toEqual({
      type: 'pass',
    });
  });
});

describe('isScanCharacter', () => {
  it('accepts label characters only', () => {
    expect([...'Tt-09_./'].every(isScanCharacter)).toBe(true);
    expect(isScanCharacter('Enter')).toBe(false);
    expect(isScanCharacter(' ')).toBe(false);
    expect(isScanCharacter('é')).toBe(false);
  });
});
