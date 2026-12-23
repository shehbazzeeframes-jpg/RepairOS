'use client';

/**
 * `useScanCapture` (spec sprint4 §10.3, D6): on pages where the scanner is the main input (count sheet, receive
 * page, PO edit, labels dialog), a wedge-scanner burst is captured **even when focus is in a quantity input**, and
 * scan-anywhere navigation is suspended while the page is mounted.
 *
 * Keys are never held back here (a slow typist's digits reach the field at once). Instead the detector remembers the
 * focused field's value when a burst starts; when the burst turns out to be a scan (≥ 4 characters, ≤ 60 ms per key,
 * ending in Enter/Tab) the terminator is swallowed and the field gets its old value back, so the barcode never lands
 * in the quantity input and Enter never commits it.
 */
import { useEffect, useRef } from 'react';
import { isScanCharacter } from './barcode-burst';

export interface CaptureKey {
  key: string;
  time: number;
  hasModifier: boolean;
  isRepeat: boolean;
  isComposing: boolean;
}

export type CaptureDecision = { type: 'none'; startsBurst: boolean } | { type: 'scan'; value: string };

export interface CaptureOptions {
  minLength: number;
  maxGapMs: number;
  maxLength: number;
}

export const DEFAULT_CAPTURE_OPTIONS: CaptureOptions = { minLength: 4, maxGapMs: 60, maxLength: 48 };

/** Pure burst tracker (no holding). `startsBurst` = this key is the first of a possible burst. */
export class ScanCaptureDetector {
  private buffer: string[] = [];
  private lastTime = -Infinity;

  constructor(private readonly options: CaptureOptions = DEFAULT_CAPTURE_OPTIONS) {}

  handle(k: CaptureKey): CaptureDecision {
    const { maxGapMs, minLength, maxLength } = this.options;
    if (k.hasModifier || k.isRepeat || k.isComposing) {
      this.reset();
      return { type: 'none', startsBurst: false };
    }
    const withinGap = this.buffer.length > 0 && k.time - this.lastTime <= maxGapMs;
    if (k.key === 'Enter' || k.key === 'Tab') {
      const value = this.buffer.join('');
      const isScan = withinGap && this.buffer.length >= minLength;
      this.reset();
      return isScan ? { type: 'scan', value } : { type: 'none', startsBurst: false };
    }
    if (!isScanCharacter(k.key)) {
      this.reset();
      return { type: 'none', startsBurst: false };
    }
    if (!withinGap || this.buffer.length >= maxLength) {
      this.buffer = [k.key];
      this.lastTime = k.time;
      return { type: 'none', startsBurst: true };
    }
    this.buffer.push(k.key);
    this.lastTime = k.time;
    return { type: 'none', startsBurst: false };
  }

  reset(): void {
    this.buffer = [];
    this.lastTime = -Infinity;
  }
}

// ---------- Suspension of scan-anywhere ----------

let activeCaptures = 0;

/** True while a page with `useScanCapture` is mounted (AppFrame's scan-anywhere stands down). */
export function isScanCaptureActive(): boolean {
  return activeCaptures > 0;
}

function restoreValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

export interface UseScanCaptureOptions {
  onScan: (value: string) => void;
  isEnabled?: boolean;
  /** Elements where a burst is left alone (the product form's Barcode field). */
  ignore?: (target: EventTarget | null) => boolean;
}

export function useScanCapture({ onScan, isEnabled = true, ignore }: UseScanCaptureOptions): void {
  const onScanRef = useRef(onScan);
  const ignoreRef = useRef(ignore);
  useEffect(() => {
    onScanRef.current = onScan;
    ignoreRef.current = ignore;
  });

  useEffect(() => {
    if (!isEnabled) return;
    activeCaptures += 1;
    const detector = new ScanCaptureDetector();
    let start: { el: HTMLInputElement | HTMLTextAreaElement; value: string } | null = null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (ignoreRef.current?.(e.target)) return;
      const d = detector.handle({
        key: e.key,
        time: performance.now(),
        hasModifier: e.ctrlKey || e.metaKey || e.altKey,
        isRepeat: e.repeat,
        isComposing: e.isComposing,
      });
      if (d.type === 'none') {
        if (d.startsBurst) {
          const t = e.target;
          start = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement ? { el: t, value: t.value } : null;
        }
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      if (start && start.el.isConnected) restoreValue(start.el, start.value);
      start = null;
      onScanRef.current(d.value);
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      activeCaptures -= 1;
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [isEnabled]);
}
