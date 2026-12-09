/**
 * Signature pad model (SG1.6; spec sprint3 §7). Points are kept in pad coordinates (0..width,
 * 0..height of the pad as laid out), so the same strokes redraw after a resize and export at the
 * stored size. Pure: drawing and PNG export live in `SignaturePad`.
 */

export interface Point {
  x: number;
  y: number;
}
export type Stroke = Point[];

/** SG1.6: max 1200 × 400 PNG, ≤ 200 KB, white background. */
export const SIGNATURE_EXPORT = { width: 1200, height: 400, maxBytes: 200 * 1024 } as const;
/** SG1.6: ink must cover at least 2% of the pad (rejects an accidental tap). */
export const SIGNATURE_MIN_COVERAGE = 0.02;

export function bounds(strokes: readonly Stroke[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of strokes)
    for (const p of s) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  if (minX === Infinity) return null;
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

/**
 * Share of the pad the signature spans: the bounding box of the ink over the pad area. A dot or a
 * short flick stays under 2%; any real signature, even initials, is well above.
 */
export function coverage(
  strokes: readonly Stroke[],
  pad: { width: number; height: number },
): number {
  const b = bounds(strokes);
  if (!b || pad.width <= 0 || pad.height <= 0) return 0;
  // A perfectly straight line has zero height: count the line width so a long stroke still counts.
  const w = Math.max(b.width, 3);
  const h = Math.max(b.height, 3);
  return Math.min(1, (w * h) / (pad.width * pad.height));
}

export function isSignatureLongEnough(
  strokes: readonly Stroke[],
  pad: { width: number; height: number },
): boolean {
  return coverage(strokes, pad) >= SIGNATURE_MIN_COVERAGE;
}

/** Scale factor to draw pad-coordinate strokes into the export canvas, keeping the aspect ratio. */
export function exportScale(pad: { width: number; height: number }) {
  const k = Math.min(SIGNATURE_EXPORT.width / pad.width, SIGNATURE_EXPORT.height / pad.height);
  return {
    scale: k,
    width: Math.round(pad.width * k),
    height: Math.round(pad.height * k),
  };
}

/** Drop points closer than `min` px to the previous one (pointermove fires very often). */
export function addPoint(stroke: Stroke, p: Point, min = 1.5): Stroke {
  const last = stroke[stroke.length - 1];
  if (last && Math.hypot(p.x - last.x, p.y - last.y) < min) return stroke;
  return [...stroke, p];
}
