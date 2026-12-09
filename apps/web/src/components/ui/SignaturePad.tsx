'use client';

import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { ExclamationCircleIcon } from '@heroicons/react/24/outline';
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from 'react';
import {
  SIGNATURE_EXPORT,
  addPoint,
  exportScale,
  isSignatureLongEnough,
  type Point,
  type Stroke,
} from '@/lib/signature';

/**
 * Ink and paper are print data, not UI colour: the PNG is stored, printed on thermal paper and
 * shown on receipts, so it is always black on white (SG1.6 "transparent background flattened
 * white"). The on-screen pad shows the same "paper" so the customer sees what is stored.
 */
const PAPER = 'white';
const INK = 'black';
const LINE_WIDTH = 2.5;

/** The canvas has no Astryx equivalent (like the print-preview iframe): tokens only. */
const padStyle: CSSProperties = {
  display: 'block',
  width: '100%',
  height: '100%',
  touchAction: 'none',
  cursor: 'crosshair',
  backgroundColor: PAPER,
  border: 'var(--border-width) solid var(--color-border)',
  borderRadius: 'var(--radius-container)',
};

export interface SignaturePadHandle {
  /** PNG of the signature, max 1200 × 400, white background; null if empty or too short. */
  toPng(): Promise<Blob | null>;
  clear(): void;
  isLongEnough(): boolean;
}

export interface SignaturePadProps {
  /** Accessible name, e.g. "Customer signature". */
  label: string;
  /** e.g. "By signing you accept the repair terms (version 3)." */
  description?: string;
  /** Pad height in CSS px (the width follows the container). */
  height?: number;
  onChange?: (state: { isEmpty: boolean; isLongEnough: boolean }) => void;
  /** Show "Sign a little larger" after a too-short attempt (set by the parent on Done). */
  hasError?: boolean;
  handleRef?: Ref<SignaturePadHandle>;
}

function drawStrokes(ctx: CanvasRenderingContext2D, strokes: readonly Stroke[], scale: number) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = INK;
  ctx.fillStyle = INK;
  ctx.lineWidth = LINE_WIDTH * scale;
  for (const s of strokes) {
    if (s.length === 1) {
      ctx.beginPath();
      ctx.arc(s[0]!.x * scale, s[0]!.y * scale, (LINE_WIDTH * scale) / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    s.forEach((p, i) =>
      i === 0 ? ctx.moveTo(p.x * scale, p.y * scale) : ctx.lineTo(p.x * scale, p.y * scale),
    );
    ctx.stroke();
  }
}

/**
 * Finger, stylus and mouse signature (spec sprint3 §7): pointer events with pointer capture, so a
 * stroke that leaves the pad keeps drawing; Clear; exports a PNG for upload.
 */
export function SignaturePad({
  label,
  description,
  height = 200,
  onChange,
  hasError,
  handleRef,
}: SignaturePadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const strokes = useRef<Stroke[]>([]);
  const size = useRef({ width: 0, height });
  const drawing = useRef<number | null>(null);
  const [isEmpty, setIsEmpty] = useState(true);
  const descId = useId();

  const redraw = useCallback(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = c.getBoundingClientRect();
    size.current = { width: rect.width, height: rect.height };
    c.width = Math.round(rect.width * dpr);
    c.height = Math.round(rect.height * dpr);
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, c.width, c.height);
    drawStrokes(ctx, strokes.current, dpr);
  }, []);

  useEffect(() => {
    redraw();
    const c = canvasRef.current;
    if (!c || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(redraw);
    ro.observe(c);
    return () => ro.disconnect();
  }, [redraw]);

  const notify = () => {
    const empty = strokes.current.length === 0;
    setIsEmpty(empty);
    onChange?.({
      isEmpty: empty,
      isLongEnough: isSignatureLongEnough(strokes.current, size.current),
    });
  };

  const pointAt = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const clear = () => {
    strokes.current = [];
    redraw();
    notify();
  };

  useImperativeHandle(handleRef, () => ({
    clear,
    isLongEnough: () => isSignatureLongEnough(strokes.current, size.current),
    async toPng() {
      if (!isSignatureLongEnough(strokes.current, size.current)) return null;
      const { scale, width, height: h } = exportScale(size.current);
      const out = document.createElement('canvas');
      out.width = Math.min(width, SIGNATURE_EXPORT.width);
      out.height = Math.min(h, SIGNATURE_EXPORT.height);
      const ctx = out.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = PAPER;
      ctx.fillRect(0, 0, out.width, out.height);
      drawStrokes(ctx, strokes.current, scale);
      return new Promise((resolve) => out.toBlob((b) => resolve(b), 'image/png'));
    },
  }));

  return (
    <VStack gap={2}>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={isEmpty ? `${label}: empty` : `${label}: signed`}
        aria-describedby={description ? descId : undefined}
        style={{ ...padStyle, height }}
        onPointerDown={(e) => {
          if (e.button !== 0 && e.pointerType === 'mouse') return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drawing.current = e.pointerId;
          strokes.current = [...strokes.current, [pointAt(e)]];
          redraw();
        }}
        onPointerMove={(e) => {
          if (drawing.current !== e.pointerId) return;
          const all = strokes.current;
          const last = all[all.length - 1] ?? [];
          // Coalesced events give smooth lines on fast strokes (Apple Pencil, 120 Hz screens).
          const events =
            typeof e.nativeEvent.getCoalescedEvents === 'function'
              ? e.nativeEvent.getCoalescedEvents()
              : [];
          const rect = e.currentTarget.getBoundingClientRect();
          let next = last;
          for (const ev of events.length ? events : [e.nativeEvent]) {
            next = addPoint(next, { x: ev.clientX - rect.left, y: ev.clientY - rect.top });
          }
          strokes.current = [...all.slice(0, -1), next];
          redraw();
        }}
        onPointerUp={(e) => {
          if (drawing.current !== e.pointerId) return;
          drawing.current = null;
          notify();
        }}
        onPointerCancel={() => {
          drawing.current = null;
          notify();
        }}
      />
      <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
        {hasError ? (
          <HStack gap={1} vAlign="center">
            <Icon icon={ExclamationCircleIcon} color="error" size="sm" />
            <Text type="supporting">Sign a little larger, across the box.</Text>
          </HStack>
        ) : (
          <Text type="supporting" color="secondary" id={description ? descId : undefined}>
            {description ?? 'Sign with a finger, stylus or mouse.'}
          </Text>
        )}
        <Button label="Clear" size="sm" variant="ghost" isDisabled={isEmpty} onClick={clear} />
      </HStack>
    </VStack>
  );
}
