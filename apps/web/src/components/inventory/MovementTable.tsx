'use client';

/* Stock movement table (spec sprint4 §7.2), shared by the product page and the ledger. */

import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Link } from '@astryxdesign/core/Link';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ADJUSTMENT_REASON_LABELS,
  STOCK_MOVEMENT_KIND_LABELS,
  type CurrencyCode,
  type StockMovement,
} from '@repairos/contracts';
import type { ReactNode } from 'react';
import { CostText } from '@/components/ui/StockBadge';
import { useSession } from '@/lib/shop-context';
import { onHandText, signedQty } from '@/lib/stock-display';
import { formatDateTime, formatShortDate, formatTime } from '@/lib/timezone';

export function movementWhat(m: Pick<StockMovement, 'kind' | 'reason' | 'note'>): { label: string; detail: string | null } {
  const detail = [m.reason ? ADJUSTMENT_REASON_LABELS[m.reason] : null, m.note].filter(Boolean).join(' · ');
  return { label: STOCK_MOVEMENT_KIND_LABELS[m.kind], detail: detail || null };
}

export function MovementReference({ m }: { m: StockMovement }) {
  const r = m.ref;
  // Sprint 5: POS sales and refund restocks link to their invoice / credit note.
  if (r.creditNote) return <Link href={`/sales/credit-notes/${r.creditNote.id}`}>{r.creditNote.numberDisplay}</Link>;
  if (r.invoice) return <Link href={`/sales/invoices/${r.invoice.id}`}>{r.invoice.numberDisplay}</Link>;
  if (r.ticket) return <Link href={`/tickets/${r.ticket.id}`}>{r.ticket.numberLabel}</Link>;
  if (r.purchaseOrder)
    return <Link href={`/inventory/purchase-orders/${r.purchaseOrder.id}`}>{`${r.purchaseOrder.numberLabel}${r.receiptNumber ? ` · receipt ${r.receiptNumber}` : ''}`}</Link>;
  if (r.stockCount) return <Link href={`/inventory/stock-take/${r.stockCount.id}?step=review`}>{r.stockCount.label}</Link>;
  return <Text color="secondary">{r.label ?? '—'}</Text>;
}

export function MovementTable({
  movements,
  currency,
  showProduct,
  canCost,
  emptyState,
}: {
  movements: StockMovement[];
  currency: CurrencyCode;
  showProduct: boolean;
  canCost: boolean;
  emptyState: ReactNode;
}) {
  const { shop } = useSession();
  const isNarrow = useMediaQuery('(max-width: 1279px)');
  const columns: TableColumn<StockMovement>[] = [
    {
      key: 'when',
      header: 'When',
      width: pixel(140),
      renderCell: (m) => (
        <Text hasTabularNumbers aria-label={formatDateTime(m.createdAt, shop)}>
          {`${formatShortDate(m.createdAt, shop)} ${formatTime(m.createdAt, shop)}`}
        </Text>
      ),
    },
    ...(showProduct
      ? [
          {
            key: 'product',
            header: 'Product',
            width: proportional(1, { minWidth: 180 }),
            renderCell: (m: StockMovement) => <Link href={`/inventory/products/${m.product.id}`}>{m.product.name}</Link>,
          },
        ]
      : []),
    {
      key: 'what',
      header: 'What',
      width: proportional(1, { minWidth: 160 }),
      renderCell: (m) => {
        const w = movementWhat(m);
        const by = isNarrow ? (m.createdBy?.name.split(' ')[0] ?? 'System') : null;
        const sub = [w.detail, by].filter(Boolean).join(' · ');
        return (
          <VStack gap={0.5}>
            <Text>{w.label}</Text>
            {sub ? (
              <Text type="supporting" color="secondary">
                {sub}
              </Text>
            ) : null}
          </VStack>
        );
      },
    },
    { key: 'qty', header: 'Qty', width: pixel(72), align: 'end', renderCell: (m) => <Text hasTabularNumbers weight="semibold">{signedQty(m.quantity)}</Text> },
    { key: 'after', header: 'On hand after', width: pixel(104), align: 'end', renderCell: (m) => <Text hasTabularNumbers>{onHandText(m.onHandAfter)}</Text> },
    { key: 'ref', header: 'Reference', width: pixel(140), renderCell: (m) => <MovementReference m={m} /> },
    ...(!isNarrow
      ? [{ key: 'by', header: 'By', width: pixel(96), renderCell: (m: StockMovement) => <Text color="secondary">{m.createdBy?.name.split(' ')[0] ?? 'System'}</Text> }]
      : []),
    ...(canCost
      ? [
          ...(!isNarrow
            ? [{ key: 'unit', header: 'Unit cost', width: pixel(96), align: 'end' as const, renderCell: (m: StockMovement) => <CostText amountMinor={m.unitCostMinor} currency={currency} locale={shop.locale} unknownText="—" /> }]
            : []),
          { key: 'value', header: 'Value', width: pixel(96), align: 'end' as const, renderCell: (m: StockMovement) => <CostText amountMinor={m.valueMinor} currency={currency} locale={shop.locale} unknownText="—" /> },
        ]
      : []),
  ];
  return <Table aria-label="Stock movements" data={movements} idKey="id" columns={columns} density="compact" textOverflow="wrap" emptyState={emptyState} />;
}
