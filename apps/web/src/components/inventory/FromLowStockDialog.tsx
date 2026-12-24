'use client';

/* Create purchase orders from low stock (spec sprint4 §14, LS4). */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { WriteButton } from '@/components/billing/BillingBanner';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import {
  FromLowStockResponse,
  PURCHASING_PATHS,
  type FromLowStockInput,
  type LowStockGroup,
  type LowStockItem,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { LoadError } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useIdempotencyKey, useInvalidateInventory, useLowStock, useSupplierNames } from '@/lib/inventory-queries';
import { onHandText, plural } from '@/lib/stock-display';
import { DialogFooter } from './fields';

interface GroupState {
  key: string;
  supplierId: string;
  addToPoId: string;
  makePreferred: boolean;
  lines: Record<string, { checked: boolean; quantity: number }>;
}

const groupKey = (g: LowStockGroup) => g.supplier?.id ?? 'none';

export function initialGroupState(groups: readonly LowStockGroup[]): GroupState[] {
  return groups.map((g) => ({
    key: groupKey(g),
    supplierId: g.supplier?.id ?? '',
    addToPoId: '',
    makePreferred: false,
    lines: Object.fromEntries(g.items.map((i) => [i.productId, { checked: !i.covered, quantity: i.suggestedQty }])),
  }));
}

/** The API body from the dialog state: groups with a supplier and ≥ 1 ticked row. */
export function fromLowStockBody(state: readonly GroupState[]): FromLowStockInput {
  return {
    groups: state
      .filter((g) => g.supplierId && Object.values(g.lines).some((l) => l.checked))
      .map((g) => ({
        supplierId: g.supplierId,
        addToPoId: g.addToPoId || null,
        makePreferred: g.makePreferred,
        lines: Object.entries(g.lines)
          .filter(([, l]) => l.checked)
          .map(([productId, l]) => ({ productId, quantity: l.quantity })),
      })),
  };
}

export function FromLowStockDialog({ productIds, onClose }: { productIds?: readonly string[]; onClose: () => void }) {
  const can = useCan();
  const low = useLowStock();
  const suppliers = useSupplierNames();
  const invalidate = useInvalidateInventory();
  const idem = useIdempotencyKey();
  const groups = useMemo(() => {
    const gs = low.data?.groups ?? [];
    if (!productIds?.length) return gs;
    const set = new Set(productIds);
    return gs.map((g) => ({ ...g, items: g.items.filter((i) => set.has(i.productId)) })).filter((g) => g.items.length);
  }, [low.data, productIds]);
  const [state, setState] = useState<GroupState[] | null>(null);
  const current = state ?? initialGroupState(groups);
  const patch = (key: string, p: Partial<GroupState>) => setState(current.map((g) => (g.key === key ? { ...g, ...p } : g)));
  const body = fromLowStockBody(current);
  const productCount = body.groups.reduce((n, g) => n + g.lines.length, 0);
  const create = useMutation({
    mutationFn: () =>
      apiFetch(PURCHASING_PATHS.fromLowStock, FromLowStockResponse, { method: 'POST', json: body, headers: { 'Idempotency-Key': idem.key } }),
    onSuccess: () => {
      idem.renew();
      void invalidate();
    },
  });

  if (create.data) {
    const made = create.data.purchaseOrders.filter((p) => p.created);
    const added = create.data.purchaseOrders.filter((p) => !p.created);
    return (
      <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={840}>
        <DialogHeader title="Create purchase orders" onOpenChange={(o) => !o && onClose()} />
        <VStack gap={4} padding={6} aria-live="polite">
          <HStack gap={2} vAlign="center">
            <Icon icon={CheckCircleIcon} color="success" />
            <Heading level={3}>{made.length ? 'Purchase orders created' : 'Purchase orders updated'}</Heading>
          </HStack>
          <HStack gap={1} wrap="wrap" vAlign="center">
            <Text>{made.length ? 'Created' : 'Added lines to'}</Text>
            {[...made, ...added].map((p, i, all) => (
              <Link key={p.id} href={`/inventory/purchase-orders/${p.id}`}>
                {`${p.numberLabel}${i < all.length - 1 ? ',' : ''}`}
              </Link>
            ))}
          </HStack>
          <Text color="secondary">They&apos;re drafts: check them and mark them as ordered.</Text>
          <DialogFooter>
            <Button label="Close" variant="primary" onClick={onClose} />
          </DialogFooter>
        </VStack>
      </Dialog>
    );
  }

  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={840}>
      <DialogHeader title="Create purchase orders" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <Text color="secondary">
          Low products, grouped by preferred supplier. Quantities are suggestions; change them before creating. Orders are created as drafts.
        </Text>
        {low.isPending ? (
          <Skeleton height={160} />
        ) : low.isError ? (
          <LoadError error={low.error} onRetry={() => void low.refetch()} />
        ) : groups.length === 0 ? (
          <EmptyState title="Nothing is low right now" />
        ) : (
          groups.map((g) => {
            const gs = current.find((x) => x.key === groupKey(g))!;
            const noSupplier = !g.supplier;
            const columns: TableColumn<LowStockItem>[] = [
              {
                key: 'pick',
                header: '',
                width: pixel(40),
                renderCell: (i) => (
                  <CheckboxInput
                    label={`Order ${i.name}`}
                    isLabelHidden
                    isDisabled={!gs.supplierId}
                    value={gs.lines[i.productId]?.checked ?? false}
                    onChange={(checked) => patch(gs.key, { lines: { ...gs.lines, [i.productId]: { ...gs.lines[i.productId]!, checked } } })}
                  />
                ),
              },
              {
                key: 'name',
                header: 'Product',
                width: proportional(1, { minWidth: 200 }),
                renderCell: (i) => (
                  <VStack gap={0.5}>
                    <Text weight="medium">{i.name}</Text>
                    <Text type="supporting" color="secondary">
                      {i.covered ? `Covered by ${i.coveredByPoNumber ?? 'open orders'}` : i.sku}
                    </Text>
                  </VStack>
                ),
              },
              { key: 'onHand', header: 'On hand', width: pixel(80), align: 'end', renderCell: (i) => <Text hasTabularNumbers>{onHandText(i.onHand)}</Text> },
              { key: 'onOrder', header: 'On order', width: pixel(80), align: 'end', renderCell: (i) => <Text hasTabularNumbers>{i.onOrder || '—'}</Text> },
              { key: 'reorder', header: 'Reorder at', width: pixel(88), align: 'end', renderCell: (i) => <Text hasTabularNumbers>{i.reorderPoint ?? '—'}</Text> },
              {
                key: 'qty',
                header: 'Quantity',
                width: pixel(112),
                renderCell: (i) => (
                  <NumberInput
                    label={`Quantity of ${i.name}`}
                    isLabelHidden
                    size="sm"
                    isIntegerOnly
                    min={1}
                    max={99_999}
                    value={gs.lines[i.productId]?.quantity ?? 1}
                    onChange={(v) => patch(gs.key, { lines: { ...gs.lines, [i.productId]: { ...gs.lines[i.productId]!, quantity: Math.max(1, v ?? 1) } } })}
                  />
                ),
              },
            ];
            return (
              <Card key={gs.key} padding={4}>
                <VStack gap={3} as="section">
                  <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
                    <Heading level={3}>{`${g.supplier?.name ?? 'No supplier'} · ${plural(g.items.length, 'product')}`}</Heading>
                    {noSupplier ? (
                      <Selector
                        label="Choose a supplier"
                        isLabelHidden
                        size="sm"
                        hasSearch
                        placeholder="Choose a supplier"
                        value={gs.supplierId}
                        onChange={(v) => patch(gs.key, { supplierId: v ?? '' })}
                        options={(suppliers.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))}
                        width={220}
                      />
                    ) : (
                      <Selector
                        label="Order into"
                        size="sm"
                        value={gs.addToPoId}
                        onChange={(v) => patch(gs.key, { addToPoId: v ?? '' })}
                        options={[
                          { value: '', label: 'New draft order' },
                          ...(g.existingDraft ? [{ value: g.existingDraft.purchaseOrderId, label: `Add to ${g.existingDraft.numberLabel} (draft)` }] : []),
                        ]}
                        width={220}
                      />
                    )}
                  </HStack>
                  {noSupplier && !gs.supplierId ? (
                    <Text type="supporting" color="secondary">
                      Choose a supplier to order these
                    </Text>
                  ) : null}
                  {noSupplier && can('inventory.manage') ? (
                    <CheckboxInput
                      label="Make this the preferred supplier for these products"
                      value={gs.makePreferred}
                      onChange={(makePreferred) => patch(gs.key, { makePreferred })}
                    />
                  ) : null}
                  <Table data={g.items} idKey="productId" columns={columns} density="compact" />
                </VStack>
              </Card>
            );
          })
        )}
        {create.isError ? (
          <Banner
            status={hasErrorCode(create.error, 'PO_STATE_INVALID', 'STALE_RECORD') ? 'warning' : 'error'}
            title={hasErrorCode(create.error, 'PO_STATE_INVALID', 'STALE_RECORD') ? 'That order is no longer a draft. Choose New draft order.' : errorMessage(create.error)}
          />
        ) : null}
        <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
          <Text color="secondary">{`${plural(body.groups.length, 'order')} · ${plural(productCount, 'product')}`}</Text>
          <DialogFooter>
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <WriteButton
              label={`Create ${plural(body.groups.length, 'order')}`}
              variant="primary"
              isDisabled={body.groups.length === 0}
              isLoading={create.isPending}
              onClick={() => create.mutate()}
            />
          </DialogFooter>
        </HStack>
      </VStack>
    </Dialog>
  );
}
