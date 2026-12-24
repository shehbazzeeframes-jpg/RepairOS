'use client';

/* Customer → Invoices tab and the "Owes" badge (spec sprint5 §12). `GET /api/customers/:id/invoices` (`pos.sell`). */

import { Badge } from '@astryxdesign/core/Badge';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { Table, pixel, proportional } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { useMoney } from '@/components/quote/QuotePanel';
import { negMoney } from '@/lib/sales-display';
import { useCustomerInvoices } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { formatShortDate } from '@/lib/timezone';
import { InvoiceStatusBadge } from './Badges';

export function OwesBadge({ balanceDueMinor }: { balanceDueMinor: number | undefined }) {
  const money = useMoney();
  if (!balanceDueMinor) return null;
  return <Badge variant="warning" label={`Owes ${money(balanceDueMinor)}`} />;
}

const KIND_LABEL = { INVOICE: 'Invoice', DEPOSIT: 'Deposit', CREDIT_NOTE: 'Credit note' } as const;

export function CustomerInvoicesTab({ customerId }: { customerId: string }) {
  const { shop } = useSession();
  const money = useMoney();
  const q = useCustomerInvoices(customerId);
  if (q.isPending) return <RowsSkeleton rows={3} />;
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  const d = q.data;
  if (!d.items.length) return <EmptyState isCompact title="No invoices yet." />;
  return (
    <VStack gap={3}>
      <HStack gap={4} wrap="wrap">
        <Text>{`${d.invoiceCount} invoices`}</Text>
        <Text>{`Paid this year ${money(d.paidThisYearMinor)}`}</Text>
        {d.owedMinor ? <Text weight="semibold">{`Owes ${money(d.owedMinor)}`}</Text> : null}
      </HStack>
      <Table
        aria-label="Invoices"
        density="compact"
        idKey="id"
        data={d.items}
        columns={[
          { key: 'date', header: 'Date', width: pixel(110), renderCell: (r) => <Text>{formatShortDate(r.at, shop)}</Text> },
          {
            key: 'doc',
            header: 'Document',
            width: proportional(1),
            renderCell: (r) => (
              <VStack gap={0.5}>
                {r.kind === 'INVOICE' ? (
                  <Link href={`/sales/invoices/${r.id}`}>{r.label}</Link>
                ) : r.kind === 'CREDIT_NOTE' ? (
                  <Link href={`/sales/credit-notes/${r.id}`}>{r.label}</Link>
                ) : (
                  <Text>{r.label}</Text>
                )}
                <Text type="supporting" color="secondary">
                  {KIND_LABEL[r.kind]}
                </Text>
              </VStack>
            ),
          },
          {
            key: 'tickets',
            header: 'Tickets',
            width: pixel(140),
            renderCell: (r) => (
              <HStack gap={1} wrap="wrap">
                {r.tickets.map((t) => (
                  <Link key={t.id} href={`/tickets/${t.id}`}>
                    {t.numberLabel}
                  </Link>
                ))}
              </HStack>
            ),
          },
          { key: 'total', header: 'Total', width: pixel(112), renderCell: (r) => <Text hasTabularNumbers>{r.kind === 'CREDIT_NOTE' ? negMoney(r.totalMinor, money) : money(r.totalMinor)}</Text> },
          { key: 'balance', header: 'Balance', width: pixel(112), renderCell: (r) => <Text hasTabularNumbers>{r.balanceDueMinor ? money(r.balanceDueMinor) : '—'}</Text> },
          { key: 'status', header: 'Status', width: pixel(150), renderCell: (r) => (r.status ? <InvoiceStatusBadge status={r.status} totalMinor={r.totalMinor} /> : null) },
        ]}
      />
    </VStack>
  );
}
