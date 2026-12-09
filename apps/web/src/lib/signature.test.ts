import { describe, expect, it } from 'vitest';
import { addPoint, bounds, coverage, exportScale, isSignatureLongEnough } from './signature';

const PAD = { width: 600, height: 200 };

describe('signature model', () => {
  it('has no bounds and no coverage when empty', () => {
    expect(bounds([])).toBeNull();
    expect(coverage([], PAD)).toBe(0);
    expect(isSignatureLongEnough([[]], PAD)).toBe(false);
  });

  it('rejects an accidental tap or a short flick (under 2%)', () => {
    expect(isSignatureLongEnough([[{ x: 10, y: 10 }]], PAD)).toBe(false);
    expect(
      isSignatureLongEnough(
        [
          [
            { x: 10, y: 10 },
            { x: 30, y: 20 },
          ],
        ],
        PAD,
      ),
    ).toBe(false);
  });

  it('accepts a real signature over two strokes', () => {
    const strokes = [
      [
        { x: 40, y: 120 },
        { x: 120, y: 60 },
        { x: 200, y: 140 },
      ],
      [
        { x: 220, y: 100 },
        { x: 320, y: 90 },
      ],
    ];
    expect(coverage(strokes, PAD)).toBeCloseTo((280 * 80) / (600 * 200));
    expect(isSignatureLongEnough(strokes, PAD)).toBe(true);
  });

  it('counts a long straight line by its stroke width', () => {
    expect(
      coverage(
        [
          [
            { x: 0, y: 50 },
            { x: 600, y: 50 },
          ],
        ],
        PAD,
      ),
    ).toBeCloseTo(0.015);
  });

  it('scales the pad into 1200 × 400 keeping its aspect ratio', () => {
    expect(exportScale(PAD)).toEqual({ scale: 2, width: 1200, height: 400 });
    expect(exportScale({ width: 340, height: 160 })).toEqual({
      scale: 2.5,
      width: 850,
      height: 400,
    });
  });

  it('thins out points that are too close together', () => {
    let s = addPoint([], { x: 0, y: 0 });
    s = addPoint(s, { x: 0.5, y: 0.5 });
    s = addPoint(s, { x: 5, y: 0 });
    expect(s).toEqual([
      { x: 0, y: 0 },
      { x: 5, y: 0 },
    ]);
  });
});
