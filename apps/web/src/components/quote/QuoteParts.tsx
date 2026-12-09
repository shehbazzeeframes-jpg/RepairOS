'use client';

/*
 * Shared quote pieces (spec sprint3 §3.4–§3.6): the lines table, the totals block and the status
 * strip. They render API values only (LI3.1): every amount here is a stored line or total.
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Divider } from '@astryxdesign/core/Divider';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import {
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  XCircleIcon,
} from '@heroicons/react/24/outline';
import {
  MAX_LINE_QUANTITY,
  lineBadges,
  type QuoteLineSnapshot,
  type QuoteTotals,
} from '@repairos/contracts';
import { lineTaxLabel, percentText, taxRowLabel, unitCellText, type QuoteStripState } from '@/lib/quote';

export type Money = (minor: number) => string;

type Line = QuoteLineSnapshot & { id: string };

/** Quantity commits on blur/Enter (NumberInput's own commit); the save is optimistic (§0.2). */
function QuantityCell({
  line,
  isSaving,
  onCommit,
}: {
  line: Line;
  isSaving: boolean;
  onCommit: (q: number) => void;
}) {
  return (
    <NumberInput
      label={`Quantity of ${line.description}`}
      isLabelHidden
      size="sm"
      min={1}
      max={MAX_LINE_QUANTITY}
      isIntegerOnly
      value={line.quantity}
      isReadOnly={isSaving}
      onChange={(v) => {
        if (Number.isInteger(v) && v >= 1 && v <= MAX_LINE_QUANTITY && v !== line.quantity) onCommit(v);
      }}
    />
  );
}

export function LinesTable({
  lines,
  money,
  locale,
  isEditable,
  savingId,
  onQuantity,
  onEdit,
  onRemove,
  label = 'Quote items',
}: {
  lines: readonly Line[];
  money: Money;
  locale: string;
  isEditable: boolean;
  savingId?: string | null;
  onQuantity?: (line: Line, q: number) => void;
  onEdit?: (line: Line) => void;
  onRemove?: (line: Line) => void;
  label?: string;
}) {
  const columns: TableColumn<Line>[] = [
    {
      key: 'description',
      header: 'Item',
      width: proportional(220, { minWidth: 220 }),
      renderCell: (l) => {
        const badges = lineBadges(l);
        return (
          <VStack gap={1}>
            <Text
              weight={l.parentItemId ? 'normal' : 'medium'}
              color={l.parentItemId ? 'secondary' : undefined}
              wordBreak="break-word"
            >
              {l.parentItemId ? `↳ ${l.description}` : l.description}
            </Text>
            {badges.length || l.warrantyDays ? (
              <HStack gap={1} wrap="wrap" vAlign="center">
                {badges.includes('CUSTOM') ? <Badge variant="orange" label="Custom" /> : null}
                {badges.includes('INCLUDED') ? <Badge label="Included" /> : null}
                {badges.includes('PRICE_CHANGED') && l.listUnitPriceMinor !== null ? (
                  <Badge variant="warning" label={`Price changed · was ${money(l.listUnitPriceMinor)}`} />
                ) : null}
                {l.warrantyDays ? (
                  <Text type="supporting" color="secondary">{`${l.warrantyDays}-day warranty`}</Text>
                ) : null}
              </HStack>
            ) : null}
          </VStack>
        );
      },
    },
    {
      key: 'quantity',
      header: 'Qty',
      width: pixel(96),
      renderCell: (l) =>
        isEditable && onQuantity ? (
          <QuantityCell line={l} isSaving={savingId === l.id} onCommit={(q) => onQuantity(l, q)} />
        ) : (
          <Text hasTabularNumbers>{l.quantity}</Text>
        ),
    },
    {
      key: 'unit',
      header: 'Unit',
      width: pixel(104),
      align: 'end',
      renderCell: (l) => <Text hasTabularNumbers>{unitCellText(l, money)}</Text>,
    },
    {
      key: 'discount',
      header: 'Discount',
      width: pixel(104),
      align: 'end',
      renderCell: (l) =>
        l.discountMinor ? (
          <VStack gap={0.5}>
            <Text hasTabularNumbers>{`−${money(l.discountMinor)}`}</Text>
            {l.discountPercentBp ? (
              <Text type="supporting" color="secondary">{`−${percentText(l.discountPercentBp)}`}</Text>
            ) : null}
          </VStack>
        ) : (
          <Text color="secondary">—</Text>
        ),
    },
    {
      key: 'tax',
      header: 'Tax',
      width: pixel(72),
      renderCell: (l) => (
        <Text type="supporting" color="secondary">
          {lineTaxLabel(l, locale)}
        </Text>
      ),
    },
    {
      key: 'total',
      header: 'Total',
      width: pixel(112),
      align: 'end',
      renderCell: (l) => (
        <Text hasTabularNumbers weight="medium">
          {money(l.totalMinor)}
        </Text>
      ),
    },
  ];
  if (isEditable && (onEdit || onRemove))
    columns.push({
      key: 'actions',
      header: '',
      width: pixel(48),
      renderCell: (l) => (
        <MoreMenu
          label={`Actions for ${l.description}`}
          size="sm"
          alignment="end"
          items={
            [
              { label: 'Edit…', description: 'Description, price, discount', onClick: () => onEdit?.(l) },
              { type: 'divider' },
              { label: 'Remove', variant: 'destructive', onClick: () => onRemove?.(l) },
            ] as DropdownMenuOption[]
          }
        />
      ),
    });
  return <Table data={[...lines]} columns={columns} idKey="id" density="compact" aria-label={label} />;
}

/**
 * Totals block (§3.5). Staff: subtotal, discounts, a row per tax line, total. Customer (public
 * page, R13): inclusive shops get no subtotal and "Includes VAT (20%)" in secondary text.
 */
export function TotalsBlock({
  totals,
  money,
  locale,
  variant = 'staff',
  width = 360,
}: {
  totals: QuoteTotals;
  money: Money;
  locale: string;
  variant?: 'staff' | 'customer';
  width?: number | '100%';
}) {
  const inclusive = totals.pricesIncludeTax;
  const row = (label: string, value: string, opts: { strong?: boolean; muted?: boolean } = {}) => (
    <HStack key={label} gap={6} hAlign="between">
      <Text
        weight={opts.strong ? 'semibold' : 'normal'}
        type={opts.strong ? 'large' : 'body'}
        color={opts.muted ? 'secondary' : undefined}
      >
        {label}
      </Text>
      <Text
        weight={opts.strong ? 'semibold' : 'normal'}
        type={opts.strong ? 'large' : 'body'}
        color={opts.muted ? 'secondary' : undefined}
        hasTabularNumbers
      >
        {value}
      </Text>
    </HStack>
  );
  const customerInclusive = variant === 'customer' && inclusive;
  return (
    <VStack gap={1.5} width={width} as="section" aria-label="Totals">
      {customerInclusive
        ? null
        : row(inclusive ? 'Subtotal (excl. tax)' : 'Subtotal', money(totals.subtotalMinor))}
      {totals.discountTotalMinor && variant === 'staff'
        ? row('Discounts', `−${money(totals.discountTotalMinor)}`)
        : null}
      {totals.taxLines.map((t) =>
        row(
          customerInclusive
            ? `Includes ${t.name} (${lineTaxLabel({ taxClass: 'GOODS', rateMilliPct: t.rateMilliPct }, locale)})`
            : taxRowLabel(t, inclusive, locale),
          money(t.taxMinor),
          { muted: customerInclusive },
        ),
      )}
      <Divider />
      {row('Total', money(totals.totalMinor), { strong: true })}
      {variant === 'staff' ? (
        <Text type="supporting" color="secondary">
          {`Prices ${inclusive ? 'include' : 'exclude'} tax. Tax rounded per line.`}
        </Text>
      ) : null}
    </VStack>
  );
}

const STRIP: Record<Exclude<QuoteStripState, 'NOT_SENT'>, { variant: 'info' | 'success' | 'error' | 'neutral'; label: string; icon: typeof ClockIcon }> = {
  PENDING: { variant: 'info', label: 'Pending', icon: ClockIcon },
  APPROVED: { variant: 'success', label: 'Approved', icon: CheckCircleIcon },
  DECLINED: { variant: 'error', label: 'Declined', icon: XCircleIcon },
  EXPIRED: { variant: 'neutral', label: 'Expired', icon: ClockIcon },
  SUPERSEDED: { variant: 'neutral', label: 'Replaced', icon: ClockIcon },
};

export function QuoteStatusStrip({
  state,
  text,
  isOutOfDate,
}: {
  state: QuoteStripState;
  text: string;
  isOutOfDate: boolean;
}) {
  if (state === 'NOT_SENT')
    return (
      <Text type="supporting" color="secondary">
        Not sent
      </Text>
    );
  const s = STRIP[state];
  return (
    <HStack gap={2} vAlign="center" wrap="wrap">
      <Badge variant={s.variant} icon={<Icon icon={s.icon} />} label={s.label} />
      <Text type="supporting" color="secondary">
        {text}
      </Text>
      {isOutOfDate ? (
        <Badge variant="warning" icon={<Icon icon={ExclamationTriangleIcon} />} label="Out of date" />
      ) : null}
    </HStack>
  );
}
