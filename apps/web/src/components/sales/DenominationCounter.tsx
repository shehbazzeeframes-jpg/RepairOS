'use client';

/* DenominationCounter (spec sprint5 §4.5): count notes and coins; the total is written into the amount field. */

import { Collapsible } from '@astryxdesign/core/Collapsible';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Table, pixel, proportional } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { CASH_DENOMINATIONS, type CurrencyCode, type DenominationCounts } from '@repairos/contracts';
import { useMoney } from '@/components/quote/QuotePanel';

export function denominationLabel(minor: number, currency: CurrencyCode): string {
  if (currency === 'PKR') return `Rs ${(minor / 100).toLocaleString('en-PK')}`;
  const sym = currency === 'GBP' ? '£' : '$';
  if (minor >= 100) return `${sym}${minor / 100}`;
  return currency === 'GBP' ? `${minor}p` : `${minor}¢`;
}

export function denominationTotal(counts: DenominationCounts): number {
  return Object.entries(counts).reduce((s, [v, n]) => s + Number(v) * n, 0);
}

export function DenominationCounter({
  currency,
  counts,
  onChange,
}: {
  currency: CurrencyCode;
  counts: DenominationCounts;
  onChange: (counts: DenominationCounts, totalMinor: number) => void;
}) {
  const money = useMoney();
  const d = CASH_DENOMINATIONS[currency];
  const rows = [...d.notes.map((v) => ({ v, kind: 'note' })), ...d.coins.map((v) => ({ v, kind: 'coin' }))].map((r) => ({ id: `${r.kind}-${r.v}`, ...r }));
  const total = denominationTotal(counts);
  return (
    <Collapsible trigger="Count by notes and coins" defaultIsOpen={false}>
      <VStack gap={2}>
        <Table
          aria-label="Notes and coins"
          density="compact"
          idKey="id"
          data={rows}
          columns={[
            { key: 'value', header: 'Value', width: pixel(96), renderCell: (r) => <Text>{denominationLabel(r.v, currency)}</Text> },
            {
              key: 'count',
              header: 'Count',
              width: pixel(140),
              renderCell: (r) => (
                <NumberInput
                  label={`Number of ${denominationLabel(r.v, currency)} ${r.kind === 'note' ? 'notes' : 'coins'}`}
                  isLabelHidden
                  size="sm"
                  min={0}
                  max={9999}
                  isIntegerOnly
                  value={counts[String(r.v)] ?? undefined}
                  onChange={(n) => {
                    const next = { ...counts };
                    if (!n) delete next[String(r.v)];
                    else next[String(r.v)] = n;
                    onChange(next, denominationTotal(next));
                  }}
                />
              ),
            },
            { key: 'amount', header: 'Amount', width: proportional(1), renderCell: (r) => <Text hasTabularNumbers>{money((counts[String(r.v)] ?? 0) * r.v)}</Text> },
          ]}
        />
        <Text weight="semibold" hasTabularNumbers aria-live="polite">{`Total ${money(total)}`}</Text>
      </VStack>
    </Collapsible>
  );
}
