'use client';

/*
 * Inventory frame (spec sprint4 §2): h1 "Inventory" + the summary line, then link tabs Products · Purchase orders ·
 * Suppliers · Stock take · Movements. Tabs the user lacks are not rendered; the route is the source of truth.
 */

import { Badge } from '@astryxdesign/core/Badge';
import { HStack } from '@astryxdesign/core/HStack';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { Permission } from '@repairos/contracts';
import type { ReactNode } from 'react';
import { useCan } from '@/components/RequirePermission';
import { formatMoney } from '@/lib/format';
import { useInventorySummary, usePurchaseOrders, useStockCounts } from '@/lib/inventory-queries';
import { useSession } from '@/lib/shop-context';
import { plural } from '@/lib/stock-display';

export type InventoryTab = 'products' | 'purchase-orders' | 'suppliers' | 'stock-take' | 'movements';

export interface InventoryTabDef {
  value: InventoryTab;
  label: string;
  href: string;
  /** Any of these. */
  permissions: readonly Permission[];
}

export const INVENTORY_TABS: readonly InventoryTabDef[] = [
  { value: 'products', label: 'Products', href: '/inventory/products', permissions: ['inventory.view'] },
  { value: 'purchase-orders', label: 'Purchase orders', href: '/inventory/purchase-orders', permissions: ['purchasing.manage', 'purchasing.receive'] },
  { value: 'suppliers', label: 'Suppliers', href: '/inventory/suppliers', permissions: ['purchasing.manage'] },
  { value: 'stock-take', label: 'Stock take', href: '/inventory/stock-take', permissions: ['inventory.adjust'] },
  { value: 'movements', label: 'Movements', href: '/inventory/movements', permissions: ['inventory.view'] },
];

export function visibleInventoryTabs(permissions: readonly Permission[]): InventoryTabDef[] {
  return INVENTORY_TABS.filter((t) => t.permissions.some((p) => permissions.includes(p)));
}

export function InventoryFrame({ tab, actions, children }: { tab: InventoryTab; actions?: ReactNode; children: ReactNode }) {
  const { me, shop } = useSession();
  const can = useCan();
  const tabs = visibleInventoryTabs(me.permissions);
  const summary = useInventorySummary(can('inventory.view'));
  const canPo = can('purchasing.manage') || can('purchasing.receive');
  const openPos = usePurchaseOrders(`status=${can('purchasing.manage') ? 'open' : 'all'}&limit=100`, canPo);
  const counts = useStockCounts(can('inventory.adjust'));
  const openPoCount = (openPos.data?.items ?? []).filter((p) => p.status === 'ORDERED' || p.status === 'PARTIALLY_RECEIVED' || p.status === 'DRAFT').length;
  const countOpen = (counts.data?.items ?? []).some((c) => c.status === 'OPEN');
  const s = summary.data;
  const line = s
    ? [
        plural(s.trackedCount + s.untrackedCount, 'product'),
        `${s.byStatus.low} low`,
        `${s.byStatus.out} out`,
        s.valueMinor !== undefined ? `Stock value ${formatMoney(s.valueMinor, { currency: shop.currency, locale: shop.locale })}` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : null;
  return (
    <VStack gap={5}>
      <HStack gap={3} hAlign="between" vAlign="end" wrap="wrap">
        <VStack gap={1}>
          <Heading level={1}>Inventory</Heading>
          <Text color="secondary" aria-live="polite">
            {line ?? ' '}
          </Text>
        </VStack>
        {actions}
      </HStack>
      <TabList value={tab} onChange={() => undefined} hasDivider aria-label="Inventory">
        {tabs.map((t) => (
          <Tab
            key={t.value}
            value={t.value}
            label={t.label}
            href={t.href}
            endContent={
              t.value === 'purchase-orders' && openPoCount > 0 ? (
                <Badge label={String(openPoCount)} />
              ) : t.value === 'stock-take' && countOpen ? (
                <StatusDot variant="accent" label="Count in progress" />
              ) : undefined
            }
          />
        ))}
      </TabList>
      {children}
    </VStack>
  );
}
