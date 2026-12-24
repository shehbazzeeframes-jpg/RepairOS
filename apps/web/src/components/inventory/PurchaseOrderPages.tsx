'use client';

/* Purchase orders: list (spec sprint4 §13.1) and detail (§13.3). Receivers (FD) see no cost anywhere. */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { BreadcrumbItem, Breadcrumbs } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { useHotkeys, useMediaQuery } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Selector } from '@astryxdesign/core/Selector';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { ClipboardDocumentListIcon, PlusIcon, PrinterIcon } from '@heroicons/react/24/outline';
import {
  LIST_SEARCH_DEBOUNCE_MS,
  PURCHASE_ORDER_STATUS_LABELS,
  PURCHASING_PATHS,
  PurchaseOrderDetail,
  type PurchaseOrderLine,
  type PurchaseOrderStatus,
  type PurchaseOrderSummary,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { CostText, OverdueText, PoStatusBadge } from '@/components/ui/StockBadge';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useInvalidateInventory, usePurchaseOrder, usePurchaseOrders, useSupplierNames } from '@/lib/inventory-queries';
import { useSession } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { plural, receivedText } from '@/lib/stock-display';
import { formatDayTime, formatLocalDate, formatShortDate } from '@/lib/timezone';
import { useUrlSearch } from '@/lib/use-url-search';
import { DialogFooter, PurchaseOrderNotFound } from './fields';
import { FromLowStockDialog } from './FromLowStockDialog';
import { InventoryFrame } from './InventoryFrame';
import { LabelPrintDialog, type LabelRow } from './LabelPrintDialog';
import { WriteButton } from '@/components/billing/BillingBanner';
import { gateWriteItem, useCanWrite } from '@/lib/billing';

const MANAGER_STATUSES: { value: string; label: string }[] = [
  { value: 'open', label: 'Open' },
  ...(['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'] as PurchaseOrderStatus[]).map((s) => ({ value: s, label: PURCHASE_ORDER_STATUS_LABELS[s] })),
  { value: 'all', label: 'All' },
];
const RECEIVER_STATUSES = [
  { value: 'open', label: 'To receive' },
  { value: 'RECEIVED', label: PURCHASE_ORDER_STATUS_LABELS.RECEIVED },
  { value: 'all', label: 'All' },
];

export function PurchaseOrderTable({ search, hideSupplier, pastOnly }: { search: string; hideSupplier?: boolean; pastOnly?: boolean }) {
  const { shop } = useSession();
  const can = useCan();
  const isNarrow = useMediaQuery('(max-width: 1279px)');
  const q = usePurchaseOrders(search);
  const isManager = can('purchasing.manage');
  if (q.isPending) return <RowsSkeleton rows={5} label="Loading purchase orders" />;
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  const rows = pastOnly ? q.data.items.filter((o) => o.status === 'RECEIVED' || o.status === 'CANCELLED') : q.data.items;
  const columns: TableColumn<PurchaseOrderSummary>[] = [
    { key: 'po', header: 'PO', width: pixel(112), renderCell: (o) => <Link href={`/inventory/purchase-orders/${o.id}`} weight="medium">{o.numberLabel}</Link> },
    ...(!hideSupplier ? [{ key: 'supplier', header: 'Supplier', width: proportional(1, { minWidth: 140 }), renderCell: (o: PurchaseOrderSummary) => <Text>{o.supplierName}</Text> }] : []),
    { key: 'status', header: 'Status', width: pixel(170), renderCell: (o) => <PoStatusBadge status={o.status} closedShort={o.closedShort} /> },
    { key: 'ordered', header: 'Ordered', width: pixel(104), renderCell: (o) => <Text color="secondary">{o.orderedAt ? formatShortDate(o.orderedAt, shop) : '—'}</Text> },
    {
      key: 'expected',
      header: 'Expected',
      width: pixel(128),
      renderCell: (o) => (
        <VStack gap={0.5}>
          <Text color="secondary">{o.expectedAt ? formatLocalDate(o.expectedAt, shop.locale, false) : '—'}</Text>
          {o.isOverdue ? <OverdueText /> : null}
        </VStack>
      ),
    },
    ...(!isNarrow ? [{ key: 'lines', header: 'Lines', width: pixel(64), align: 'end' as const, renderCell: (o: PurchaseOrderSummary) => <Text hasTabularNumbers>{o.lineCount}</Text> }] : []),
    { key: 'received', header: 'Received', width: pixel(96), align: 'end', renderCell: (o) => <Text hasTabularNumbers>{receivedText(o.unitsReceived, o.unitsOrdered, isNarrow)}</Text> },
    ...(isManager
      ? [{ key: 'total', header: 'Total', width: pixel(112), align: 'end' as const, renderCell: (o: PurchaseOrderSummary) => <CostText amountMinor={o.totalCostMinor} currency={o.currency} locale={shop.locale} /> }]
      : [
          {
            key: 'receive',
            header: '',
            width: pixel(104),
            renderCell: (o: PurchaseOrderSummary) =>
              o.status === 'ORDERED' || o.status === 'PARTIALLY_RECEIVED' ? <WriteButton label="Receive" size="sm" href={`/inventory/purchase-orders/${o.id}/receive`} /> : null,
          },
        ]),
  ];
  return (
    <Table
      aria-label="Purchase orders"
      data={rows}
      idKey="id"
      columns={columns}
      hasHover
      textOverflow="wrap"
      emptyState={<EmptyState isCompact title={isManager ? 'No purchase orders match these filters' : 'Nothing to receive'} />}
    />
  );
}

export function PurchaseOrderListPage() {
  const can = useCan();
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const isManager = can('purchasing.manage');
  const status = sp.get('status') ?? 'open';
  const supplierId = sp.get('supplier');
  const q = sp.get('q') ?? '';
  const [fromLow, setFromLow] = useState(sp.get('fromLowStock') === '1');
  const suppliers = useSupplierNames(isManager);
  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    const qs = next.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  const search = useUrlSearch(q, (v, mode) => {
    const next = new URLSearchParams(sp.toString());
    if (v) next.set('q', v);
    else next.delete('q');
    router[mode](`${pathname}?${next.toString()}`, { scroll: false });
  }, LIST_SEARCH_DEBOUNCE_MS);
  const api = new URLSearchParams({ status, limit: '50' });
  if (supplierId) api.set('supplierId', supplierId);
  if (q.trim()) api.set('q', q.trim());
  const list = usePurchaseOrders(api.toString());
  // ES1.2 / G17: `hasAny` false = the shop has no purchase orders at all (first use, whatever the filters).
  const none = list.data?.items.length === 0 && list.data.hasAny === false;
  const empty = none || (list.data && list.data.items.length === 0 && status === 'open' && !supplierId && !q);
  return (
    <InventoryFrame
      tab="purchase-orders"
      actions={
        isManager ? (
          <HStack gap={2}>
            <Button label="From low stock" onClick={() => setFromLow(true)} />
            <WriteButton label="New purchase order" variant="primary" icon={<Icon icon={PlusIcon} />} href="/inventory/purchase-orders/new" />
          </HStack>
        ) : undefined
      }
    >
      <title>Purchase orders · Inventory · RepairOS</title>
      <HStack gap={3} wrap="wrap" vAlign="end" role="search" aria-label="Filter purchase orders">
        <TextInput type="search" label="Search purchase orders" isLabelHidden placeholder="PO number or product" startIcon="search" value={search.value} onChange={search.onChange} onBlur={search.onBlur} width={260} />
        <Selector label="Status" isLabelHidden size="sm" value={status} onChange={(v) => set({ status: v && v !== 'open' ? v : null })} options={isManager ? MANAGER_STATUSES : RECEIVER_STATUSES} width={180} />
        {isManager ? (
          <Selector
            label="Supplier"
            isLabelHidden
            size="sm"
            hasSearch
            value={supplierId ?? ''}
            onChange={(v) => set({ supplier: v || null })}
            options={[{ value: '', label: 'Any supplier' }, ...(suppliers.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))]}
            width={180}
          />
        ) : null}
      </HStack>
      {empty ? (
        <EmptyState
          headingLevel={2}
          icon={<Icon icon={ClipboardDocumentListIcon} size="lg" color="secondary" />}
          title={isManager ? (none ? 'No purchase orders yet' : 'No open purchase orders') : 'Nothing to receive'}
          description={isManager ? 'Create one, or let RepairOS suggest orders from low stock.' : 'Deliveries your manager has ordered show here.'}
          actions={
            isManager ? (
              <HStack gap={2}>
                <WriteButton label="New purchase order" variant="primary" href="/inventory/purchase-orders/new" />
                <Button label="From low stock" onClick={() => setFromLow(true)} />
              </HStack>
            ) : undefined
          }
        />
      ) : (
        <PurchaseOrderTable search={api.toString()} />
      )}
      {fromLow ? <FromLowStockDialog onClose={() => setFromLow(false)} /> : null}
    </InventoryFrame>
  );
}

// ---------- Detail (§13.3) ----------

export function PurchaseOrderDetailPage({ id }: { id: string }) {
  const { shop } = useSession();
  const w = useCanWrite();
  const can = useCan();
  const router = useRouter();
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const q = usePurchaseOrder(id);
  const [dialog, setDialog] = useState<'order' | 'close' | 'cancel' | null>(null);
  const [labels, setLabels] = useState<LabelRow[] | null>(null);
  const [reason, setReason] = useState('');
  const isManager = can('purchasing.manage');
  const po = q.data;
  const action = useMutation({
    mutationFn: (kind: 'order' | 'close' | 'cancel') => {
      const path = kind === 'order' ? PURCHASING_PATHS.order : kind === 'close' ? PURCHASING_PATHS.close : PURCHASING_PATHS.cancel;
      const json = kind === 'cancel' ? { version: po!.version, reason: reason.trim() || null } : { version: po!.version };
      return apiFetch(apiPath(path, { id }), PurchaseOrderDetail, { method: 'POST', json });
    },
    onSuccess: (r, kind) => {
      void invalidate();
      setDialog(null);
      showToast({ body: kind === 'order' ? `${r.numberLabel} marked as ordered` : kind === 'close' ? `${r.numberLabel} closed` : `${r.numberLabel} cancelled` });
    },
  });
  useHotkeys([{ keys: 'r', onPress: () => router.push(`/inventory/purchase-orders/${id}/receive`), isDisabled: !po?.allowed.receive || po.status === 'DRAFT' || dialog !== null }]);

  if (q.isPending) return <RowsSkeleton rows={6} label="Loading purchase order" />;
  if (hasErrorCode(q.error, 'NOT_FOUND')) return <PurchaseOrderNotFound canManage={isManager} />;
  if (q.isError || !po) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;

  const remaining = (l: PurchaseOrderLine) => Math.max(0, l.qtyOrdered - l.qtyReceived);
  const short = po.lines.filter((l) => remaining(l) > 0);
  const more: DropdownMenuOption[] = [];
  if (po.allowed.close) more.push(gateWriteItem(w, { label: 'Close without the rest…', onClick: () => setDialog('close') }));
  if (po.allowed.cancel) more.push(gateWriteItem(w, { label: 'Cancel order…', onClick: () => setDialog('cancel') }));
  const columns: TableColumn<PurchaseOrderLine>[] = [
    {
      key: 'product',
      header: 'Product',
      width: proportional(1, { minWidth: 200 }),
      renderCell: (l) => (
        <VStack gap={0.5}>
          <Link href={`/inventory/products/${l.product.id}`}>{l.description}</Link>
          <Text type="supporting" color="secondary">
            {[l.product.sku, l.supplierSku ? `Supplier SKU ${l.supplierSku}` : null].filter(Boolean).join(' · ')}
          </Text>
        </VStack>
      ),
    },
    { key: 'ordered', header: 'Ordered', width: pixel(88), align: 'end', renderCell: (l) => <Text hasTabularNumbers>{l.qtyOrdered}</Text> },
    {
      key: 'received',
      header: 'Received',
      width: pixel(120),
      align: 'end',
      renderCell: (l) => (
        <HStack gap={1} vAlign="center" hAlign="end">
          <Text hasTabularNumbers>{l.qtyReceived}</Text>
          {l.qtyReceived > l.qtyOrdered ? (
            <Text type="supporting" color="secondary">
              {`+${l.qtyReceived - l.qtyOrdered} over`}
            </Text>
          ) : null}
        </HStack>
      ),
    },
    { key: 'remaining', header: 'Still to come', width: pixel(104), align: 'end', renderCell: (l) => <Text hasTabularNumbers>{po.status === 'RECEIVED' || po.status === 'CANCELLED' ? '—' : remaining(l)}</Text> },
    ...(isManager
      ? [
          { key: 'unit', header: 'Unit cost', width: pixel(104), align: 'end' as const, renderCell: (l: PurchaseOrderLine) => <CostText amountMinor={l.unitCostMinor} currency={po.currency} locale={shop.locale} /> },
          { key: 'total', header: 'Line total', width: pixel(112), align: 'end' as const, renderCell: (l: PurchaseOrderLine) => <CostText amountMinor={l.lineTotalMinor} currency={po.currency} locale={shop.locale} /> },
        ]
      : []),
  ];

  return (
    <VStack gap={5}>
      <title>{`${po.numberLabel} · Purchase orders · RepairOS`}</title>
      <Breadcrumbs>
        <BreadcrumbItem href="/inventory/products">Inventory</BreadcrumbItem>
        <BreadcrumbItem href="/inventory/purchase-orders">Purchase orders</BreadcrumbItem>
        <BreadcrumbItem>{po.numberLabel}</BreadcrumbItem>
      </Breadcrumbs>
      <HStack gap={4} hAlign="between" vAlign="start" wrap="wrap">
        <VStack gap={1}>
          <HStack gap={2} vAlign="center">
            <Heading level={1}>{po.numberLabel}</Heading>
            <PoStatusBadge status={po.status} closedShort={po.closedShort} />
          </HStack>
          {isManager ? <Link href={`/inventory/suppliers/${po.supplier.id}`}>{po.supplierName}</Link> : <Text color="secondary">{po.supplierName}</Text>}
        </VStack>
        <HStack gap={2} wrap="wrap">
          {po.status === 'DRAFT' && po.allowed.order ? <WriteButton label="Mark as ordered" variant="primary" onClick={() => setDialog('order')} /> : null}
          {po.allowed.receive && po.status !== 'DRAFT' ? <WriteButton label="Receive delivery" variant="primary" href={`/inventory/purchase-orders/${po.id}/receive`} /> : null}
          {po.allowed.edit ? <WriteButton label="Edit" href={`/inventory/purchase-orders/${po.id}/edit`} /> : null}
          {po.status === 'DRAFT' && po.allowed.receive && isManager ? <WriteButton label="Receive now" tooltip="Marks it ordered and receives" href={`/inventory/purchase-orders/${po.id}/receive`} /> : null}
          {po.allowed.print ? <Button label="Print" icon={<Icon icon={PrinterIcon} />} onClick={() => window.open(`/print/purchase-orders/${po.id}`, '_blank')} /> : null}
          {more.length ? <MoreMenu label={`More actions for ${po.numberLabel}`} alignment="end" items={more} /> : null}
        </HStack>
      </HStack>
      <MetadataList label={{ position: 'start', width: 140 }}>
        <MetadataListItem label="Ordered">{po.orderedAt ? formatShortDate(po.orderedAt, shop) : '—'}</MetadataListItem>
        <MetadataListItem label="Expected">
          <HStack gap={2} vAlign="center">
            <Text>{po.expectedAt ? formatLocalDate(po.expectedAt, shop.locale) : '—'}</Text>
            {po.isOverdue ? <OverdueText /> : null}
          </HStack>
        </MetadataListItem>
        {po.createdBy ? <MetadataListItem label="Created by">{po.createdBy.name}</MetadataListItem> : null}
        {isManager && po.totalCostMinor !== undefined ? (
          <MetadataListItem label="Total">
            <CostText amountMinor={po.totalCostMinor} currency={po.currency} locale={shop.locale} />
          </MetadataListItem>
        ) : null}
      </MetadataList>
      <Table aria-label="Order lines" data={po.lines} idKey="id" columns={columns} density="compact" textOverflow="wrap" />
      {po.receipts.length ? (
        <VStack gap={2} as="section" aria-labelledby="deliveries">
          <Heading level={2} id="deliveries">
            Deliveries
          </Heading>
          <List hasDividers>
            {po.receipts.map((r) => {
              const count = r.lines.reduce((n, l) => n + l.quantity, 0);
              return (
                <ListItem
                  key={r.id}
                  label={`Delivery ${r.number} · ${formatDayTime(r.createdAt, shop)} · ${r.receivedBy?.name ?? 'System'} · ${plural(count, 'item')}`}
                  description={r.lines.map((l) => `${l.productName} × ${l.quantity}`).join(' · ')}
                  endContent={
                    <Button
                      label="Print labels"
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setLabels(
                          r.lines.map((l) => {
                            const line = po.lines.find((x) => x.id === l.purchaseOrderLineId);
                            return { product: { id: l.productId, name: l.productName, sku: l.sku, barcode: line?.product.barcode ?? null, kind: 'PART' }, quantity: l.quantity };
                          }),
                        )
                      }
                    />
                  }
                />
              );
            })}
          </List>
        </VStack>
      ) : null}
      {po.supplierNote || po.internalNote ? (
        <Card padding={5}>
          <VStack gap={2}>
            {po.supplierNote ? (
              <VStack gap={1}>
                <Text weight="semibold">Note to supplier</Text>
                <Text>{po.supplierNote}</Text>
              </VStack>
            ) : null}
            {po.internalNote ? (
              <VStack gap={1}>
                <Text weight="semibold">Internal note</Text>
                <Text>{po.internalNote}</Text>
              </VStack>
            ) : null}
          </VStack>
        </Card>
      ) : null}
      <AlertDialog
        isOpen={dialog === 'order'}
        onOpenChange={(o) => !o && setDialog(null)}
        title={`Mark ${po.numberLabel} as ordered?`}
        description={
          action.isError ? (hasErrorCode(action.error, 'PO_EMPTY') ? 'Add at least one line first' : errorMessage(action.error)) : 'You can still add lines and change quantities. The supplier can’t be changed.'
        }
        actionLabel="Mark as ordered"
        actionVariant="primary"
        isActionLoading={action.isPending}
        onAction={() => action.mutate('order')}
      />
      <AlertDialog
        isOpen={dialog === 'close'}
        onOpenChange={(o) => !o && setDialog(null)}
        title={`Close ${po.numberLabel} without the rest?`}
        description={
          action.isError
            ? errorMessage(action.error)
            : `${short.map((l) => `${l.description}: ${remaining(l)} not delivered`).join(' · ')}. They stop counting as on order. You can't receive more on this order.`
        }
        actionLabel="Close order"
        actionVariant="primary"
        isActionLoading={action.isPending}
        onAction={() => action.mutate('close')}
      />
      {dialog === 'cancel' ? (
        <Dialog isOpen onOpenChange={(o) => !o && setDialog(null)} purpose="form" width={440}>
          <DialogHeader title={`Cancel ${po.numberLabel}?`} onOpenChange={(o) => !o && setDialog(null)} />
          <VStack gap={4} padding={6}>
            <TextInput label="Reason" isOptional value={reason} onChange={setReason} />
            {action.isError ? <Banner status="error" title={errorMessage(action.error)} /> : null}
            <DialogFooter>
              <Button label="Keep order" variant="secondary" onClick={() => setDialog(null)} />
              <WriteButton label="Cancel order" variant="destructive" isLoading={action.isPending} onClick={() => action.mutate('cancel')} />
            </DialogFooter>
          </VStack>
        </Dialog>
      ) : null}
      {labels ? <LabelPrintDialog initial={labels} onClose={() => setLabels(null)} /> : null}
    </VStack>
  );
}
