'use client';

/* Product page (spec sprint4 §4; template detail-page). */

import { Banner } from '@astryxdesign/core/Banner';
import { BreadcrumbItem, Breadcrumbs } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { useHotkeys, useMediaQuery } from '@astryxdesign/core/hooks';
import { Layout, LayoutContent, LayoutPanel } from '@astryxdesign/core/Layout';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Pagination } from '@astryxdesign/core/Pagination';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  DEVICE_TYPE_LABELS,
  PRODUCT_KIND_LABELS,
  TAX_CLASS_LABELS,
  type InventoryProductDetail,
  type ProductTicketUsage,
  type PurchaseOrderSummary,
} from '@repairos/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { LoadError, NoAccess, RowsSkeleton } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { MoneyText } from '@/components/ui/MoneyText';
import { ArchivedBadge, CostText, OnHandText, PoStatusBadge, StockBadge } from '@/components/ui/StockBadge';
import { hasErrorCode } from '@/lib/errors';
import { isTypingTarget } from '@/lib/focus';
import { useMovements, useProduct, useProductTickets, usePurchaseOrders } from '@/lib/inventory-queries';
import { priceModeLabel } from '@/lib/quote';
import { useSession } from '@/lib/shop-context';
import { onHandText, receivedText } from '@/lib/stock-display';
import { formatLocalDate, formatShortDate } from '@/lib/timezone';
import { MovementTable } from './MovementTable';
import { ProductDialogs, type ProductDialog } from './ProductDialogs';
import { WriteButton } from '@/components/billing/BillingBanner';
import { gateWriteItem, useCanWrite } from '@/lib/billing';

type DetailTab = 'movements' | 'purchase-orders' | 'tickets';

export function ProductDetailPage({ id }: { id: string }) {
  const can = useCan();
  const w = useCanWrite();
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const isWide = useMediaQuery('(min-width: 1280px)');
  const query = useProduct(id);
  const [dialog, setDialog] = useState<ProductDialog | null>(null);
  const canPo = can('purchasing.manage') || can('purchasing.receive');
  const raw = sp.get('tab');
  const tab: DetailTab = raw === 'purchase-orders' && canPo ? 'purchase-orders' : raw === 'tickets' ? 'tickets' : 'movements';
  const p = query.data;

  const labels = () => p && setDialog({ kind: 'labels', items: [{ product: p, quantity: Math.max(1, p.stock.onHand ?? 1) }], canAdd: false });
  useHotkeys([
    { keys: 'a', onPress: (e) => !isTypingTarget(e?.target ?? null) && p && setDialog({ kind: 'adjust', product: p }), isDisabled: !p || !can('inventory.adjust') || dialog !== null },
    { keys: 'r', onPress: (e) => !isTypingTarget(e?.target ?? null) && p && setDialog({ kind: 'receive', product: p }), isDisabled: !p || !can('inventory.adjust') || dialog !== null },
    { keys: 'l', onPress: (e) => !isTypingTarget(e?.target ?? null) && labels(), isDisabled: !p || dialog !== null },
    { keys: 'e', onPress: (e) => !isTypingTarget(e?.target ?? null) && p && setDialog({ kind: 'edit', productId: p.id }), isDisabled: !p || !can('inventory.manage') || dialog !== null },
  ]);

  if (query.isPending)
    return (
      <VStack gap={5}>
        <Skeleton height={40} width={320} />
        <RowsSkeleton rows={5} label="Loading product" />
      </VStack>
    );
  if (hasErrorCode(query.error, 'NOT_FOUND') || hasErrorCode(query.error, 'PRODUCT_NOT_FOUND'))
    return <EmptyState headingLevel={1} title="This product doesn't exist" actions={<Button label="Back to products" href="/inventory/products" />} />;
  if (hasErrorCode(query.error, 'FORBIDDEN')) return <NoAccess />;
  if (query.isError || !p) return <LoadError error={query.error} onRetry={() => void query.refetch()} />;

  const more: DropdownMenuOption[] = [];
  if (can('purchasing.manage') && !p.archivedAt)
    more.push({ label: 'Create purchase order', onClick: () => router.push(`/inventory/purchase-orders/new?product=${p.id}${p.preferredSupplier ? `&supplier=${p.preferredSupplier.id}` : ''}`) });
  if (can('inventory.manage') && can('inventory.view_cost')) more.push(gateWriteItem(w, { label: 'Edit average cost…', onClick: () => setDialog({ kind: 'cost', product: p }) }));
  if (can('inventory.manage'))
    more.push(
      gateWriteItem(
        w,
        p.stock.trackStock
          ? { label: 'Stop tracking stock', onClick: () => setDialog({ kind: 'stop-tracking', product: p }) }
          : { label: 'Start tracking stock', onClick: () => setDialog({ kind: 'start-tracking', product: p }) },
      ),
      gateWriteItem(w, p.archivedAt ? { label: 'Restore', onClick: () => setDialog({ kind: 'restore', product: p }) } : { label: 'Archive', onClick: () => setDialog({ kind: 'archive', products: [p] }) }),
    );

  const setTab = (t: string) => router.replace(t === 'movements' ? pathname : `${pathname}?tab=${t}`, { scroll: false });

  const stockCard = <StockCard product={p} onStart={() => setDialog({ kind: 'start-tracking', product: p })} onReceive={() => setDialog({ kind: 'receive', product: p })} onEdit={() => setDialog({ kind: 'edit', productId: p.id })} />;
  const detailsCard = <DetailsCard product={p} />;
  const tabs = (
    <VStack gap={4}>
      <TabList value={tab} onChange={setTab} hasDivider aria-label="Product history">
        <Tab value="movements" label="Movements" />
        {canPo ? <Tab value="purchase-orders" label="Purchase orders" /> : null}
        <Tab value="tickets" label="Used on tickets" />
      </TabList>
      {tab === 'movements' ? <MovementsTab product={p} /> : tab === 'purchase-orders' ? <PurchaseOrdersTab product={p} /> : <TicketsTab product={p} />}
    </VStack>
  );

  return (
    <VStack gap={5}>
      <title>{`${p.name} · Inventory · RepairOS`}</title>
      <Breadcrumbs>
        <BreadcrumbItem href="/inventory/products">Inventory</BreadcrumbItem>
        <BreadcrumbItem href="/inventory/products">Products</BreadcrumbItem>
        <BreadcrumbItem>{p.name}</BreadcrumbItem>
      </Breadcrumbs>
      <HStack gap={4} hAlign="between" vAlign="start" wrap="wrap">
        <VStack gap={1}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Heading level={1} maxLines={2}>
              {p.name}
            </Heading>
            <StockBadge status={p.stock.status} id="stock-status" />
            {p.archivedAt ? <ArchivedBadge /> : null}
          </HStack>
          <Text color="secondary">{[`SKU ${p.sku}`, p.barcode ? `Barcode ${p.barcode}` : null, PRODUCT_KIND_LABELS[p.kind]].filter(Boolean).join(' · ')}</Text>
        </VStack>
        <HStack gap={2} wrap="wrap">
          {can('inventory.adjust') ? <WriteButton label="Adjust stock" variant="primary" onClick={() => setDialog({ kind: 'adjust', product: p })} /> : null}
          {can('inventory.adjust') ? <WriteButton label="Receive stock" onClick={() => setDialog({ kind: 'receive', product: p })} /> : null}
          <Button label="Print labels" onClick={labels} />
          {can('inventory.manage') ? <WriteButton label="Edit" onClick={() => setDialog({ kind: 'edit', productId: p.id })} /> : null}
          {more.length ? <MoreMenu label={`More actions for ${p.name}`} alignment="end" items={more} /> : null}
        </HStack>
      </HStack>
      {p.archivedAt ? (
        <Banner
          status="info"
          title="This product is archived"
          description="It's hidden from pickers and search. Its history is kept."
          endContent={can('inventory.manage') ? <WriteButton label="Restore" size="sm" onClick={() => setDialog({ kind: 'restore', product: p })} /> : undefined}
        />
      ) : null}
      {isWide ? (
        <Layout
          height="auto"
          content={
            <LayoutContent isScrollable={false} label="Product history">
              <VStack paddingInlineEnd={6}>{tabs}</VStack>
            </LayoutContent>
          }
          end={
            <LayoutPanel width={360} label="Stock and details" isScrollable={false}>
              <VStack gap={4}>
                {stockCard}
                {detailsCard}
              </VStack>
            </LayoutPanel>
          }
        />
      ) : (
        <VStack gap={4}>
          {stockCard}
          {detailsCard}
          {tabs}
        </VStack>
      )}
      <ProductDialogs dialog={dialog} onClose={() => setDialog(null)} onOpen={setDialog} />
    </VStack>
  );
}

function StockCard({
  product: p,
  onStart,
  onReceive,
  onEdit,
}: {
  product: InventoryProductDetail;
  onStart: () => void;
  onReceive: () => void;
  onEdit: () => void;
}) {
  const { shop } = useSession();
  const can = useCan();
  const noun = p.kind === 'ACCESSORY' ? 'accessory' : 'part';
  const openLines = p.openPurchaseOrderLines;
  return (
    <Card padding={5}>
      <VStack gap={3} as="section" aria-labelledby="stock-card">
        <Heading level={2} id="stock-card">
          Stock
        </Heading>
        {!p.stock.trackStock ? (
          <EmptyState
            isCompact
            title={`Stock isn't tracked for this ${noun}`}
            description="Turn tracking on to count it, get low-stock alerts and take it out of stock when it's used on a ticket."
            actions={can('inventory.manage') ? <WriteButton label="Start tracking" variant="primary" onClick={onStart} /> : undefined}
          />
        ) : (
          <>
            {p.stock.status === 'NEGATIVE' ? (
              <Banner
                status="warning"
                title={`${-(p.stock.onHand ?? 0)} more ${-(p.stock.onHand ?? 0) === 1 ? 'was' : 'were'} used on tickets than you have. Receive stock or correct the count.`}
                endContent={can('inventory.adjust') ? <WriteButton label="Receive stock" size="sm" onClick={onReceive} /> : undefined}
              />
            ) : null}
            <MetadataList label={{ position: 'start', width: 132 }}>
              <MetadataListItem label="On hand">
                <HStack gap={2} vAlign="center">
                  <OnHandText onHand={p.stock.onHand} type="large" describedBy="stock-status" />
                  <StockBadge status={p.stock.status} />
                </HStack>
              </MetadataListItem>
              <MetadataListItem label="On order">
                {openLines.length === 0 ? (
                  <Text color="secondary">—</Text>
                ) : openLines.length === 1 ? (
                  <Link href={`/inventory/purchase-orders/${openLines[0]!.purchaseOrderId}`}>{`${openLines[0]!.qtyOrdered - openLines[0]!.qtyReceived} on ${openLines[0]!.numberLabel}`}</Link>
                ) : (
                  <Link href="?tab=purchase-orders">{`${p.stock.onOrder} on ${openLines.length} orders`}</Link>
                )}
              </MetadataListItem>
              <MetadataListItem label="Reorder at">
                {p.stock.reorderPoint !== null ? (
                  <Text hasTabularNumbers>{p.stock.reorderPoint}</Text>
                ) : can('inventory.manage') ? (
                  <Link onClick={onEdit}>Set a reorder point</Link>
                ) : (
                  <Text color="secondary">Not set</Text>
                )}
              </MetadataListItem>
              <MetadataListItem label="Reorder quantity">
                <Text hasTabularNumbers>{p.stock.reorderQty ?? '—'}</Text>
              </MetadataListItem>
              {p.costMinor !== undefined ? (
                <MetadataListItem label="Average cost">
                  <CostText amountMinor={p.costMinor} currency={p.currency} locale={shop.locale} />
                </MetadataListItem>
              ) : null}
              {p.stockValueMinor !== undefined ? (
                <MetadataListItem label="Stock value">
                  <CostText amountMinor={p.stockValueMinor} currency={p.currency} locale={shop.locale} />
                </MetadataListItem>
              ) : null}
            </MetadataList>
            {p.stock.coveredByPoNumber ? <Text color="secondary">{`Covered by ${p.stock.coveredByPoNumber}`}</Text> : null}
          </>
        )}
      </VStack>
    </Card>
  );
}

function DetailsCard({ product: p }: { product: InventoryProductDetail }) {
  const { shop } = useSession();
  const can = useCan();
  return (
    <Card padding={5}>
      <VStack gap={3} as="section" aria-labelledby="details-card">
        <Heading level={2} id="details-card">
          Details
        </Heading>
        <MetadataList label={{ position: 'start', width: 132 }}>
          <MetadataListItem label="Price">
            <HStack gap={1} vAlign="center">
              {p.priceMinor === 0 ? <Text>Free</Text> : <MoneyText amountMinor={p.priceMinor} currency={p.currency} locale={shop.locale} />}
              <Text type="supporting" color="secondary">
                {priceModeLabel(shop.pricesIncludeTax, shop.country)}
              </Text>
            </HStack>
          </MetadataListItem>
          <MetadataListItem label="Tax class">{TAX_CLASS_LABELS[p.taxClass]}</MetadataListItem>
          <MetadataListItem label="Category">{p.category?.name ?? 'No category'}</MetadataListItem>
          <MetadataListItem label="Kind">{PRODUCT_KIND_LABELS[p.kind]}</MetadataListItem>
          <MetadataListItem label="Preferred supplier">
            {p.preferredSupplier && can('purchasing.manage') ? (
              <Link href={`/inventory/suppliers/${p.preferredSupplier.id}`}>{p.preferredSupplier.name}</Link>
            ) : (
              (p.preferredSupplierName ?? '—')
            )}
          </MetadataListItem>
          <MetadataListItem label="Supplier SKU">{p.supplierSku ?? '—'}</MetadataListItem>
          <MetadataListItem label="Fits">
            {p.compatibleModels.length
              ? p.compatibleModels.map((m) => [m.brand, m.model ?? `any ${DEVICE_TYPE_LABELS[m.deviceType].toLowerCase()}`].join(' ')).join(' · ')
              : 'Any device'}
          </MetadataListItem>
          {p.notes ? <MetadataListItem label="Notes">{p.notes}</MetadataListItem> : null}
        </MetadataList>
      </VStack>
    </Card>
  );
}

function MovementsTab({ product }: { product: InventoryProductDetail }) {
  const can = useCan();
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [page, setPage] = useState(1);
  const q = useMovements(new URLSearchParams({ productId: product.id, limit: '25', ...(cursors[page - 1] ? { cursor: cursors[page - 1]! } : {}) }).toString());
  if (q.isPending) return <RowsSkeleton rows={5} label="Loading movements" />;
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <VStack gap={3}>
      <MovementTable
        movements={q.data.items}
        currency={product.currency}
        showProduct={false}
        canCost={can('inventory.view_cost')}
        emptyState={<EmptyState isCompact title="No stock changes yet" description="Receiving, counting and using this part on tickets show here." />}
      />
      {q.data.nextCursor || page > 1 ? (
        <HStack hAlign="end">
          <Pagination
            label="Movement pages"
            variant="compact"
            page={page}
            hasMore={!!q.data.nextCursor}
            onChange={(n) => {
              if (n > page && q.data.nextCursor) setCursors((c) => Object.assign([...c], { [page]: q.data.nextCursor }));
              setPage(n);
            }}
          />
        </HStack>
      ) : null}
    </VStack>
  );
}

function PurchaseOrdersTab({ product }: { product: InventoryProductDetail }) {
  const { shop } = useSession();
  const can = useCan();
  const q = usePurchaseOrders(`productId=${product.id}&status=all`);
  if (q.isPending) return <RowsSkeleton rows={3} label="Loading purchase orders" />;
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  const columns: TableColumn<PurchaseOrderSummary>[] = [
    { key: 'po', header: 'Order', width: pixel(120), renderCell: (o) => <Link href={`/inventory/purchase-orders/${o.id}`}>{o.numberLabel}</Link> },
    { key: 'supplier', header: 'Supplier', width: proportional(1, { minWidth: 140 }), renderCell: (o) => <Text>{o.supplierName}</Text> },
    { key: 'status', header: 'Status', width: pixel(160), renderCell: (o) => <PoStatusBadge status={o.status} closedShort={o.closedShort} /> },
    { key: 'ordered', header: 'Ordered', width: pixel(104), renderCell: (o) => <Text color="secondary">{o.orderedAt ? formatShortDate(o.orderedAt, shop) : '—'}</Text> },
    { key: 'received', header: 'Received', width: pixel(96), align: 'end', renderCell: (o) => <Text hasTabularNumbers>{receivedText(o.unitsReceived, o.unitsOrdered)}</Text> },
    { key: 'expected', header: 'Expected', width: pixel(104), renderCell: (o) => <Text color="secondary">{o.expectedAt ? formatLocalDate(o.expectedAt, shop.locale, false) : '—'}</Text> },
  ];
  return (
    <Table
      aria-label="Purchase orders with this product"
      data={q.data.items}
      idKey="id"
      columns={columns}
      density="compact"
      emptyState={
        <EmptyState
          isCompact
          title="Not on any purchase order"
          actions={can('purchasing.manage') ? <WriteButton label="Create purchase order" href={`/inventory/purchase-orders/new?product=${product.id}`} /> : undefined}
        />
      }
    />
  );
}

function TicketsTab({ product }: { product: InventoryProductDetail }) {
  const { shop } = useSession();
  const q = useProductTickets(product.id);
  if (q.isPending) return <RowsSkeleton rows={3} label="Loading tickets" />;
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  const columns: TableColumn<ProductTicketUsage>[] = [
    { key: 'ticket', header: 'Ticket', width: pixel(120), renderCell: (u) => <Link href={`/tickets/${u.ticket.id}`}>{u.ticket.numberLabel}</Link> },
    { key: 'status', header: 'Status', width: proportional(1, { minWidth: 120 }), renderCell: (u) => <Text>{u.ticket.statusName}</Text> },
    { key: 'date', header: 'Date', width: pixel(104), renderCell: (u) => <Text color="secondary">{formatShortDate(u.lastMovementAt, shop)}</Text> },
    {
      key: 'qty',
      header: 'Used',
      width: pixel(160),
      align: 'end',
      renderCell: (u) => <Text hasTabularNumbers>{u.netQuantity === 0 ? 'Returned to stock' : onHandText(u.netQuantity)}</Text>,
    },
  ];
  return (
    <Table
      aria-label="Tickets that used this product"
      data={q.data.items.map((u) => ({ ...u, id: u.ticket.id }))}
      idKey="id"
      columns={columns as TableColumn<ProductTicketUsage & { id: string }>[]}
      density="compact"
      emptyState={<EmptyState isCompact title="Not used on any ticket yet" />}
    />
  );
}
