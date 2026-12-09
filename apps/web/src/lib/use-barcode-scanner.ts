'use client';

import { useEffect, useRef } from 'react';
import {
  BarcodeBurstDetector,
  DEFAULT_BURST_OPTIONS,
  type BurstDecision,
  type BurstOptions,
} from './barcode-burst';
import { isTypingTarget } from './focus';

/** A dialog, alert dialog, open menu or the command palette is showing (PR3.3: scanning is off then). */
export function defaultIsModalOpen(): boolean {
  if (typeof document === 'undefined') return false;
  // Astryx keeps closed menus and dialogs mounted (hidden popovers, <dialog> without `open`), so
  // only a visible one counts.
  const nodes = document.querySelectorAll<HTMLElement>(
    'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"]',
  );
  for (const el of nodes) {
    if (el instanceof HTMLDialogElement && !el.open) continue;
    const visible =
      typeof el.checkVisibility === 'function'
        ? el.checkVisibility()
        : el.getClientRects().length > 0;
    if (visible) return true;
  }
  return false;
}

export interface UseBarcodeScannerOptions extends Partial<BurstOptions> {
  /** Called with the scanned text (e.g. "T-1042"). */
  onScan: (value: string) => void;
  isEnabled?: boolean;
  isModalOpen?: () => boolean;
}

/** Replayed keys carry this marker so the detector lets them through. */
const replayed = new WeakSet<Event>();

function replay(keys: readonly string[], target: EventTarget | null): void {
  const el = target instanceof HTMLElement ? target : document.body;
  for (const key of keys) {
    const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    replayed.add(ev);
    el.dispatchEvent(ev);
  }
}

/**
 * Global scan-anywhere listener (spec sprint3 §8). Mount once, in the app frame. Never interferes
 * with typing in fields: keys aimed at inputs are not looked at. Outside fields, single keys reach
 * the page's shortcuts at most `maxGapMs` (60 ms) late.
 */
export function useBarcodeScanner({
  onScan,
  isEnabled = true,
  isModalOpen = defaultIsModalOpen,
  ...burst
}: UseBarcodeScannerOptions): void {
  const onScanRef = useRef(onScan);
  const modalRef = useRef(isModalOpen);
  useEffect(() => {
    onScanRef.current = onScan;
    modalRef.current = isModalOpen;
  });
  const { minLength, maxGapMs, maxLength } = { ...DEFAULT_BURST_OPTIONS, ...burst };

  useEffect(() => {
    if (!isEnabled) return;
    const detector = new BarcodeBurstDetector({ minLength, maxGapMs, maxLength });
    let timer: ReturnType<typeof setTimeout> | null = null;
    let heldTarget: EventTarget | null = null;

    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        replay(detector.expire(performance.now()), heldTarget);
      }, maxGapMs + 5);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (replayed.has(e)) return;
      const decision: BurstDecision = detector.handle({
        key: e.key,
        time: performance.now(),
        isTyping: isTypingTarget(e.target),
        isModalOpen: modalRef.current(),
        hasModifier: e.ctrlKey || e.metaKey || e.altKey,
        isRepeat: e.repeat,
        isComposing: e.isComposing,
      });
      switch (decision.type) {
        case 'pass':
          return;
        case 'replay-then-pass':
          if (timer) clearTimeout(timer);
          replay(decision.keys, heldTarget);
          return;
        case 'replay-then-hold':
          e.preventDefault();
          e.stopImmediatePropagation();
          replay(decision.keys, heldTarget);
          heldTarget = e.target;
          arm();
          return;
        case 'hold':
          e.preventDefault();
          e.stopImmediatePropagation();
          heldTarget = e.target;
          arm();
          return;
        case 'scan':
          e.preventDefault();
          e.stopImmediatePropagation();
          if (timer) clearTimeout(timer);
          onScanRef.current(decision.value);
      }
    };
    // Capture on window: runs before Astryx useHotkeys (window, bubble) and page handlers.
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      if (timer) clearTimeout(timer);
    };
  }, [isEnabled, minLength, maxGapMs, maxLength]);
}
