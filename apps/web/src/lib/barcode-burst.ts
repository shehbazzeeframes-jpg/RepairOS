/**
 * Scan-anywhere (PR3.3, B18): a USB/Bluetooth scanner in keyboard-wedge mode "types" the ticket
 * label (`T-1042`) very fast and presses Enter. This pure detector tells such a burst apart from a
 * person typing, without ever touching keys that go to an input.
 *
 * Rules (spec sprint3 §8):
 * - Keys aimed at a typing target (input, textarea, contenteditable, combobox) are never looked at:
 *   the field gets the text, and search fields already jump on Enter (Sprint 2).
 * - While a dialog is open the detector is off.
 * - Outside inputs, a printable key is **held** (not delivered) for at most `maxGapMs`. If the next
 *   key comes within the gap it joins the burst; if not, the held keys are **replayed** so the page's
 *   single-letter shortcuts (N, S, A, M, P, U) still work, only `maxGapMs` later.
 * - Enter (or Tab, Sprint 4) within `maxGapMs` of the last key with at least `minLength` held characters = a scan.
 * - Modifier chords (Ctrl/Cmd/Alt), auto-repeat and IME composition are never held.
 *
 * The gap is per key rather than a total for the whole burst (R11): a 10-character label from a
 * Bluetooth scanner at 20–30 ms per key takes 200–300 ms in total, but every gap stays short.
 */

export interface BurstOptions {
  /** Fewest characters that count as a scan (story: 4). */
  minLength: number;
  /** Longest gap between two keys of one burst, and between the last key and Enter. */
  maxGapMs: number;
  /** Longest scan accepted; longer bursts are replayed as typing (a pasted paragraph, a stuck key). */
  maxLength: number;
}

export const DEFAULT_BURST_OPTIONS: BurstOptions = { minLength: 4, maxGapMs: 60, maxLength: 32 };

export interface BurstKey {
  key: string;
  /** `event.timeStamp` or `performance.now()`, in ms. */
  time: number;
  /** The event target is an input/textarea/contenteditable/combobox. */
  isTyping: boolean;
  /** A dialog, menu or palette is open. */
  isModalOpen: boolean;
  hasModifier: boolean;
  isRepeat: boolean;
  isComposing: boolean;
}

export type BurstDecision =
  /** Not ours: let the event through untouched. */
  | { type: 'pass' }
  /** Swallow the event for now; call `expire()` after `maxGapMs` (the hook sets a timer). */
  | { type: 'hold' }
  /** Replay these held keys first (synchronously), then let this event through untouched. */
  | { type: 'replay-then-pass'; keys: string[] }
  /** Swallow the event; replay these earlier keys, and hold this one (a new burst may start). */
  | { type: 'replay-then-hold'; keys: string[] }
  /** Swallow the Enter: a scan. */
  | { type: 'scan'; value: string };

/** Printable single characters a label can contain: letters, digits, dash (PR3.1: `[A-Z-]{0,5}\d+`). */
export function isScanCharacter(key: string): boolean {
  return key.length === 1 && /^[0-9A-Za-z\-_./]$/.test(key);
}

export class BarcodeBurstDetector {
  private held: string[] = [];
  private lastTime = -Infinity;

  constructor(private readonly options: BurstOptions = DEFAULT_BURST_OPTIONS) {}

  /** Characters currently held back. */
  get pending(): readonly string[] {
    return this.held;
  }

  /** Feed one keydown. */
  handle(k: BurstKey): BurstDecision {
    const { maxGapMs, minLength, maxLength } = this.options;
    if (k.isTyping || k.isModalOpen || k.hasModifier || k.isRepeat || k.isComposing) {
      return this.flushThenPass();
    }
    const withinGap = this.held.length > 0 && k.time - this.lastTime <= maxGapMs;

    // Sprint 4 BC2 (G14): Tab ends a scan as well as Enter (scanners set to send a Tab suffix).
    if (k.key === 'Enter' || k.key === 'Tab') {
      if (withinGap && this.held.length >= minLength) {
        const value = this.held.join('');
        this.reset();
        return { type: 'scan', value };
      }
      return this.flushThenPass();
    }

    if (!isScanCharacter(k.key)) return this.flushThenPass();

    if (this.held.length > 0 && !withinGap) {
      // A slow key after a held one (the timer was late): the earlier keys were a person. Replay
      // them, then hold this key as the possible start of a new burst.
      const keys = this.held;
      this.held = [k.key];
      this.lastTime = k.time;
      return { type: 'replay-then-hold', keys };
    }
    if (this.held.length >= maxLength) return this.flushThenPass();
    this.held.push(k.key);
    this.lastTime = k.time;
    return { type: 'hold' };
  }

  /**
   * The gap timer fired at `now`: if nothing joined the burst, return the held keys to replay
   * (a person pressed a shortcut letter), else nothing.
   */
  expire(now: number): string[] {
    if (this.held.length === 0 || now - this.lastTime < this.options.maxGapMs) return [];
    const keys = this.held;
    this.reset();
    return keys;
  }

  reset(): void {
    this.held = [];
    this.lastTime = -Infinity;
  }

  private flushThenPass(): BurstDecision {
    if (this.held.length === 0) return { type: 'pass' };
    const keys = this.held;
    this.reset();
    return { type: 'replay-then-pass', keys };
  }
}
