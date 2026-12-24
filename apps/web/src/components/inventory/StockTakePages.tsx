'use client';

/* Stock take (spec sprint4 §8, AD3): list + new count dialog, count sheet, review and post. */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Switch } from '@astryxdesign/core/Switch';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckIcon, ClipboardDocumentCheckIcon, ExclamationCircleIcon } from '@heroicons/react/24/outline';
import {
  INVENTORY_PATHS,
  StockCountDetail,
  StockCountLine,
  type CreateStockCountInput,
  type StockCountScope,
  type StockCountSummary,
  StockCountConflictDetail,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { CostText } from '@/components/ui/StockBadge';
import { apiFetch } from '@/lib/api';
import { errorDetails, errorMessage, hasErrorCode } from '@/lib/errors';
import { qk4, useCategories, useInventorySummary, useInvalidateInventory, useStockCount, useStockCounts } from '@/lib/inventory-queries';
import { useSession } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { onHandText, plural, signedQty } from '@/lib/stock-display';
import { formatShortDate, formatTime } from '@/lib/timezone';
import { useScanCapture } from '@/lib/use-scan-capture';
import { DialogFooter } from './fields';
import { InventoryFrame } from './InventoryFrame';
import { lookupProduct } from './scan-lookup';
import { WriteButton } from '@/components/billing/BillingBanner';

const SCOPE_TEXT: Record<StockCountScope, string> = { ALL: 'All tracked', CATEGORY: 'One category', LOW: 'Low and negative', SELECTED: 'Selected' };

export function StockTakeListPage() {
  const { shop } = useSession();
  const sp = useSearchParams();
  const counts = useStockCounts();
  const selected = useMemo(() => (sp.get('products') ?? '').split(',').filter(Boolean), [sp]);
  const [isNew, setIsNew] = useState(sp.get('new') === '1');
  const items = counts.data?.items ?? [];
  const open = items.find((c) => c.status === 'OPEN');
  const past = items.filter((c) => c.status !== 'OPEN');
  const columns: TableColumn<StockCountSummary>[] = [
    { key: 'name', header: 'Name', width: proportional(1, { minWidth: 160 }), renderCell: (c) => <Link href={`/inventory/stock-take/${c.id}?step=review`}>{c.label}</Link> },
    { key: 'scope', header: 'Scope', width: pixel(140), renderCell: (c) => <Text color="secondary">{SCOPE_TEXT[c.scope]}</Text> },
    { key: 'status', header: 'Status', width: pixel(112), renderCell: (c) => <Badge variant={c.status === 'POSTED' ? 'success' : 'neutral'} label={c.status === 'POSTED' ? 'Posted' : 'Cancelled'} /> },
    { key: 'lines', header: 'Lines', width: pixel(80), align: 'end', renderCell: (c) => <Text hasTabularNumbers>{c.lineCount}</Text> },
    { key: 'posted', header: 'Posted', width: pixel(160), renderCell: (c) => <Text color="secondary">{c.postedAt ? `${c.postedBy?.name.split(' ')[0] ?? ''}, ${formatShortDate(c.postedAt, shop)}` : '—'}</Text> },
  ];
  return (
    <InventoryFrame
      tab="stock-take"
      actions={<WriteButton label="New count" variant="primary" isDisabled={!!open} tooltip={open ? 'Finish or cancel the open count first' : undefined} onClick={() => setIsNew(true)} />}
    >
      <title>Stock take · Inventory · RepairOS</title>
      {counts.isPending ? (
        <RowsSkeleton rows={4} label="Loading stock takes" />
      ) : counts.isError ? (
        <LoadError error={counts.error} onRetry={() => void counts.refetch()} />
      ) : (
        <>
          {open ? (
            <Card padding={5}>
              <VStack gap={3}>
                <HStack gap={2} vAlign="center">
                  <Heading level={2}>{open.label}</Heading>
                  <Badge variant="info" label="In progress" />
                </HStack>
                <Text color="secondary">{`Started by ${open.createdBy?.name.split(' ')[0] ?? 'someone'} on ${formatShortDate(open.createdAt, shop)} · ${open.countedCount} of ${open.lineCount} counted`}</Text>
                <ProgressBar label="Counted" isLabelHidden value={open.countedCount} max={Math.max(1, open.lineCount)} />
                <HStack>
                  <Button label="Continue counting" variant="primary" href={`/inventory/stock-take/${open.id}?step=count`} />
                </HStack>
              </VStack>
            </Card>
          ) : null}
          {past.length === 0 && !open ? (
            <EmptyState
              headingLevel={2}
              icon={<Icon icon={ClipboardDocumentCheckIcon} size="lg" color="secondary" />}
              title="No stock takes yet"
              description="Count your shelves to make RepairOS match them. Uncounted products are left as they are."
              actions={<WriteButton label="New count" variant="primary" onClick={() => setIsNew(true)} />}
            />
          ) : past.length ? (
            <Table aria-label="Past stock takes" data={past} idKey="id" columns={columns} density="compact" />
          ) : null}
        </>
      )}
      {isNew ? <NewCountDialog selected={selected} onClose={() => setIsNew(false)} /> : null}
    </InventoryFrame>
  );
}

function NewCountDialog({ selected, onClose }: { selected: string[]; onClose: () => void }) {
  const router = useRouter();
  const summary = useInventorySummary();
  const categories = useCategories();
  const invalidate = useInvalidateInventory();
  const [name, setName] = useState('');
  const [scope, setScope] = useState<StockCountScope>(selected.length ? 'SELECTED' : 'ALL');
  const [categoryId, setCategoryId] = useState('');
  const create = useMutation({
    mutationFn: () => {
      const body: CreateStockCountInput = {
        name: name.trim() || null,
        scope,
        ...(scope === 'CATEGORY' ? { categoryId } : {}),
        ...(scope === 'SELECTED' ? { productIds: selected } : {}),
      };
      return apiFetch(INVENTORY_PATHS.stockCounts, StockCountDetail, { method: 'POST', json: body });
    },
    onSuccess: (c) => {
      void invalidate();
      router.push(`/inventory/stock-take/${c.id}?step=count`);
    },
  });
  const s = summary.data;
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={520}>
      <DialogHeader title="New stock take" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <TextInput label="Name" isOptional placeholder="e.g. December shelf count" value={name} onChange={setName} />
        <RadioList label="What to count" value={scope} onChange={(v) => setScope(v as StockCountScope)}>
          <RadioListItem value="ALL" label={`All tracked products${s ? ` (${s.trackedCount})` : ''}`} />
          <RadioListItem value="CATEGORY" label="One category" />
          <RadioListItem value="LOW" label={`Low and negative only${s ? ` (${s.byStatus.low + s.byStatus.negative})` : ''}`} />
          <RadioListItem
            value="SELECTED"
            label={`Selected products (${selected.length})`}
            isDisabled={selected.length === 0}
            description={selected.length === 0 ? 'Select products in the product list, then choose Count selected.' : undefined}
          />
        </RadioList>
        {scope === 'CATEGORY' ? (
          <Selector
            label="Category"
            value={categoryId}
            onChange={(v) => setCategoryId(v ?? '')}
            options={(categories.data?.items ?? []).map((c) => ({ value: c.id, label: `${c.name} (${c.productCount})` }))}
          />
        ) : null}
        {create.isError ? (
          <Banner
            status="error"
            title={hasErrorCode(create.error, 'STOCK_COUNT_OPEN') ? 'A count is already open' : errorMessage(create.error)}
            endContent={hasErrorCode(create.error, 'STOCK_COUNT_OPEN') ? <Link href="/inventory/stock-take">Continue it</Link> : undefined}
          />
        ) : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton label="Start counting" variant="primary" isDisabled={scope === 'CATEGORY' && !categoryId} isLoading={create.isPending} onClick={() => create.mutate()} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

// ---------- Count sheet + review ----------

type SaveState = { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; retry: () => void };

export function StockCountPage({ id }: { id: string }) {
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const q = useStockCount(id);
  const step = sp.get('step') === 'review' ? 'review' : 'count';
  // Review must show what changed since each line was counted (AD3.4, C24): the count step only patches
  // its own lines from the PUT responses, so fetch the count again whenever the user moves to Review.
  const { refetch } = q;
  const prevStep = useRef(step);
  useEffect(() => {
    if (step === 'review' && prevStep.current !== 'review') void refetch();
    prevStep.current = step;
  }, [step, refetch]);
  if (q.isPending) return <RowsSkeleton rows={8} label="Loading count" />;
  if (q.isError || !q.data) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  const c = q.data;
  const isOpen = c.status === 'OPEN';
  const effectiveStep = isOpen ? step : 'review';
  return (
    <VStack gap={5}>
      <title>{`${c.label} · Stock take · RepairOS`}</title>
      <HStack gap={4} hAlign="between" vAlign="center" wrap="wrap">
        <VStack gap={1}>
          <HStack gap={2} vAlign="center">
            <Heading level={1}>{c.label}</Heading>
            <Badge variant={isOpen ? 'info' : c.status === 'POSTED' ? 'success' : 'neutral'} label={isOpen ? 'In progress' : c.status === 'POSTED' ? 'Posted' : 'Cancelled'} />
          </HStack>
          <Text color="secondary">{`${c.totals.counted} of ${c.lines.length} counted${isOpen ? ' · saved as you go' : ''}`}</Text>
        </VStack>
        {isOpen && effectiveStep === 'count' ? (
          <HStack gap={2}>
            <Button label="Review and post" variant="primary" onClick={() => router.push(`${pathname}?step=review`)} />
            <CancelCountMenu count={c} />
          </HStack>
        ) : null}
      </HStack>
      {isOpen ? <ProgressBar label="Counted" isLabelHidden value={c.totals.counted} max={Math.max(1, c.lines.length)} /> : null}
      {isOpen ? (
        <TabList value={effectiveStep} onChange={(v) => router.push(`${pathname}?step=${v}`)} hasDivider aria-label="Stock take steps">
          <Tab value="count" label="Count" />
          <Tab value="review" label="Review" />
        </TabList>
      ) : null}
      {effectiveStep === 'count' ? <CountSheet count={c} /> : <Review count={c} />}
    </VStack>
  );
}

function CancelCountMenu({ count }: { count: StockCountDetail }) {
  const router = useRouter();
  const invalidate = useInvalidateInventory();
  const [isOpen, setIsOpen] = useState(false);
  const cancel = useMutation({
    mutationFn: () => apiFetch(apiPath(INVENTORY_PATHS.stockCountCancel, { id: count.id }), StockCountDetail, { method: 'POST', json: { version: count.version } }),
    onSuccess: () => {
      void invalidate();
      router.push('/inventory/stock-take');
    },
  });
  return (
    <>
      <MoreMenu label="More count actions" alignment="end" items={[{ label: 'Cancel count…', onClick: () => setIsOpen(true) }]} />
      <AlertDialog
        isOpen={isOpen}
        onOpenChange={(o) => !o && setIsOpen(false)}
        title="Cancel this count?"
        description={cancel.isError ? errorMessage(cancel.error) : `Nothing changes in stock. ${plural(count.totals.counted, 'counted line')} ${count.totals.counted === 1 ? 'is' : 'are'} discarded.`}
        actionLabel="Cancel count"
        isActionLoading={cancel.isPending}
        onAction={() => cancel.mutate()}
      />
    </>
  );
}

function CountSheet({ count }: { count: StockCountDetail }) {
  const { shop } = useSession();
  const shopId = shop.id;
  const client = useQueryClient();
  const showToast = useToast();
  const [filter, setFilter] = useState<'all' | 'not' | 'counted'>('all');
  const [showExpected, setShowExpected] = useState(false);
  const [states, setStates] = useState<Record<string, SaveState>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [closedBy, setClosedBy] = useState<string | null>(null);
  const key = qk4.stockCount(shopId, count.id);

  const write = (productId: string, body: { countedQty: number } | { add: number }) => {
    setStates((s) => ({ ...s, [productId]: { kind: 'saving' } }));
    apiFetch(apiPath(INVENTORY_PATHS.stockCountLine, { id: count.id, productId }), StockCountLine, { method: 'PUT', json: body })
      .then((line) => {
        setStates((s) => ({ ...s, [productId]: { kind: 'saved' } }));
        client.setQueryData<StockCountDetail>(key, (old) => {
          if (!old) return old;
          const exists = old.lines.some((l) => l.productId === line.productId);
          const lines = exists ? old.lines.map((l) => (l.productId === line.productId ? line : l)) : [...old.lines, line];
          const counted = lines.filter((l) => l.countedQty !== null).length;
          return { ...old, lines, totals: { ...old.totals, counted, uncounted: lines.length - counted } };
        });
        if ('add' in body) showToast({ body: `${line.name}: ${line.countedQty ?? 0} counted` });
      })
      .catch((e: unknown) => {
        if (hasErrorCode(e, 'STOCK_COUNT_NOT_OPEN')) {
          const d = errorDetails(e, StockCountConflictDetail);
          setClosedBy(d?.postedByName ?? 'someone else');
          void client.invalidateQueries({ queryKey: key });
        }
        setStates((s) => ({ ...s, [productId]: { kind: 'error', retry: () => write(productId, body) } }));
      });
  };

  useScanCapture({
    isEnabled: !closedBy,
    onScan: (code) => {
      const n = code.trim().toLowerCase();
      const line = count.lines.find((l) => l.barcode?.toLowerCase() === n || l.sku.toLowerCase() === n);
      if (line) {
        setSelected(line.productId);
        write(line.productId, { add: 1 });
        return;
      }
      void lookupProduct(code).then((r) => {
        if (r?.product) {
          setSelected(r.product.id);
          write(r.product.id, { add: 1 });
          showToast({ body: `Added ${r.product.name} to this count` });
        } else showToast({ body: `No product with barcode ${code}`, type: 'error' });
      });
    },
  });

  const rows = count.lines.filter((l) => (filter === 'not' ? l.countedQty === null : filter === 'counted' ? l.countedQty !== null : true)) as (StockCountLine & Record<string, unknown>)[];
  const stateCell = (productId: string, line: StockCountLine) => {
    const s = states[productId];
    if (s?.kind === 'saving') return <Spinner size="sm" aria-label="Saving" />;
    if (s?.kind === 'error')
      return (
        <HStack gap={1} vAlign="center">
          <Icon icon={ExclamationCircleIcon} size="sm" color="secondary" />
          <Link onClick={s.retry}>Not saved · Retry</Link>
        </HStack>
      );
    if (line.countedAt)
      return <Icon icon={CheckIcon} size="sm" color="secondary" label={`Saved ${formatTime(line.countedAt, shop)}${line.countedBy ? ` by ${line.countedBy.name.split(' ')[0]}` : ''}`} />;
    return null;
  };
  const columns: TableColumn<StockCountLine & Record<string, unknown>>[] = [
    {
      key: 'product',
      header: 'Product',
      width: proportional(1, { minWidth: 220 }),
      renderCell: (l) => (
        <VStack gap={0.5}>
          <Text weight={selected === l.productId ? 'semibold' : 'medium'}>{l.name}</Text>
          <Text type="supporting" color="secondary">
            {[`SKU ${l.sku}`, l.barcode, l.category].filter(Boolean).join(' · ')}
          </Text>
        </VStack>
      ),
    },
    ...(showExpected ? [{ key: 'expected', header: 'Expected', width: pixel(96), align: 'end' as const, renderCell: (l: StockCountLine) => <Text hasTabularNumbers>{onHandText(l.currentOnHand)}</Text> }] : []),
    {
      key: 'counted',
      header: 'Counted',
      width: pixel(136),
      renderCell: (l) => (
        <NumberInput
          key={`${l.productId}-${l.countedQty ?? 'x'}`}
          label={`Counted for ${l.name}`}
          isLabelHidden
          size="sm"
          isIntegerOnly
          isDisabled={!!closedBy}
          min={0}
          max={99_999}
          value={l.countedQty ?? undefined}
          onChange={(v) => {
            if (v !== null && v !== undefined && v !== l.countedQty) write(l.productId, { countedQty: v });
          }}
        />
      ),
    },
    { key: 'state', header: '', width: pixel(144), renderCell: (l) => stateCell(l.productId, l) },
  ];

  return (
    <VStack gap={4}>
      {closedBy ? <Banner status="warning" title={`This count was closed by ${closedBy}. Your last entry wasn't saved.`} /> : null}
      <HStack gap={3} wrap="wrap" vAlign="center" hAlign="between">
        <Text color="secondary">Scan a barcode to add one to its count, or type the counted quantity.</Text>
        <HStack gap={3} wrap="wrap" vAlign="center">
          <SegmentedControl label="Show" size="sm" value={filter} onChange={(v) => setFilter(v as typeof filter)}>
            <SegmentedControlItem value="all" label="All" />
            <SegmentedControlItem value="not" label="Not counted" />
            <SegmentedControlItem value="counted" label="Counted" />
          </SegmentedControl>
          <Switch label="Show expected" value={showExpected} onChange={setShowExpected} />
        </HStack>
      </HStack>
      <Table aria-label="Count sheet" data={rows} idKey="productId" columns={columns} density="compact" emptyState={<Text color="secondary">Nothing to show.</Text>} />
    </VStack>
  );
}

function Review({ count }: { count: StockCountDetail }) {
  const { shop } = useSession();
  const can = useCan();
  const router = useRouter();
  const invalidate = useInvalidateInventory();
  const [filter, setFilter] = useState<'diff' | 'not' | 'all'>('diff');
  const [toZero, setToZero] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const isOpen = count.status === 'OPEN';
  const changed = count.lines.filter((l) => l.variance !== null && l.variance !== 0);
  const post = useMutation({
    mutationFn: () => apiFetch(apiPath(INVENTORY_PATHS.stockCountPost, { id: count.id }), StockCountDetail, { method: 'POST', json: { version: count.version, setUncountedToZero: toZero } }),
    onSuccess: () => {
      setConfirm(false);
      void invalidate();
      router.refresh();
    },
  });
  const rows = count.lines.filter((l) => (filter === 'diff' ? l.variance !== null && l.variance !== 0 : filter === 'not' ? l.countedQty === null : true)) as (StockCountLine & Record<string, unknown>)[];
  const columns: TableColumn<StockCountLine & Record<string, unknown>>[] = [
    { key: 'product', header: 'Product', width: proportional(1, { minWidth: 200 }), renderCell: (l) => <Link href={`/inventory/products/${l.productId}`}>{l.name}</Link> },
    { key: 'expected', header: 'Expected', width: pixel(96), align: 'end', renderCell: (l) => <Text hasTabularNumbers>{l.expectedAtCount === null ? '—' : onHandText(l.expectedAtCount)}</Text> },
    { key: 'counted', header: 'Counted', width: pixel(96), align: 'end', renderCell: (l) => <Text hasTabularNumbers>{l.countedQty ?? '—'}</Text> },
    {
      key: 'diff',
      header: 'Difference',
      width: pixel(112),
      align: 'end',
      renderCell: (l) => (l.variance === null ? <Text color="secondary">Not counted</Text> : l.variance === 0 ? <Badge label="Matched" /> : <Text hasTabularNumbers weight="semibold">{signedQty(l.variance)}</Text>),
    },
    ...(can('inventory.view_cost')
      ? [{ key: 'value', header: 'Value', width: pixel(104), align: 'end' as const, renderCell: (l: StockCountLine) => <CostText amountMinor={l.varianceValueMinor} currency={shop.currency} locale={shop.locale} unknownText="—" /> }]
      : []),
    {
      key: 'flag',
      header: '',
      width: pixel(220),
      renderCell: (l) =>
        l.changedSinceCount ? <Badge variant="warning" label={`Stock changed by ${signedQty(l.changedSinceCount)} since this was counted`} /> : isOpen ? <Link href={`?step=count`}>Recount</Link> : null,
    },
  ];
  return (
    <VStack gap={4}>
      {count.status === 'POSTED' && count.postedAt ? (
        <Banner status="success" title={`Count posted by ${count.postedBy?.name.split(' ')[0] ?? 'someone'} on ${formatShortDate(count.postedAt, shop)} at ${formatTime(count.postedAt, shop)} · ${plural(changed.length, 'product')} changed`} />
      ) : null}
      <MetadataList orientation="horizontal">
        <MetadataListItem label="Counted">{String(count.totals.counted)}</MetadataListItem>
        <MetadataListItem label="Not counted">{String(count.totals.uncounted)}</MetadataListItem>
        <MetadataListItem label="Variance">{`${signedQty(count.totals.varianceUnits)} units`}</MetadataListItem>
        {count.totals.varianceValueMinor !== undefined ? (
          <MetadataListItem label="Value of variance">
            <CostText amountMinor={count.totals.varianceValueMinor} currency={shop.currency} locale={shop.locale} />
          </MetadataListItem>
        ) : null}
      </MetadataList>
      <SegmentedControl label="Show" size="sm" value={filter} onChange={(v) => setFilter(v as typeof filter)}>
        <SegmentedControlItem value="diff" label="Differences" />
        <SegmentedControlItem value="not" label="Not counted" />
        <SegmentedControlItem value="all" label="All" />
      </SegmentedControl>
      <Table aria-label="Count review" data={rows} idKey="productId" columns={columns} density="compact" emptyState={<Text color="secondary">Nothing to show.</Text>} />
      {isOpen ? (
        <HStack gap={4} hAlign="between" vAlign="center" wrap="wrap">
          <CheckboxInput
            label="Set products that weren't counted to 0"
            description={`${plural(count.totals.uncounted, 'product')} weren't counted. Leave this unticked to keep their stock as it is.`}
            value={toZero}
            onChange={setToZero}
          />
          <WriteButton label="Post count" variant="primary" onClick={() => setConfirm(true)} />
        </HStack>
      ) : null}
      <AlertDialog
        isOpen={confirm}
        onOpenChange={(o) => !o && setConfirm(false)}
        title="Post this count?"
        description={
          post.isError
            ? errorMessage(post.error)
            : `Stock changes for ${plural(changed.length, 'product')} (${signedQty(count.totals.varianceUnits)} units). This can't be undone; fix mistakes later with an adjustment.${toZero ? ` ${plural(count.totals.uncounted, 'uncounted product')} will be set to 0.` : ''}`
        }
        actionLabel="Post count"
        actionVariant="primary"
        isActionLoading={post.isPending}
        onAction={() => post.mutate()}
      />
    </VStack>
  );
}
