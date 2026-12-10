'use client';

/*
 * Settings → Price list (spec sprint3 §2): Services / Parts tabs (each shown to whoever manages it),
 * search, type filter, archived switch, table with per-row actions, editor dialogs, CSV import
 * wizard and export (services).
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { useHotkeys, useMediaQuery } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Pagination } from '@astryxdesign/core/Pagination';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import {
  ArrowDownTrayIcon,
  DocumentArrowUpIcon,
  PlusIcon,
  TagIcon,
} from '@heroicons/react/24/outline';
import {
  DEVICE_TYPES,
  DEVICE_TYPE_LABELS,
  LIST_SEARCH_DEBOUNCE_MS,
  PRICING_PATHS,
  Product,
  Service,
  TAX_CLASS_LABELS,
  appliesToLabel,
  priceListCsvFilename,
  type ProductSearchResult,
  type ServiceSearchResult,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { LoadError, NoAccess } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { apiFetch } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { errorMessage } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import { dismissPriceModeFlip, priceListNotice, priceModeFlipToShow, readPriceModeFlip } from '@/lib/price-mode-flip';
import { durationText, priceModeLabel } from '@/lib/quote';
import { useSession } from '@/lib/shop-context';
import { apiPath, qk3, useProducts, useServices } from '@/lib/sprint3-queries';
import { todayInZone } from '@/lib/timezone';
import { useDebounced } from '@/lib/use-debounced';
import { ImportWizard } from './ImportWizard';
import { PartEditor, ServiceEditor } from './PriceListEditors';

type TabKey = 'services' | 'parts';
const PAGE_SIZES = [25, 50, 100];

export function PriceListPage({ initialTab }: { initialTab: string | null }) {
  const { shop } = useSession();
  const can = useCan();
  const showToast = useToast();
  const canServices = can('pricelist.manage');
  const canParts = can('inventory.manage');
  const [tab, setTab] = useState<TabKey>(initialTab === 'parts' && canParts ? 'parts' : canServices ? 'services' : 'parts');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [archived, setArchived] = useState(false);
  const [pageSize, setPageSize] = useState(25);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [editing, setEditing] = useState<{ kind: TabKey; id: string | null } | null>(null);
  const [importing, setImporting] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [flip, setFlip] = useState(() => priceModeFlipToShow(readPriceModeFlip(shop.id), shop.pricesIncludeTax));
  const isNarrow = useMediaQuery('(max-width: 1180px)');
  const debounced = useDebounced(q.trim(), LIST_SEARCH_DEBOUNCE_MS);
  const page = cursors.length - 1;
  const params = new URLSearchParams();
  if (debounced) params.set('q', debounced);
  if (type) params.set('deviceType', type);
  params.set('limit', String(pageSize));
  if (cursors[page]) params.set('cursor', cursors[page]!);
  const sParams = new URLSearchParams(params);
  sParams.set('archived', archived ? 'all' : 'active');
  const pParams = new URLSearchParams(params);
  pParams.delete('deviceType');
  if (archived) pParams.set('archived', 'true');
  const services = useServices(sParams.toString(), tab === 'services' && canServices);
  const parts = useProducts(pParams.toString(), tab === 'parts' && canParts);
  const query = tab === 'services' ? services : parts;
  useHotkeys([{ keys: '/', onPress: () => searchRef.current?.focus(), isDisabled: editing !== null || importing }]);

  if (!canServices && !canParts) return <NoAccess />;
  const resetPaging = () => setCursors([null]);
  const money = (m: number) => (m === 0 ? 'Free' : formatMoney(m, { currency: shop.currency, locale: shop.locale }));
  const rows = (query.data?.items ?? []) as (ServiceSearchResult | ProductSearchResult)[];
  const filtering = !!debounced || !!type || archived;
  const noun = tab === 'services' ? 'services' : 'parts';

  const exportCsv = async () => {
    try {
      await downloadFile(PRICING_PATHS.export, priceListCsvFilename(todayInZone(shop.timezone)));
    } catch (e) {
      return void showToast({ body: errorMessage(e), type: 'error' });
    }
    showToast({ body: 'Price list exported' });
  };

  return (
    <VStack gap={5}>
      <title>Price list · RepairOS</title>
      <HStack gap={3} hAlign="between" vAlign="start" wrap="wrap">
        <VStack gap={1}>
          <Heading level={1}>Price list</Heading>
          <Text color="secondary">{`Prices are ${priceModeLabel(shop.pricesIncludeTax, shop.country)}. Changing a price never changes quotes already given.`}</Text>
        </VStack>
        <HStack gap={2} wrap="wrap">
          {tab === 'services' ? (
            <>
              <Button label="Import" icon={<Icon icon={DocumentArrowUpIcon} />} onClick={() => setImporting(true)} />
              <Button label="Export" icon={<Icon icon={ArrowDownTrayIcon} />} onClick={() => void exportCsv()} />
            </>
          ) : null}
          <Button
            label={tab === 'services' ? 'New service' : 'New part'}
            variant="primary"
            icon={<Icon icon={PlusIcon} />}
            onClick={() => setEditing({ kind: tab, id: null })}
          />
        </HStack>
      </HStack>

      {flip && tab === 'services' && rows.length > 0 && !filtering ? (
        <Banner
          status="warning"
          title={priceListNotice(`${rows.length}${query.data?.nextCursor ? '+' : ''}`, flip.enteredIncludingTax)}
          description={`Your shop now enters prices ${shop.pricesIncludeTax ? 'including' : 'excluding'} tax. Edit the prices that need it.`}
          endContent={<Link href="/settings/tax">Tax settings</Link>}
          isDismissable
          dismissLabel="Dismiss"
          onDismiss={() => {
            dismissPriceModeFlip(shop.id);
            setFlip(null);
          }}
        />
      ) : null}

      <TabList
        value={tab}
        onChange={(v) => {
          setTab(v as TabKey);
          resetPaging();
          setType('');
        }}
        hasDivider
        aria-label="Price list"
      >
        {canServices ? <Tab value="services" label="Services" /> : null}
        {canParts ? <Tab value="parts" label="Parts" /> : null}
      </TabList>

      <HStack gap={3} wrap="wrap" vAlign="end">
        <TextInput
          ref={searchRef}
          type="search"
          label={`Search ${noun}`}
          isLabelHidden
          startIcon="search"
          placeholder={tab === 'services' ? 'Search name, model or code' : 'Search name, SKU or model'}
          value={q}
          onChange={(v) => {
            setQ(v);
            resetPaging();
          }}
          width={320}
          hasAutoFocus
        />
        {tab === 'services' ? (
          <Selector
            label="Type"
            isLabelHidden
            value={type}
            onChange={(v) => {
              setType(v ?? '');
              resetPaging();
            }}
            options={[{ value: '', label: 'Any type' }, ...DEVICE_TYPES.map((t) => ({ value: t, label: DEVICE_TYPE_LABELS[t] }))]}
            width={180}
          />
        ) : null}
        <Switch
          label="Show archived"
          value={archived}
          onChange={(v) => {
            setArchived(v);
            resetPaging();
          }}
        />
        {query.isSuccess ? (
          <Text color="secondary" aria-live="polite">{`${rows.length}${query.data.nextCursor ? '+' : ''} ${noun}`}</Text>
        ) : null}
      </HStack>

      {query.isPending ? (
        <VStack gap={2} aria-busy="true" aria-label="Loading the price list">
          <Text color="secondary">Loading…</Text>
        </VStack>
      ) : query.isError ? (
        <LoadError error={query.error} onRetry={() => void query.refetch()} title="Couldn't load the price list." />
      ) : rows.length === 0 ? (
        filtering ? (
          <EmptyState
            title={debounced ? `No ${noun} match “${debounced}”` : `No ${noun} match these filters`}
            actions={
              <Button
                label="Clear filters"
                variant="ghost"
                onClick={() => {
                  setQ('');
                  setType('');
                  setArchived(false);
                  resetPaging();
                }}
              />
            }
          />
        ) : tab === 'services' ? (
          <EmptyState
            icon={<Icon icon={TagIcon} size="lg" color="secondary" />}
            title="Add your first service or import a spreadsheet"
            description="Shops usually start with their top 10 repairs. The import template has examples."
            actions={
              <HStack gap={2}>
                <Button label="New service" variant="primary" onClick={() => setEditing({ kind: 'services', id: null })} />
                <Button label="Import from CSV" onClick={() => setImporting(true)} />
              </HStack>
            }
          />
        ) : (
          <EmptyState
            icon={<Icon icon={TagIcon} size="lg" color="secondary" />}
            title="No parts yet"
            description="Parts you add here can be put on quotes. Stock tracking arrives with Inventory."
            actions={<Button label="New part" variant="primary" onClick={() => setEditing({ kind: 'parts', id: null })} />}
          />
        )
      ) : tab === 'services' ? (
        <ServicesTable rows={rows as ServiceSearchResult[]} money={money} isNarrow={isNarrow} onEdit={(id) => setEditing({ kind: 'services', id })} />
      ) : (
        <PartsTable rows={rows as ProductSearchResult[]} money={money} canSeeCost={can('inventory.view_cost')} onEdit={(id) => setEditing({ kind: 'parts', id })} />
      )}

      {query.isSuccess && (page > 0 || query.data.nextCursor) ? (
        <Pagination
          page={page + 1}
          hasMore={!!query.data.nextCursor}
          variant="compact"
          pageSize={pageSize}
          pageSizeOptions={PAGE_SIZES}
          onPageSizeChange={(n) => {
            setPageSize(n);
            resetPaging();
          }}
          onChange={(p) => {
            if (p > page + 1 && query.data.nextCursor) setCursors((c) => [...c, query.data.nextCursor]);
            else if (p < page + 1) setCursors((c) => c.slice(0, p));
          }}
        />
      ) : null}

      {editing?.kind === 'services' ? <ServiceEditor id={editing.id} onClose={() => setEditing(null)} /> : null}
      {editing?.kind === 'parts' ? <PartEditor id={editing.id} onClose={() => setEditing(null)} /> : null}
      {importing ? <ImportWizard onClose={() => setImporting(false)} /> : null}
    </VStack>
  );
}

function useArchiveToggle(kind: TabKey) {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  return useMutation({
    mutationFn: ({ id, archive }: { id: string; archive: boolean }): Promise<unknown> => {
      const path = kind === 'services' ? (archive ? PRICING_PATHS.serviceArchive : PRICING_PATHS.serviceRestore) : archive ? PRICING_PATHS.productArchive : PRICING_PATHS.productRestore;
      return kind === 'services'
        ? apiFetch(apiPath(path, { id }), Service, { method: 'POST' })
        : apiFetch(apiPath(path, { id }), Product, { method: 'POST' });
    },
    onSuccess: (_r, v) => {
      showToast({ body: `${kind === 'services' ? 'Service' : 'Part'} ${v.archive ? 'archived' : 'restored'}` });
      void client.invalidateQueries({ queryKey: qk3.priceList(shop.id) });
    },
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
}

function ServicesTable({
  rows,
  money,
  isNarrow,
  onEdit,
}: {
  rows: ServiceSearchResult[];
  money: (m: number) => string;
  isNarrow: boolean;
  onEdit: (id: string) => void;
}) {
  const toggle = useArchiveToggle('services');
  const cols: TableColumn<ServiceSearchResult>[] = [
    {
      key: 'name',
      header: 'Name',
      width: proportional(240, { minWidth: 200 }),
      renderCell: (s) => (
        <VStack gap={0.5}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Link
              href="#"
              weight="medium"
              onClick={(e) => {
                e.preventDefault();
                onEdit(s.id);
              }}
            >
              {s.name}
            </Link>
            {s.archivedAt ? <Badge label="Archived" /> : null}
          </HStack>
          {s.code ? <Text type="supporting" color="secondary">{s.code}</Text> : null}
        </VStack>
      ),
    },
    {
      key: 'appliesTo',
      header: 'Applies to',
      width: proportional(180, { minWidth: 140 }),
      renderCell: (s) => <Text maxLines={2}>{s.appliesToLabel || appliesToLabel(s, (t) => DEVICE_TYPE_LABELS[t as keyof typeof DEVICE_TYPE_LABELS])}</Text>,
    },
    { key: 'price', header: 'Price', width: pixel(110), align: 'end', renderCell: (s) => <Text hasTabularNumbers>{money(s.priceMinor)}</Text> },
    { key: 'tax', header: 'Tax', width: pixel(110), renderCell: (s) => <Text color="secondary">{TAX_CLASS_LABELS[s.taxClass]}</Text> },
  ];
  if (!isNarrow)
    cols.push(
      { key: 'time', header: 'Time', width: pixel(100), renderCell: (s) => <Text color="secondary">{durationText(s.durationMinutes) ?? '—'}</Text> },
      { key: 'warranty', header: 'Warranty', width: pixel(100), renderCell: (s) => <Text color="secondary">{s.warrantyDays ? `${s.warrantyDays} days` : 'None'}</Text> },
    );
  cols.push(
    { key: 'parts', header: 'Parts', width: pixel(64), align: 'end', renderCell: (s) => <Text hasTabularNumbers>{s.partCount}</Text> },
    {
      key: 'actions',
      header: '',
      width: pixel(48),
      renderCell: (s) => (
        <MoreMenu
          label={`Actions for ${s.name}`}
          size="sm"
          alignment="end"
          items={
            [
              { label: 'Edit', onClick: () => onEdit(s.id) },
              s.archivedAt
                ? { label: 'Restore', onClick: () => toggle.mutate({ id: s.id, archive: false }) }
                : { label: 'Archive', variant: 'destructive', onClick: () => toggle.mutate({ id: s.id, archive: true }) },
            ] as DropdownMenuOption[]
          }
        />
      ),
    },
  );
  return <Table data={rows} columns={cols} idKey="id" density="balanced" aria-label="Services" />;
}

function PartsTable({
  rows,
  money,
  canSeeCost,
  onEdit,
}: {
  rows: ProductSearchResult[];
  money: (m: number) => string;
  canSeeCost: boolean;
  onEdit: (id: string) => void;
}) {
  const toggle = useArchiveToggle('parts');
  const cols: TableColumn<ProductSearchResult>[] = [
    {
      key: 'name',
      header: 'Name',
      width: proportional(240, { minWidth: 200 }),
      renderCell: (p) => (
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Link
              href="#"
              weight="medium"
              onClick={(e) => {
                e.preventDefault();
                onEdit(p.id);
              }}
            >
              {p.name}
            </Link>
          {p.archivedAt ? <Badge label="Archived" /> : null}
        </HStack>
      ),
    },
    { key: 'sku', header: 'SKU', width: pixel(140), renderCell: (p) => <Text>{p.sku}</Text> },
    { key: 'price', header: 'Price', width: pixel(110), align: 'end', renderCell: (p) => <Text hasTabularNumbers>{money(p.priceMinor)}</Text> },
  ];
  if (canSeeCost)
    cols.push({
      key: 'cost',
      header: 'Cost',
      width: pixel(110),
      align: 'end',
      renderCell: (p) => <Text hasTabularNumbers color="secondary">{p.costMinor == null ? '—' : money(p.costMinor)}</Text>,
    });
  cols.push(
    { key: 'tax', header: 'Tax', width: pixel(100), renderCell: (p) => <Text color="secondary">{TAX_CLASS_LABELS[p.taxClass]}</Text> },
    {
      key: 'fits',
      header: 'Fits',
      width: proportional(160, { minWidth: 120 }),
      renderCell: (p) => <Text maxLines={2}>{appliesToLabel(p, (t) => DEVICE_TYPE_LABELS[t as keyof typeof DEVICE_TYPE_LABELS])}</Text>,
    },
    {
      key: 'actions',
      header: '',
      width: pixel(48),
      renderCell: (p) => (
        <MoreMenu
          label={`Actions for ${p.name}`}
          size="sm"
          alignment="end"
          items={
            [
              { label: 'Edit', onClick: () => onEdit(p.id) },
              p.archivedAt
                ? { label: 'Restore', onClick: () => toggle.mutate({ id: p.id, archive: false }) }
                : { label: 'Archive', variant: 'destructive', onClick: () => toggle.mutate({ id: p.id, archive: true }) },
            ] as DropdownMenuOption[]
          }
        />
      ),
    },
  );
  return <Table data={rows} columns={cols} idKey="id" density="balanced" aria-label="Parts" />;
}
