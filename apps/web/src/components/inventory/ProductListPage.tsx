'use client';

/* Inventory → Products (spec sprint4 §3; template table-filter). Filters live in the URL; keyset pages. */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Pagination } from '@astryxdesign/core/Pagination';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import {
  Table,
  TableSelectionToolbar,
  pixel,
  proportional,
  useTableSelection,
  useTableSelectionState,
  type TableColumn,
} from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { ArrowDownTrayIcon, CheckCircleIcon, CubeIcon, DocumentArrowUpIcon, PlusIcon } from '@heroicons/react/24/outline';
import {
  INVENTORY_PATHS,
  LIST_SEARCH_DEBOUNCE_MS,
  PAGE_SIZES,
  PRODUCT_KIND_LABELS,
  productsCsvFilename,
  type InventoryProductRow,
  type ProductKind,
  type StockFilter,
} from '@repairos/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { MoneyText } from '@/components/ui/MoneyText';
import { CostText, StockCell } from '@/components/ui/StockBadge';
import { downloadFile } from '@/lib/download';
import { isTypingTarget, onRowLinkKeyDown } from '@/lib/focus';
import { formatMoney } from '@/lib/format';
import { useCategories, useInventorySummary, useProductList, useSupplierNames } from '@/lib/inventory-queries';
import { useSession } from '@/lib/shop-context';
import { isScanShaped, plural } from '@/lib/stock-display';
import { todayInZone } from '@/lib/timezone';
import { useUrlSearch } from '@/lib/use-url-search';
import { TaxModeNoticeBanner } from '@/components/TaxModeNoticeBanner';
import { InventoryFrame } from './InventoryFrame';
import { ProductDialogs, type ProductDialog } from './ProductDialogs';
import { WriteButton } from '@/components/billing/BillingBanner';
import { gateWriteItem, useCanWrite } from '@/lib/billing';

export interface ProductFilters {
  q: string;
  stock: StockFilter | null;
  categoryId: string | null;
  kind: ProductKind | null;
  supplierId: string | null;
  sort: 'name' | 'on_hand' | 'last_movement';
  archived: boolean;
  limit: number;
}

const STOCK_VALUES: readonly StockFilter[] = ['in', 'low', 'out', 'negative', 'untracked'];

export function productFiltersFrom(sp: URLSearchParams): ProductFilters {
  const stock = sp.get('stock') as StockFilter | null;
  const kind = sp.get('kind');
  const sort = sp.get('sort');
  const limit = Number(sp.get('limit'));
  return {
    q: sp.get('q') ?? '',
    stock: stock && STOCK_VALUES.includes(stock) ? stock : null,
    categoryId: sp.get('category'),
    kind: kind === 'PART' || kind === 'ACCESSORY' ? kind : null,
    supplierId: sp.get('supplier'),
    sort: sort === 'on_hand' || sort === 'last_movement' ? sort : 'name',
    archived: sp.get('archived') === '1',
    limit: (PAGE_SIZES as readonly number[]).includes(limit) ? limit : 25,
  };
}

export function productFiltersToUrl(f: ProductFilters): string {
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.stock) p.set('stock', f.stock);
  if (f.categoryId) p.set('category', f.categoryId);
  if (f.kind) p.set('kind', f.kind);
  if (f.supplierId) p.set('supplier', f.supplierId);
  if (f.sort !== 'name') p.set('sort', f.sort);
  if (f.archived) p.set('archived', '1');
  if (f.limit !== 25) p.set('limit', String(f.limit));
  return p.toString();
}

export function productFiltersToApi(f: ProductFilters, cursor: string | null): string {
  const p = new URLSearchParams();
  if (f.q.trim()) p.set('q', f.q.trim());
  if (f.stock) p.set('stock', f.stock);
  if (f.categoryId) p.set('categoryId', f.categoryId);
  if (f.kind) p.set('kind', f.kind);
  if (f.supplierId) p.set('supplierId', f.supplierId);
  p.set('sort', f.sort);
  p.set('archived', f.archived ? 'all' : 'active');
  p.set('limit', String(f.limit));
  if (cursor) p.set('cursor', cursor);
  return p.toString();
}

const hasFilters = (f: ProductFilters) => !!(f.q || f.stock || f.categoryId || f.kind || f.supplierId || f.archived);

export function ProductListPage() {
  const { shop } = useSession();
  const w = useCanWrite();
  const can = useCan();
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const isNarrow = useMediaQuery('(max-width: 1279px)');
  // Barcode only where it fits next to the cost columns (spec §3.2 lists it as the first column to drop).
  const isExtraWide = useMediaQuery('(min-width: 1600px)');
  const filters = useMemo(() => productFiltersFrom(new URLSearchParams(sp.toString())), [sp]);
  const urlKey = productFiltersToUrl(filters);
  const [paging, setPaging] = useState<{ key: string; cursors: (string | null)[]; page: number }>({ key: urlKey, cursors: [null], page: 1 });
  const { cursors, page } = paging.key === urlKey ? paging : { cursors: [null], page: 1 };
  const list = useProductList(productFiltersToApi(filters, cursors[page - 1] ?? null));
  const summary = useInventorySummary();
  const categories = useCategories();
  const suppliers = useSupplierNames();
  // `?new=1&barcode=…` (scan-anywhere "Create product") opens the drawer with the scanned code.
  // `?stock=low&createPos=1` (the low-stock digest's second button, D14) opens "Create purchase orders";
  // without `purchasing.manage` the user just gets the Low list.
  const [dialog, setDialog] = useState<ProductDialog | null>(() =>
    sp.get('new') === '1' && can('inventory.manage')
      ? { kind: 'new', barcode: sp.get('barcode') ?? undefined }
      : sp.get('createPos') === '1' && sp.get('stock') === 'low' && can('purchasing.manage')
        ? { kind: 'from-low-stock' }
        : null,
  );
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [untrackedDismissed, setUntrackedDismissed] = useState(false);
  const searchRef = useRef<HTMLElement>(null);
  const canCost = can('inventory.view_cost');

  const navigate = (next: ProductFilters, mode: 'push' | 'replace' = 'push') => {
    const qs = productFiltersToUrl(next);
    if (qs === urlKey) return;
    router[mode](qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  const update = (patch: Partial<ProductFilters>) => navigate({ ...filters, ...patch });
  const search = useUrlSearch(filters.q, (q, mode) => navigate({ ...filters, q }, mode), LIST_SEARCH_DEBOUNCE_MS);
  const clear = () => {
    search.reset('');
    navigate({ ...filters, q: '', stock: null, categoryId: null, kind: null, supplierId: null, archived: false });
  };

  // The digest link is one-shot: drop `createPos` once read so a reload or Back doesn't reopen the dialog.
  const hasCreatePos = sp.has('createPos');
  useEffect(() => {
    if (!hasCreatePos) return;
    const next = new URLSearchParams(sp.toString());
    next.delete('createPos');
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [hasCreatePos, sp, pathname, router]);

  useEffect(() => {
    try {
      // sessionStorage is read after hydration so the server and first client render match.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setUntrackedDismissed(sessionStorage.getItem('repairos.untrackedNotice') === '1');
    } catch {
      /* ignore */
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || isTypingTarget(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      searchRef.current?.querySelector<HTMLInputElement>('input')?.focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const rows = useMemo(() => list.data?.items ?? [], [list.data]);
  const { selectionConfig, selectionState } = useTableSelectionState({ data: rows, idKey: 'id', selectedKeys, setSelectedKeys });
  const selectionPlugin = useTableSelection({ ...selectionConfig, getRowLabel: (p: InventoryProductRow) => p.name } as typeof selectionConfig);
  const selected = rows.filter((r) => selectedKeys.has(r.id));
  const filtered = hasFilters(filters);
  const s = summary.data;
  const isLow = filters.stock === 'low';

  const rowMenu = (p: InventoryProductRow): DropdownMenuOption[] => {
    const items: DropdownMenuOption[] = [];
    if (can('inventory.adjust')) {
      items.push(gateWriteItem(w, { label: 'Adjust stock…', onClick: () => setDialog({ kind: 'adjust', product: p }) }));
      items.push(gateWriteItem(w, { label: 'Receive stock…', onClick: () => setDialog({ kind: 'receive', product: p }) }));
    }
    items.push({ label: 'Print labels…', onClick: () => setDialog({ kind: 'labels', items: [{ product: p, quantity: Math.max(1, p.stock.onHand ?? 1) }] }) });
    if (can('inventory.manage')) {
      items.push(gateWriteItem(w, { label: 'Edit…', onClick: () => setDialog({ kind: 'edit', productId: p.id }) }));
      items.push(gateWriteItem(w, p.archivedAt ? { label: 'Restore', onClick: () => setDialog({ kind: 'restore', product: p }) } : { label: 'Archive', onClick: () => setDialog({ kind: 'archive', products: [p] }) }));
    }
    if (can('purchasing.manage') && !p.archivedAt) items.push({ label: 'Create purchase order', onClick: () => router.push(`/inventory/purchase-orders/new?product=${p.id}${p.preferredSupplier ? `&supplier=${p.preferredSupplier.id}` : ''}`) });
    return items;
  };

  const columns: TableColumn<InventoryProductRow>[] = [
    {
      key: 'name',
      header: 'Name',
      width: proportional(2, { minWidth: 200 }),
      renderCell: (p) => (
        <VStack gap={0.5}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Link href={`/inventory/products/${p.id}`} weight="medium">
              {p.name}
            </Link>
            {p.archivedAt ? <Text type="supporting" color="secondary">Archived</Text> : null}
          </HStack>
          <Text type="supporting" color="secondary">
            {[isNarrow ? p.sku : null, p.category?.name, PRODUCT_KIND_LABELS[p.kind]].filter(Boolean).join(' · ')}
          </Text>
        </VStack>
      ),
    },
    ...(!isNarrow
      ? [
          { key: 'sku', header: 'SKU', width: pixel(112), renderCell: (p: InventoryProductRow) => <Text hasTabularNumbers>{p.sku}</Text> },
          ...(!isLow && isExtraWide
            ? [{ key: 'barcode', header: 'Barcode', width: pixel(140), renderCell: (p: InventoryProductRow) => <Text color="secondary">{p.barcode ?? '—'}</Text> }]
            : []),
        ]
      : []),
    {
      key: 'onHand',
      header: 'On hand',
      width: pixel(isNarrow ? 132 : 180),
      align: 'end',
      renderCell: (p) => <StockCell onHand={p.stock.onHand} status={p.stock.status} coveredByPoNumber={p.stock.coveredByPoNumber} />,
    },
    {
      key: 'onOrder',
      header: 'On order',
      width: pixel(88),
      align: 'end',
      renderCell: (p) =>
        p.stock.onOrder > 0 ? (
          p.stock.coveredByPoId ? (
            <Link href={`/inventory/purchase-orders/${p.stock.coveredByPoId}`}>{String(p.stock.onOrder)}</Link>
          ) : (
            <Text hasTabularNumbers>{p.stock.onOrder}</Text>
          )
        ) : (
          <Text color="secondary">—</Text>
        ),
    },
    ...(isLow
      ? [
          { key: 'reorder', header: 'Reorder at', width: pixel(88), align: 'end' as const, renderCell: (p: InventoryProductRow) => <Text hasTabularNumbers>{p.stock.reorderPoint ?? '—'}</Text> },
          { key: 'suggested', header: 'Suggested', width: pixel(96), align: 'end' as const, renderCell: (p: InventoryProductRow) => <Text hasTabularNumbers>{p.stock.suggestedReorderQty ?? '—'}</Text> },
        ]
      : []),
    {
      key: 'price',
      header: 'Price',
      width: pixel(104),
      align: 'end',
      renderCell: (p) =>
        p.priceMinor === 0 ? <Text>Free</Text> : <MoneyText amountMinor={p.priceMinor} currency={p.currency} locale={shop.locale} />,
    },
    ...(canCost
      ? [
          { key: 'cost', header: 'Avg cost', width: pixel(104), align: 'end' as const, renderCell: (p: InventoryProductRow) => <CostText amountMinor={p.costMinor} currency={p.currency} locale={shop.locale} /> },
          ...(!isNarrow && !isLow
            ? [{ key: 'value', header: 'Value', width: pixel(112), align: 'end' as const, renderCell: (p: InventoryProductRow) => <CostText amountMinor={p.stockValueMinor} currency={p.currency} locale={shop.locale} unknownText="—" /> }]
            : []),
        ]
      : []),
    ...(!isNarrow
      ? [
          {
            key: 'supplier',
            header: 'Supplier',
            width: proportional(1, { minWidth: 120 }),
            renderCell: (p: InventoryProductRow) =>
              p.preferredSupplier && can('purchasing.manage') ? (
                <Link href={`/inventory/suppliers/${p.preferredSupplier.id}`}>{p.preferredSupplier.name}</Link>
              ) : (
                <Text color="secondary">{p.preferredSupplierName ?? '—'}</Text>
              ),
          },
        ]
      : []),
    {
      key: 'actions',
      header: '',
      width: pixel(48),
      renderCell: (p) => <MoreMenu label={`Actions for ${p.name}`} alignment="end" items={rowMenu(p)} />,
    },
  ];

  const chipCount = (n: number | undefined) => (n === undefined ? '' : ` ${n.toLocaleString(shop.locale)}`);
  const total = s ? s.trackedCount + s.untrackedCount : undefined;
  const more: DropdownMenuOption[] = [];
  if (can('inventory.manage')) more.push({ label: 'Categories…', onClick: () => setDialog({ kind: 'categories' }) });
  more.push({ label: 'Print labels for all low stock', onClick: () => setDialog({ kind: 'labels-low' }) });

  const actions = (
    <HStack gap={2} wrap="wrap">
      {can('inventory.manage') ? (
        <>
          <WriteButton label="Import" icon={<Icon icon={DocumentArrowUpIcon} />} onClick={() => setDialog({ kind: 'import' })} />
          <Button
            label="Export"
            icon={<Icon icon={ArrowDownTrayIcon} />}
            onClick={() => void downloadFile(INVENTORY_PATHS.export, productsCsvFilename(todayInZone(shop.timezone)))}
          />
        </>
      ) : null}
      <MoreMenu label="More inventory actions" alignment="end" variant="secondary" items={more} />
      {can('inventory.manage') ? (
        <WriteButton label="New product" variant="primary" icon={<Icon icon={PlusIcon} />} onClick={() => setDialog({ kind: 'new' })} />
      ) : null}
    </HStack>
  );

  return (
    <InventoryFrame tab="products" actions={actions}>
      <title>Products · Inventory · RepairOS</title>
      {can('inventory.manage') ? <TaxModeNoticeBanner /> : null}
      {s && s.untrackedCount > 0 && !untrackedDismissed && filters.stock !== 'untracked' ? (
        <Banner
          status="info"
          title={`${plural(s.untrackedCount, 'part')} ${s.untrackedCount === 1 ? "doesn't" : "don't"} track stock yet`}
          description="Do a stock take or receive stock to start."
          isDismissable
          onDismiss={() => {
            setUntrackedDismissed(true);
            try {
              sessionStorage.setItem('repairos.untrackedNotice', '1');
            } catch {
              /* ignore */
            }
          }}
          endContent={
            <HStack gap={3} vAlign="center">
              {can('inventory.adjust') ? <WriteButton label="Start a stock take" size="sm" href="/inventory/stock-take?new=1" /> : null}
              <Link href="/inventory/products?stock=untracked">Show them</Link>
            </HStack>
          }
        />
      ) : null}
      <SegmentedControl
        label="Stock status"
        size="sm"
        value={filters.stock ?? 'all'}
        onChange={(v) => update({ stock: v === 'all' ? null : (v as StockFilter) })}
      >
        <SegmentedControlItem value="all" label={`All${chipCount(total)}`} />
        <SegmentedControlItem value="in" label={`In stock${chipCount(s?.byStatus.in)}`} />
        <SegmentedControlItem value="low" label={`Low${chipCount(s ? s.byStatus.low + s.byStatus.negative : undefined)}`} />
        <SegmentedControlItem value="out" label={`Out${chipCount(s?.byStatus.out)}`} />
        <SegmentedControlItem value="negative" label={`Owed to tickets${chipCount(s?.byStatus.negative)}`} />
        <SegmentedControlItem value="untracked" label={`Not tracked${chipCount(s?.byStatus.untracked)}`} />
      </SegmentedControl>
      {selectionState.hasSelection ? (
        <TableSelectionToolbar
          selection={selectionState}
          label="Bulk actions for selected products"
          startContent={
            <HStack gap={2} wrap="wrap">
              <Button label="Print labels" size="sm" onClick={() => setDialog({ kind: 'labels', items: selected.map((p) => ({ product: p, quantity: Math.max(1, p.stock.onHand ?? 1) })) })} />
              {can('inventory.adjust') ? <WriteButton label="Count selected" size="sm" href={`/inventory/stock-take?new=1&products=${selected.map((p) => p.id).join(',')}`} /> : null}
              {can('purchasing.manage') ? <WriteButton label="Create purchase orders" size="sm" onClick={() => setDialog({ kind: 'from-low-stock', productIds: selected.map((p) => p.id) })} /> : null}
              {can('inventory.manage') ? <WriteButton label="Archive" size="sm" onClick={() => setDialog({ kind: 'archive', products: selected })} /> : null}
            </HStack>
          }
        />
      ) : (
        <HStack gap={3} wrap="wrap" vAlign="end" role="search" aria-label="Filter products">
          <VStack ref={searchRef}>
            <TextInput
              type="search"
              label="Search products"
              isLabelHidden
              placeholder="Search name, SKU, barcode or supplier code"
              startIcon="search"
              value={search.value}
              onChange={search.onChange}
              onBlur={search.onBlur}
              hasAutoFocus
              width={320}
            />
          </VStack>
          <Selector
            label="Category"
            isLabelHidden
            size="sm"
            placeholder="Category"
            value={filters.categoryId ?? ''}
            onChange={(v) => update({ categoryId: v || null })}
            options={[{ value: '', label: 'Any category' }, { value: 'none', label: 'No category' }, ...(categories.data?.items ?? []).map((c) => ({ value: c.id, label: c.name }))]}
            width={160}
          />
          <Selector
            label="Kind"
            isLabelHidden
            size="sm"
            value={filters.kind ?? ''}
            onChange={(v) => update({ kind: (v || null) as ProductKind | null })}
            options={[{ value: '', label: 'Any kind' }, { value: 'PART', label: 'Parts' }, { value: 'ACCESSORY', label: 'Accessories' }]}
            width={140}
          />
          <Selector
            label="Supplier"
            isLabelHidden
            size="sm"
            hasSearch
            value={filters.supplierId ?? ''}
            onChange={(v) => update({ supplierId: v || null })}
            options={[{ value: '', label: 'Any supplier' }, ...(suppliers.data?.items ?? []).map((x) => ({ value: x.id, label: x.name }))]}
            width={160}
          />
          <Selector
            label="Sort"
            isLabelHidden
            size="sm"
            value={filters.sort}
            onChange={(v) => v && update({ sort: v as ProductFilters['sort'] })}
            options={[
              { value: 'name', label: 'Name A–Z' },
              { value: 'on_hand', label: 'On hand, lowest first' },
              { value: 'last_movement', label: 'Last movement' },
            ]}
            width={190}
          />
          <Switch label="Show archived" value={filters.archived} onChange={(archived) => update({ archived })} />
          {isLow && can('purchasing.manage') ? (
            <WriteButton label="Create purchase orders" variant="primary" size="sm" onClick={() => setDialog({ kind: 'from-low-stock' })} />
          ) : null}
          {filtered ? <Button label="Clear filters" variant="ghost" size="sm" onClick={clear} /> : null}
        </HStack>
      )}

      {list.isPending ? (
        <RowsSkeleton rows={8} label="Loading products" />
      ) : list.isError ? (
        <LoadError error={list.error} onRetry={() => void list.refetch()} />
      ) : rows.length === 0 && (!filtered || list.data?.hasAny === false) ? (
        // ES1.2 / G17: first use when nothing exists (hasAny from the API), never because of a filter.
        <EmptyState
          headingLevel={2}
          icon={<Icon icon={CubeIcon} size="lg" color="secondary" />}
          title={can('inventory.manage') ? 'Add your first part or import a spreadsheet' : 'No products yet'}
          description={
            can('inventory.manage')
              ? 'Track parts and accessories you keep on the shelf. The import template has examples and takes stock and cost.'
              : 'Ask an owner or manager to add the parts you stock.'
          }
          actions={
            can('inventory.manage') ? (
              <HStack gap={2}>
                <WriteButton label="New product" variant="primary" onClick={() => setDialog({ kind: 'new' })} />
                <WriteButton label="Import from CSV" onClick={() => setDialog({ kind: 'import' })} />
              </HStack>
            ) : undefined
          }
        />
      ) : (
        <VStack gap={3}>
          <VStack onKeyDown={onRowLinkKeyDown}>
            <Table
              aria-label="Products"
              data={rows}
              idKey="id"
              columns={columns}
              hasHover
              textOverflow="wrap"
              plugins={{ selection: selectionPlugin }}
              emptyState={
                isLow && !filters.q ? (
                  <EmptyState
                    isCompact
                    icon={<Icon icon={CheckCircleIcon} color="success" />}
                    title="Nothing is low"
                    description="Products show here when stock reaches their reorder point. Set reorder points on each product."
                  />
                ) : filters.q && isScanShaped(filters.q) ? (
                  <EmptyState
                    isCompact
                    title={`No product with barcode or SKU ${filters.q}`}
                    actions={
                      can('inventory.manage') ? <WriteButton label="Create product" onClick={() => setDialog({ kind: 'new', barcode: filters.q })} /> : undefined
                    }
                  />
                ) : (
                  <EmptyState
                    isCompact
                    title={filters.q ? `No products match “${filters.q}”` : 'No products match these filters'}
                    actions={<Button label="Clear filters" variant="ghost" onClick={clear} />}
                  />
                )
              }
            />
          </VStack>
          <HStack gap={4} hAlign="between" vAlign="center" wrap="wrap">
            <Text color="secondary" hasTabularNumbers aria-live="polite">
              {canCost && s && s.valueMinor !== undefined
                ? `Stock value ${formatMoney(s.valueMinor, { currency: shop.currency, locale: shop.locale })}${s.unknownCostCount ? ` · ${plural(s.unknownCostCount, 'product')} ${s.unknownCostCount === 1 ? 'has' : 'have'} no cost` : ''}`
                : `${plural(rows.length, 'product')} on this page`}
            </Text>
            <Pagination
              label="Product pages"
              variant="compact"
              page={page}
              hasMore={!!list.data?.nextCursor}
              pageSize={filters.limit}
              pageSizeOptions={[...PAGE_SIZES]}
              onPageSizeChange={(limit) => update({ limit })}
              onChange={(p) => {
                const next = [...cursors];
                if (p > page && list.data?.nextCursor) next[page] = list.data.nextCursor;
                setPaging({ key: urlKey, cursors: next, page: p });
              }}
            />
          </HStack>
        </VStack>
      )}
      <ProductDialogs
        dialog={dialog}
        onClose={() => setDialog(null)}
        onOpen={setDialog}
        onDone={() => setSelectedKeys(new Set())}
      />
    </InventoryFrame>
  );
}

