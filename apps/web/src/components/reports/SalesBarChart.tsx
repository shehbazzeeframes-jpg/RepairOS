'use client';

/*
 * R6 / D2: one small SVG bar chart, coloured from the theme's data-viz tokens (no chart library). The SVG is
 * aria-hidden; the figcaption says what it shows (period, highest, lowest) and the table below is the data.
 * Negative buckets (refund-heavy) draw below a zero line with an outline.
 */

import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { useTheme } from '@astryxdesign/core/theme';

export interface ChartBar {
  key: string;
  label: string;
  value: number;
}

export interface ChartGeometry {
  zeroY: number;
  bars: { key: string; x: number; y: number; width: number; height: number; negative: boolean }[];
}

/** Pure layout (unit-tested): bar width ≥ 4, one gap per bar, zero line between max and min. */
export function chartGeometry(bars: readonly ChartBar[], width: number, height: number): ChartGeometry {
  const max = Math.max(0, ...bars.map((b) => b.value));
  const min = Math.min(0, ...bars.map((b) => b.value));
  const span = max - min || 1;
  const zeroY = (max / span) * height;
  const slot = bars.length ? width / bars.length : width;
  const barWidth = Math.max(4, slot * 0.7);
  return {
    zeroY,
    bars: bars.map((b, i) => {
      const h = (Math.abs(b.value) / span) * height;
      return { key: b.key, x: i * slot + (slot - barWidth) / 2, y: b.value >= 0 ? zeroY - h : zeroY, width: barWidth, height: Math.max(b.value === 0 ? 0 : 1, h), negative: b.value < 0 };
    }),
  };
}

/** "Net sales by day, 1–24 Dec 2026. Highest 19 Dec: $1,240.00. Lowest 2 Dec: $85.00." */
export function chartSummary(title: string, period: string, bars: readonly ChartBar[], money: (n: number) => string): string {
  if (!bars.length) return `${title}, ${period}. No data.`;
  const hi = bars.reduce((a, b) => (b.value > a.value ? b : a));
  const lo = bars.reduce((a, b) => (b.value < a.value ? b : a));
  return `${title}, ${period}. Highest ${hi.label}: ${money(hi.value)}. Lowest ${lo.label}: ${money(lo.value)}.`;
}

const VIEW_W = 1000;

export function SalesBarChart({ bars, summary, height = 200 }: { bars: readonly ChartBar[]; summary: string; height?: number }) {
  const { token } = useTheme();
  const fill = token('--color-data-categorical-blue');
  const line = token('--color-border');
  const g = chartGeometry(bars, VIEW_W, height);
  return (
    <VStack as="figure" gap={2} data-report-chart="" aria-label={summary}>
      <svg viewBox={`0 0 ${VIEW_W} ${height}`} width="100%" height={height} preserveAspectRatio="none" aria-hidden="true" focusable="false">
        {g.bars.map((b) => (
          <rect key={b.key} x={b.x} y={b.y} width={b.width} height={b.height} fill={fill} stroke={b.negative ? line : 'none'} strokeWidth={b.negative ? 2 : 0} />
        ))}
        <line x1={0} x2={VIEW_W} y1={g.zeroY} y2={g.zeroY} stroke={line} strokeWidth={2} />
      </svg>
      <figcaption>
        <Text type="supporting" color="secondary">
          {summary}
        </Text>
      </figcaption>
    </VStack>
  );
}
