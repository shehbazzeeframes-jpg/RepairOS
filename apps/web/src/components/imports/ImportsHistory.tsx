'use client';

/* Settings → Imports history and import detail (spec sprint7 §8.9, §8.10). */

import { Banner } from '@astryxdesign/core/Banner';
import { BreadcrumbItem, Breadcrumbs } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Pagination } from '@astryxdesign/core/Pagination';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Timestamp } from '@astryxdesign/core/Timestamp';
import { useToast } from '@/lib/toast';
import { VStack } from '@astryxdesign/core/VStack';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { ArrowUpTrayIcon } from '@heroicons/react/24/outline';
import { importErrorsFilename, type ImportBatchSummary } from '@repairos/contracts';
import { useState } from 'react';
import { WriteButton } from '@/components/billing/BillingBanner';
import { NoAccess, PageEmpty, PageIntro, PageLoadError, RowsSkeleton } from '@/components/PageStates';
import { isApiRequestError } from '@/lib/api';
import { useCanWrite } from '@/lib/billing';
import { downloadFile } from '@/lib/download';
import { errorMessage } from '@/lib/errors';
import { useFlag } from '@/lib/flags';
import { errorsCsvPath, isActiveStatus, n, useImportBatch, useImportBatches } from '@/lib/imports-api';
import { countLabel } from '@/lib/plural';
import { can } from '@/lib/permissions';
import { useSession } from '@/lib/shop-context';
import {
  BatchCounts,
  DownloadErrorsButton,
  ImportBatchStatusBadge,
  ImportProgressCard,
  ResumeButton,
  StuckImportBanner,
  UndoImportDialog,
  shopDate,
  useUndoneToast,
} from './ImportParts';

/** The history row's result (exported for the copy tests). */
export function resultText(b: ImportBatchSummary, loc: string): string {
  if (b.kind === 'tickets') {
    const range = b.ticketNumbers ? ` · ${b.ticketNumbers.fromLabel}–${b.ticketNumbers.toLabel}` : '';
    return `${countLabel(b.createdCount, 'ticket', loc)}${range}`;
  }
  return `${n(b.createdCount + b.updatedCount, loc)} imported${b.errorCount ? ` · ${countLabel(b.errorCount, 'error', loc)}` : ''}`;
}

/** The list has `undoUntil` only; the detail's `undo` block says whether undo is allowed right now. */
function undoExpired(b: ImportBatchSummary, now: number): boolean {
  return !!b.undoUntil && Date.parse(b.undoUntil) <= now;
}

function undoText(b: ImportBatchSummary, loc: string, tz: string, now: number): string {
  if (b.undoneAt) return `Undone ${shopDate(b.undoneAt, loc, tz, false)}`;
  if (b.undoUntil && !undoExpired(b, now)) return `Until ${shopDate(b.undoUntil, loc, tz, false)}`;
  return 'Not available';
}

function useBatchDownload() {
  const showToast = useToast();
  return (b: ImportBatchSummary) =>
    void downloadFile(b.errorCsvUrl ?? errorsCsvPath(b.id), importErrorsFilename(b.kind, new Date().toISOString().slice(0, 10)))
      .then((name) => showToast({ body: `Downloaded ${name}` }))
      .catch((e) => showToast({ body: errorMessage(e), type: 'error' }));
}

function ImportActions({ batch, now, onUndo }: { batch: ImportBatchSummary; now: number; onUndo: () => void }) {
  const { shop } = useSession();
  const write = useCanWrite();
  const download = useBatchDownload();
  const day = shopDate(batch.createdAt, shop.locale, shop.timezone, false);
  const expired = !batch.undoneAt && undoExpired(batch, now);
  return (
    <MoreMenu
      label={`Actions for import of ${day}`}
      alignment="end"
      items={[
        { label: 'View', href: `/settings/imports/${encodeURIComponent(batch.id)}` },
        ...(batch.errorCount > 0 && !batch.errorsPurged ? [{ label: 'Download errors', onClick: () => download(batch) }] : []),
        ...(!batch.undoneAt && batch.status !== 'UNDONE' && batch.status !== 'FAILED' && !isActiveStatus(batch.status)
          ? [
              {
                label: 'Undo import…',
                isDisabled: !write.canWrite || expired,
                description: !write.canWrite
                  ? (write.tooltip ?? undefined)
                  : expired && batch.undoUntil
                    ? `Available for 7 days, until ${shopDate(batch.undoUntil, shop.locale, shop.timezone, false)}`
                    : undefined,
                onClick: onUndo,
              },
            ]
          : []),
      ]}
    />
  );
}

export function ImportsHistory() {
  const { me, shop } = useSession();
  const ticketsFlag = useFlag('import.openTickets');
  const write = useCanWrite();
  const isNarrow = useMediaQuery('(max-width: 1180px)');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [undoId, setUndoId] = useState<string | null>(null);
  // "Until 2 Jan" vs "Not available": compared with the time the page opened.
  const [now] = useState(() => Date.now());
  const cursor = cursors[cursors.length - 1] ?? null;
  const list = useImportBatches(shop.id, cursor);
  if (!can(me.permissions, 'data.import')) return <NoAccess />;
  const loc = shop.locale;
  const tz = shop.timezone;

  const columns: TableColumn<ImportBatchSummary>[] = [
    {
      key: 'started',
      header: 'Started',
      width: pixel(176),
      renderCell: (b) => (
        <Link href={`/settings/imports/${encodeURIComponent(b.id)}`}>
          <Timestamp value={b.createdAt} format="date_time" timezoneID={tz} />
        </Link>
      ),
    },
    {
      key: 'what',
      header: 'What',
      width: proportional(2, { minWidth: 160 }),
      renderCell: (b) => (
        <VStack gap={0.5}>
          <Text>{b.kind === 'customers' ? 'Customers' : 'Open repairs'}</Text>
          <Text type="supporting" color="secondary" maxLines={1}>
            {isNarrow ? `${b.fileName} · ${b.createdBy.name || b.createdByName}` : b.fileName}
          </Text>
        </VStack>
      ),
    },
    ...(isNarrow ? [] : [{ key: 'by', header: 'By', width: proportional(1, { minWidth: 100 }), renderCell: (b: ImportBatchSummary) => <Text>{b.createdBy.name || b.createdByName}</Text> }]),
    { key: 'status', header: 'Status', width: pixel(170), renderCell: (b) => <ImportBatchStatusBadge batch={b} /> },
    {
      key: 'result',
      header: 'Result',
      width: proportional(2, { minWidth: 160 }),
      renderCell: (b) => (
        <VStack gap={0.5}>
          <Text>{resultText(b, loc)}</Text>
          {isNarrow ? (
            <Text type="supporting" color="secondary">
              {`Undo: ${undoText(b, loc, tz, now)}`}
            </Text>
          ) : null}
        </VStack>
      ),
    },
    ...(isNarrow
      ? []
      : [
          {
            key: 'undo',
            header: 'Undo',
            width: pixel(120),
            renderCell: (b: ImportBatchSummary) => (
              <Text type="supporting" color="secondary">
                {undoText(b, loc, tz, now)}
              </Text>
            ),
          },
        ]),
    { key: 'actions', header: <VisuallyHidden>Actions</VisuallyHidden>, width: pixel(56), renderCell: (b) => <ImportActions batch={b} now={now} onUndo={() => setUndoId(b.id)} /> },
  ];

  const page = cursors.length;
  return (
    <>
      <title>Imports · RepairOS</title>
      <VStack gap={6}>
        <HStack gap={4} hAlign="between" vAlign="end" wrap="wrap">
          <PageIntro title="Imports" description="Customer and open-repair imports from the last 12 months. Product and price-list imports are in their own pages." />
          <HStack gap={2}>
            <WriteButton label="Import customers" variant="secondary" href="/customers/import" />
            {ticketsFlag ? <WriteButton label="Import open repairs" variant="secondary" href="/tickets/import" /> : null}
          </HStack>
        </HStack>
        {list.isPending ? (
          <RowsSkeleton rows={5} label="Loading imports" />
        ) : list.isError ? (
          <PageLoadError error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data.items.length === 0 && page === 1 ? (
          <PageEmpty
            kind="first-use"
            icon={ArrowUpTrayIcon}
            title="No imports yet"
            description="Bring your customers and open repairs across from your old system."
            action={write.canWrite ? { label: 'Import customers', href: '/customers/import' } : null}
          />
        ) : (
          <VStack gap={3}>
            <Table aria-label="Imports" data={list.data.items} idKey="id" columns={columns} />
            {page > 1 || list.data.nextCursor ? (
              <HStack hAlign="end">
                <Pagination
                  label="Import pages"
                  variant="compact"
                  page={page}
                  hasMore={!!list.data.nextCursor}
                  pageSize={25}
                  onChange={(p) => {
                    if (p > page && list.data?.nextCursor) setCursors((c) => [...c, list.data!.nextCursor]);
                    else if (p < page) setCursors((c) => c.slice(0, Math.max(1, p)));
                  }}
                />
              </HStack>
            ) : null}
          </VStack>
        )}
      </VStack>
      {undoId ? <UndoImportDialog batchId={undoId} onClose={() => setUndoId(null)} /> : null}
    </>
  );
}

export function ImportDetail({ batchId }: { batchId: string }) {
  const { me, shop } = useSession();
  const q = useImportBatch(shop.id, batchId);
  const [undoOpen, setUndoOpen] = useState(false);
  useUndoneToast(q.data);
  if (!can(me.permissions, 'data.import')) return <NoAccess />;
  if (q.isPending) {
    return (
      <VStack gap={4} aria-busy="true" aria-label="Loading the import">
        <Skeleton height={32} width={360} index={0} />
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} height={20} width={420} index={i + 1} />
        ))}
      </VStack>
    );
  }
  if (q.isError) {
    if (isApiRequestError(q.error) && q.error.status === 404) {
      return (
        <EmptyState
          headingLevel={1}
          title="This import doesn't exist"
          description="It may be from another shop, or the link is wrong."
          actions={<Button label="All imports" href="/settings/imports" />}
        />
      );
    }
    return <PageLoadError error={q.error} onRetry={() => void q.refetch()} headingLevel={1} />;
  }
  const b = q.data;
  const loc = shop.locale;
  const tz = shop.timezone;
  const day = shopDate(b.createdAt, loc, tz);
  const when = new Intl.DateTimeFormat(loc, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: tz }).format(new Date(b.createdAt));
  const canUndo = !b.undoneAt && b.status !== 'UNDONE' && b.status !== 'FAILED' && !isActiveStatus(b.status);
  return (
    <>
      <title>{`${b.kind === 'customers' ? 'Customer' : 'Open repair'} import · RepairOS`}</title>
      <VStack gap={6}>
        <Breadcrumbs>
          <BreadcrumbItem href="/settings/imports">Imports</BreadcrumbItem>
          <BreadcrumbItem isCurrent>{when}</BreadcrumbItem>
        </Breadcrumbs>
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Heading level={1}>{`${b.kind === 'customers' ? 'Customer' : 'Open repair'} import, ${day}`}</Heading>
          <ImportBatchStatusBadge batch={b} />
        </HStack>
        {b.stuck ? <StuckImportBanner batch={b} /> : null}
        {b.lastError ? <Banner status={b.status === 'FAILED' ? 'error' : 'info'} title="Last problem" description={b.lastError} /> : null}
        {isActiveStatus(b.status) ? <ImportProgressCard batch={b} /> : null}
        <MetadataList label={{ position: 'start', width: 200 }}>
          <MetadataListItem label="File">
            <Text>{b.fileName}</Text>
          </MetadataListItem>
          <MetadataListItem label="Started by">{b.createdBy.name || b.createdByName}</MetadataListItem>
          <MetadataListItem label="Started">
            <Timestamp value={b.startedAt ?? b.createdAt} format="date_time" timezoneID={tz} />
          </MetadataListItem>
          {b.completedAt ? (
            <MetadataListItem label="Finished">
              <Timestamp value={b.completedAt} format="date_time" timezoneID={tz} />
            </MetadataListItem>
          ) : null}
          <MetadataListItem label="Rows">{n(b.rowCount, loc)}</MetadataListItem>
          {b.undoneAt ? (
            <MetadataListItem label="Undone">
              <HStack gap={1} vAlign="center">
                <Timestamp value={b.undoneAt} format="date_time" timezoneID={tz} />
                {b.undoneBy ? <Text color="secondary">{`by ${b.undoneBy.name}`}</Text> : null}
              </HStack>
            </MetadataListItem>
          ) : null}
          {b.kind === 'customers' ? (
            <MetadataListItem label="When a customer existed">{b.existingMode === 'SKIP' ? 'Skip the row' : 'Fill in empty fields only'}</MetadataListItem>
          ) : null}
        </MetadataList>
        <BatchCounts batch={b} />
        <HStack gap={2} wrap="wrap" vAlign="center">
          {b.status === 'FAILED' && b.canResume ? <ResumeButton batch={b} /> : null}
          {b.errorCount > 0 && !b.errorsPurged ? <DownloadErrorsButton batch={b} /> : null}
          {b.errorsNote ? (
            <Text type="supporting" color="secondary">
              {b.errorsNote}
            </Text>
          ) : null}
          {canUndo ? (
            <WriteButton label="Undo import" variant="secondary" onClick={() => setUndoOpen(true)} />
          ) : null}
          {canUndo && b.undo.until ? (
            <Text type="supporting" color="secondary">
              {b.undo.allowed ? `Available until ${shopDate(b.undo.until, loc, tz)}` : `Undo was available until ${shopDate(b.undo.until, loc, tz)}`}
            </Text>
          ) : null}
        </HStack>
        {b.mapping.length ? (
          <Collapsible defaultIsOpen={false} trigger={<Text weight="semibold">Columns used</Text>}>
            <Table
              aria-label="Columns used"
              density="compact"
              data={b.mapping.map((m, i) => ({ ...m, id: String(i) }))}
              idKey="id"
              columns={[
                { key: 'header', header: 'File column', width: proportional(1), renderCell: (m) => <Text>{m.header}</Text> },
                { key: 'field', header: 'Imported as', width: proportional(1), renderCell: (m) => <Text color={m.field ? 'primary' : 'secondary'}>{m.field ?? 'Ignored'}</Text> },
              ]}
            />
          </Collapsible>
        ) : null}
        {b.statusMapping?.length ? (
          <Collapsible defaultIsOpen={false} trigger={<Text weight="semibold">Statuses used</Text>}>
            <Table
              aria-label="Statuses used"
              density="compact"
              data={b.statusMapping.map((m, i) => ({ ...m, id: String(i) }))}
              idKey="id"
              columns={[
                { key: 'value', header: 'Status in the file', width: proportional(1), renderCell: (m) => <Text>{m.value === '' ? '(empty)' : m.value}</Text> },
                { key: 'statusName', header: 'Imported as', width: proportional(1), renderCell: (m) => <Text color={m.statusName ? 'primary' : 'secondary'}>{m.statusName ?? 'Skipped'}</Text> },
              ]}
            />
          </Collapsible>
        ) : null}
      </VStack>
      {undoOpen ? <UndoImportDialog batchId={b.id} onClose={() => setUndoOpen(false)} /> : null}
    </>
  );
}

