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
  lineNotInStock,
  type TicketItemStock,
  type QuoteLineSnapshot,
} from '@repairos/contracts';
import { useRouter } from 'next/navigation';
import { lineCostText, lineStockText } from '@/lib/stock-display';
import { lineTaxLabel, percentText, unitCellText, type QuoteStripState } from '@/lib/quote';
import { totalsRows, type TotalsRow, type TotalsView } from '@/lib/totals';

export type Money = (minor: number) => string;

/**
 * Live ticket lines add `productId`, `stock` and, only with `inventory.view_cost`, `unitCostMinor` (the key is
 * absent otherwise; `null` = cost unknown). Quote snapshots have none of them.
 */
type Line = QuoteLineSnapshot & { id: string; productId?: string | null; stock?: TicketItemStock; unitCostMinor?: number | null };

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
  const router = useRouter();
  const columns: TableColumn<Line>[] = [
    {
      key: 'description',
      header: 'Item',
      width: proportional(220, { minWidth: 220 }),
      renderCell: (l) => {
        const badges = lineBadges(l);
        const notInStock = l.stock ? lineNotInStock(l.stock) : false;
        const stockText = lineStockText(l.stock);
        return (
          <VStack gap={1}>
            <Text
              weight={l.parentItemId ? 'normal' : 'medium'}
              color={l.parentItemId ? 'secondary' : undefined}
              wordBreak="break-word"
            >
              {l.parentItemId ? `↳ ${l.description}` : l.description}
            </Text>
            {stockText ? (
              <Text type="supporting" color="secondary">
                {stockText}
              </Text>
            ) : null}
            {badges.length || l.warrantyDays || notInStock ? (
              <HStack gap={1} wrap="wrap" vAlign="center">
                {notInStock ? <Badge variant="warning" label="Not in stock" /> : null}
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
      renderCell: (l) => {
        const cost = lineCostText(l, money);
        return cost ? (
          <VStack gap={0.5}>
            <Text hasTabularNumbers>{unitCellText(l, money)}</Text>
            <Text type="supporting" color="secondary" hasTabularNumbers>
              {cost}
            </Text>
          </VStack>
        ) : (
          <Text hasTabularNumbers>{unitCellText(l, money)}</Text>
        );
      },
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
              ...(l.productId ? [{ label: 'Open product', onClick: () => router.push(`/inventory/products/${l.productId}`) }] : []),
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
 * Totals block (§3.5, decision M1): Subtotal (gross) / Discount / tax per rate / Total for exclusive
 * prices; Subtotal / Discount / Total then "Includes VAT 20%" for inclusive ones. The same rows on the
 * staff panel and the public page (`totalsRows`), and they always add up to the total.
 */
export function TotalsBlock({
  totals,
  money,
  locale,
  variant = 'staff',
  width = 360,
}: {
  totals: TotalsView;
  money: Money;
  locale: string;
  variant?: 'staff' | 'customer';
  width?: number | '100%';
}) {
  const row = (r: TotalsRow) => {
    const strong = r.kind === 'total';
    const muted = r.kind === 'included';
    const value = r.kind === 'discount' ? `−${money(r.amountMinor)}` : money(r.amountMinor);
    return (
      <HStack key={`${r.kind}:${r.label}`} gap={6} hAlign="between">
        <Text weight={strong ? 'semibold' : 'normal'} type={strong ? 'large' : 'body'} color={muted ? 'secondary' : undefined}>
          {r.label}
        </Text>
        <Text weight={strong ? 'semibold' : 'normal'} type={strong ? 'large' : 'body'} color={muted ? 'secondary' : undefined} hasTabularNumbers>
          {value}
        </Text>
      </HStack>
    );
  };
  const rows = totalsRows(totals, locale);
  const total = rows.findIndex((r) => r.kind === 'total');
  return (
    <VStack gap={1.5} width={width} as="section" aria-label="Totals">
      {rows.slice(0, total).map(row)}
      <Divider />
      {rows.slice(total).map(row)}
      {variant === 'staff' ? (
        <Text type="supporting" color="secondary">
          {`Prices ${totals.pricesIncludeTax ? 'include' : 'exclude'} tax. Tax rounded per line.`}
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
