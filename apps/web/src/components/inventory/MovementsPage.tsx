'use client';

/* Inventory → Movements (spec sprint4 §7.1, SL1.5): the shop's stock ledger. */

import { Button } from '@astryxdesign/core/Button';
import type { ISODateString } from '@astryxdesign/core/Calendar';
import { DateRangeInput } from '@astryxdesign/core/DateRangeInput';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Pagination } from '@astryxdesign/core/Pagination';
import { Selector } from '@astryxdesign/core/Selector';
import { useToast } from '@astryxdesign/core/Toast';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { ArrowDownTrayIcon } from '@heroicons/react/24/outline';
import {
  INVENTORY_PATHS,
  STOCK_MOVEMENT_KIND_LABELS,
  type StockMovementKind,
} from '@repairos/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { downloadFile } from '@/lib/download';
import { errorMessage } from '@/lib/errors';
import { useMovements, useProduct } from '@/lib/inventory-queries';
import { useSession } from '@/lib/shop-context';
import { todayInZone } from '@/lib/timezone';
import { InventoryFrame } from './InventoryFrame';
import { MovementTable } from './MovementTable';
import { ProductDialogs, type ProductDialog } from './ProductDialogs';
import { ProductPicker } from './ProductPicker';
import { WriteButton } from '@/components/billing/BillingBanner';

const KINDS: StockMovementKind[] = ['RECEIVE_PO', 'MANUAL_RECEIVE', 'TICKET_USE', 'TICKET_RETURN', 'ADJUSTMENT', 'COUNT', 'IMPORT'];

export function MovementsPage() {
  const { shop } = useSession();
  const showToast = useToast();
  const can = useCan();
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const productId = sp.get('product');
  const kind = sp.get('kind') as StockMovementKind | null;
  const from = sp.get('from');
  const to = sp.get('to');
  const key = sp.toString();
  const [paging, setPaging] = useState<{ key: string; cursors: (string | null)[]; page: number }>({ key, cursors: [null], page: 1 });
  const { cursors, page } = paging.key === key ? paging : { cursors: [null], page: 1 };
  const [dialog, setDialog] = useState<ProductDialog | null>(null);
  const [pickingAdjust, setPickingAdjust] = useState(false);
  const product = useProduct(productId);

  const api = new URLSearchParams();
  if (productId) api.set('productId', productId);
  if (kind) api.set('kind', kind);
  if (from) api.set('from', from);
  if (to) api.set('to', to);
  const exportQs = api.toString();
  api.set('limit', '50');
  const cursor = cursors[page - 1];
  if (cursor) api.set('cursor', cursor);
  const list = useMovements(api.toString());

  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    const qs = next.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  const hasFilters = !!(productId || kind || from || to);

  return (
    <InventoryFrame
      tab="movements"
      actions={
        <HStack gap={2} wrap="wrap">
          <Button
            label="Export CSV"
            icon={<Icon icon={ArrowDownTrayIcon} />}
            onClick={() =>
              // Review S4-4: over 15,000 rows the API answers 422 EXPORT_TOO_LARGE ("Choose a shorter date range").
              void downloadFile(`${INVENTORY_PATHS.movementsExport}${exportQs ? `?${exportQs}` : ''}`, `stock-movements-${todayInZone(shop.timezone)}.csv`).catch((e) =>
                showToast({ body: errorMessage(e), type: 'error' }),
              )
            }
          />
          {can('inventory.adjust') ? <WriteButton label="Adjust stock…" onClick={() => setPickingAdjust((v) => !v)} /> : null}
        </HStack>
      }
    >
      <title>Movements · Inventory · RepairOS</title>
      {pickingAdjust ? (
        <HStack gap={2} vAlign="end">
          <ProductPicker
            label="Product to adjust"
            onPick={(p) => {
              setPickingAdjust(false);
              setDialog({ kind: 'adjust', product: p });
            }}
          />
        </HStack>
      ) : null}
      <HStack gap={3} wrap="wrap" vAlign="end" role="search" aria-label="Filter movements">
        {productId ? (
          <Token label={product.data?.name ?? 'Product'} onRemove={() => set({ product: null })} />
        ) : (
          <ProductPicker label="Product" isLabelHidden size="sm" width={260} onPick={(p) => set({ product: p.id })} />
        )}
        <Selector
          label="Kind"
          isLabelHidden
          size="sm"
          value={kind ?? ''}
          onChange={(v) => set({ kind: v || null })}
          options={[{ value: '', label: 'Any kind' }, ...KINDS.map((k) => ({ value: k, label: STOCK_MOVEMENT_KIND_LABELS[k] }))]}
          width={200}
        />
        <DateRangeInput
          label="Dates"
          isLabelHidden
          placeholder="Any date"
          size="sm"
          value={from && to ? { start: from as ISODateString, end: to as ISODateString } : null}
          onChange={(r) => set({ from: r?.start ?? null, to: r?.end ?? null })}
        />
        {hasFilters ? <Button label="Clear filters" variant="ghost" size="sm" onClick={() => router.push(pathname)} /> : null}
      </HStack>
      {list.isPending ? (
        <RowsSkeleton rows={8} label="Loading movements" />
      ) : list.isError ? (
        <LoadError error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <VStack gap={3}>
          <MovementTable
            movements={list.data.items}
            currency={shop.currency}
            showProduct
            canCost={can('inventory.view_cost')}
            emptyState={
              hasFilters && list.data.hasAny !== false ? (
                <EmptyState isCompact title="No movements match these filters" actions={<Button label="Clear filters" variant="ghost" onClick={() => router.push(pathname)} />} />
              ) : (
                <EmptyState isCompact title="No stock changes yet" description="Receiving, counting and using parts on tickets show here." />
              )
            }
          />
          <HStack hAlign="end">
            <Pagination
              label="Movement pages"
              variant="compact"
              page={page}
              hasMore={!!list.data.nextCursor}
              onChange={(p) => {
                const next = [...cursors];
                if (p > page && list.data?.nextCursor) next[page] = list.data.nextCursor;
                setPaging({ key, cursors: next, page: p });
              }}
            />
          </HStack>
        </VStack>
      )}
      <ProductDialogs dialog={dialog} onClose={() => setDialog(null)} onOpen={setDialog} />
    </InventoryFrame>
  );
}
