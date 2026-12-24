'use client';

/*
 * Reports hub (spec sprint6 §2): four groups of ClickableCards (Money, Repairs, Stock, Cash) with the one-line
 * definition; search narrows them ("/" focuses it); no match → no-results empty state.
 */

import { Card } from '@astryxdesign/core/Card';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { REPORTS, REPORT_KEYS, type ReportGroup } from '@repairos/contracts';
import { useRef, useState } from 'react';
import { NoAccess, PageEmpty } from '@/components/PageStates';
import { can } from '@/lib/permissions';
import { useSession } from '@/lib/shop-context';

const GROUPS: { key: ReportGroup; title: string }[] = [
  { key: 'money', title: 'Money' },
  { key: 'repairs', title: 'Repairs' },
  { key: 'stock', title: 'Stock' },
  { key: 'cash', title: 'Cash' },
];

export function ReportsHub() {
  const { me } = useSession();
  const [q, setQ] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useHotkeys([{ keys: '/', onPress: () => ref.current?.focus() }]);
  if (!can(me.permissions, 'reports.view')) return <NoAccess />;
  const needle = q.trim().toLowerCase();
  const match = (k: (typeof REPORT_KEYS)[number]) =>
    !needle || REPORTS[k].title.toLowerCase().includes(needle) || REPORTS[k].definition.toLowerCase().includes(needle);
  const shown = REPORT_KEYS.filter(match);
  return (
    <VStack gap={6}>
      <HStack gap={4} hAlign="between" vAlign="end" wrap="wrap">
        <VStack gap={1}>
          <Heading level={1}>Reports</Heading>
          <Text color="secondary">Sales, tax, repairs, stock and cash for your shop.</Text>
        </VStack>
        <TextInput ref={ref} type="search" label="Search reports" isLabelHidden placeholder="Search reports" value={q} onChange={setQ} width={280} />
      </HStack>
      {shown.length === 0 ? (
        <Card padding={6}>
          <PageEmpty kind="no-results" title={`No reports match “${q.trim()}”`} action={{ label: 'Clear search', onClick: () => setQ('') }} />
        </Card>
      ) : (
        GROUPS.map((g) => {
          const keys = shown.filter((k) => REPORTS[k].group === g.key);
          if (!keys.length) return null;
          return (
            <VStack key={g.key} gap={3} as="section" aria-labelledby={`rg-${g.key}`}>
              <Heading level={2} id={`rg-${g.key}`}>
                {g.title}
              </Heading>
              <Grid columns={{ minWidth: 260, max: 3 }} gap={4}>
                {keys.map((k) => (
                  <ClickableCard key={k} href={REPORTS[k].path} label={REPORTS[k].title} padding={4}>
                    <VStack gap={1}>
                      <Text weight="semibold">{REPORTS[k].title}</Text>
                      <Text type="supporting" color="secondary">
                        {REPORTS[k].definition}
                      </Text>
                    </VStack>
                  </ClickableCard>
                ))}
              </Grid>
            </VStack>
          );
        })
      )}
    </VStack>
  );
}
