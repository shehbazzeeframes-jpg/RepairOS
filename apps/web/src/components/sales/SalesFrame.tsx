'use client';

/*
 * Sales frame (spec sprint5 §1.1, §3.1): h1 "Sales" + RegisterBar, link tabs New sale · Invoices · Register. On a
 * detail page (invoice, credit note, session) the page's own title is the h1, so "Sales" is plain text (one h1 per
 * page, QA S5 BUG-04).
 */

import { Badge } from '@astryxdesign/core/Badge';
import { HStack } from '@astryxdesign/core/HStack';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { Permission } from '@repairos/contracts';
import { createContext, useContext, type ReactNode } from 'react';
import { NoAccess } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { useRegister, type RegisterState } from '@/lib/register';
import { useInvoices } from '@/lib/sales-queries';
import { RegisterBar, RegisterPicker } from './RegisterBar';

export type SalesTab = 'new' | 'invoices' | 'register';

export const SALES_TABS: readonly { value: SalesTab; label: string; href: string; permissions: readonly Permission[] }[] = [
  { value: 'new', label: 'New sale', href: '/sales', permissions: ['pos.sell'] },
  { value: 'invoices', label: 'Invoices', href: '/sales/invoices', permissions: ['pos.sell'] },
  { value: 'register', label: 'Register', href: '/sales/register', permissions: ['register.operate', 'reports.view'] },
];

export function visibleSalesTabs(permissions: readonly Permission[]) {
  return SALES_TABS.filter((t) => t.permissions.some((p) => permissions.includes(p)));
}

const RegisterContext = createContext<RegisterState | null>(null);
export function useSalesRegister(): RegisterState {
  const r = useContext(RegisterContext);
  if (!r) throw new Error('useSalesRegister must be used inside SalesFrame');
  return r;
}

export function SalesFrame({ tab, isDetailPage = false, children }: { tab: SalesTab; isDetailPage?: boolean; children: ReactNode }) {
  const can = useCan();
  const allowed = can('pos.sell') || can('register.operate');
  const reg = useRegister(allowed);
  const owed = useInvoices('status=balance_due&limit=100', can('pos.sell'));
  const tabs = SALES_TABS.filter((t) => t.permissions.some((p) => can(p)));
  if (!allowed) return <NoAccess />;
  const current = tabs.find((t) => t.value === tab);
  const owedCount = owed.data?.items.length ?? 0;
  const regWarn = !reg.register?.openSession || reg.register.openSession.isStale;
  return (
    <RegisterContext.Provider value={reg}>
      <VStack gap={5}>
        <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
          {isDetailPage ? (
            <Text type="large" weight="semibold" color="secondary">
              Sales
            </Text>
          ) : (
            <Heading level={1}>Sales</Heading>
          )}
          <RegisterBar reg={reg} />
        </HStack>
        <TabList value={tab} onChange={() => undefined} hasDivider aria-label="Sales">
          {tabs.map((t) => (
            <Tab
              key={t.value}
              value={t.value}
              label={t.label}
              href={t.href}
              endContent={
                t.value === 'invoices' && owedCount > 0 ? (
                  <Badge label={String(owedCount)} />
                ) : t.value === 'register' && reg.register && regWarn ? (
                  <StatusDot variant="warning" label={reg.register.openSession ? 'Open a long time' : 'Register closed'} />
                ) : undefined
              }
            />
          ))}
        </TabList>
        {current ? children : <NoAccess />}
        <RegisterPicker reg={reg} />
      </VStack>
    </RegisterContext.Provider>
  );
}
