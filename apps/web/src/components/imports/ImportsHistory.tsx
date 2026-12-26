'use client';

/* Settings → Imports history and import detail (spec sprint7 §8.9, §8.10). */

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
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { ArrowUpTrayIcon } from '@heroicons/react/24/outline';
import { IMPORT_PATHS, importFieldLabel, importKindOf, type ImportBatch } from '@repairos/contracts';
import { useState } from 'react';
import { WriteButton } from '@/components/billing/BillingBanner';
import { NoAccess, PageEmpty, PageIntro, PageLoadError, RowsSkeleton } from '@/components/PageStates';
import { isApiRequestError } from '@/lib/api';
import { useCanWrite } from '@/lib/billing';
import { downloadFile } from '@/lib/download';
import { errorMessage } from '@/lib/errors';
import { useFlag } from '@/lib/flags';
import { isActiveStatus, n, useImportBatch, useImportBatches } from '@/lib/imports-api';
import { can } from '@/lib/permissions';
import { useSession } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import {
  BatchCounts,
  DownloadErrorsButton,
  ImportBatchStatusBadge,
  ImportProgressCard,
  ResumeButton,
  UndoImportDialog,
  shopDate,
  useUndoneToast,
} from './ImportParts';

function resultText(b: ImportBatch, loc: string): string {
  if (b.kind === 'TICKETS') {
    const range = b.ticketNumberFrom && b.ticketNumberTo ? ` · ${b.ticketNumberFrom}–${b.ticketNumberTo}` : '';
    return `${n(b.createdCount, loc)} tickets${range}`;
  }
  return `${n(b.createdCount + b.updatedCount, loc)} imported${b.errorCount ? ` · ${n(b.errorCount, loc)} errors` : ''}`;
}

function undoText(b: ImportBatch, loc: string, tz: string): string {
  if (b.undoneAt) return `Undone ${shopDate(b.undoneAt, loc, tz, false)}`;
  if (b.undo.allowed && b.undo.until) return `Until ${shopDate(b.undo.until, loc, tz, false)}`;
  return 'Not available';
}

function useBatchDownload() {
  const showToast = useToast();
  return (b: ImportBatch) =>
    void downloadFile(apiPath(IMPORT_PATHS.errors, { batchId: b.id }), `repairos-import-errors-${b.id}.csv`)
      .then((name) => showToast({ body: `Downloaded ${name}` }))
      .catch((e) => showToast({ body: errorMessage(e), type: 'error' }));
}

function ImportActions({ batch, onUndo }: { batch: ImportBatch; onUndo: () => void }) {
  const { shop } = useSession();
  const write = useCanWrite();
  const download = useBatchDownload();
  const day = shopDate(batch.createdAt, shop.locale, shop.timezone, false);
  const expired = !batch.undoneAt && !batch.undo.allowed && batch.undo.blockers.some((x) => x.code === 'EXPIRED');
  return (
    <MoreMenu
      label={`Actions for import of ${day}`}
      alignment="end"
      items={[
        { label: 'View', href: `/settings/imports/${encodeURIComponent(batch.id)}` },
        ...(batch.errorCount > 0 ? [{ label: 'Download errors', onClick: () => download(batch) }] : []),
        ...(!batch.undoneAt && !isActiveStatus(batch.status)
          ? [
              {
                label: 'Undo import…',
                isDisabled: !write.canWrite || expired,
                description: !write.canWrite
                  ? (write.tooltip ?? undefined)
                  : expired && batch.undo.until
                    ? `Available for 7 days, until ${shopDate(batch.undo.until, shop.locale, shop.timezone, false)}`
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
  const cursor = cursors[cursors.length - 1] ?? null;
  const list = useImportBatches(shop.id, cursor);
  if (!can(me.permissions, 'data.import')) return <NoAccess />;
  const loc = shop.locale;
  const tz = shop.timezone;

  const columns: TableColumn<ImportBatch>[] = [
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
          <Text>{b.kind === 'CUSTOMERS' ? 'Customers' : 'Open repairs'}</Text>
          <Text type="supporting" color="secondary" maxLines={1}>
            {isNarrow ? `${b.fileName} · ${b.createdByName}` : b.fileName}
          </Text>
        </VStack>
      ),
    },
    ...(isNarrow ? [] : [{ key: 'by', header: 'By', width: proportional(1, { minWidth: 100 }), renderCell: (b: ImportBatch) => <Text>{b.createdByName}</Text> }]),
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
              {`Undo: ${undoText(b, loc, tz)}`}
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
            renderCell: (b: ImportBatch) => (
              <Text type="supporting" color="secondary">
                {undoText(b, loc, tz)}
              </Text>
            ),
          },
        ]),
    { key: 'actions', header: <VisuallyHidden>Actions</VisuallyHidden>, width: pixel(56), renderCell: (b) => <ImportActions batch={b} onUndo={() => setUndoId(b.id)} /> },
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
  const canUndo = !b.undoneAt && !isActiveStatus(b.status);
  return (
    <>
      <title>{`${b.kind === 'CUSTOMERS' ? 'Customer' : 'Open repair'} import · RepairOS`}</title>
      <VStack gap={6}>
        <Breadcrumbs>
          <BreadcrumbItem href="/settings/imports">Imports</BreadcrumbItem>
          <BreadcrumbItem isCurrent>{when}</BreadcrumbItem>
        </Breadcrumbs>
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Heading level={1}>{`${b.kind === 'CUSTOMERS' ? 'Customer' : 'Open repair'} import, ${day}`}</Heading>
          <ImportBatchStatusBadge batch={b} />
        </HStack>
        {isActiveStatus(b.status) ? <ImportProgressCard batch={b} /> : null}
        <MetadataList label={{ position: 'start', width: 200 }}>
          <MetadataListItem label="File">
            <Text>{b.fileName}</Text>
          </MetadataListItem>
          <MetadataListItem label="Started by">{b.createdByName}</MetadataListItem>
          <MetadataListItem label="Started">
            <Timestamp value={b.startedAt ?? b.createdAt} format="date_time" timezoneID={tz} />
          </MetadataListItem>
          {b.completedAt ? (
            <MetadataListItem label="Finished">
              <Timestamp value={b.completedAt} format="date_time" timezoneID={tz} />
            </MetadataListItem>
          ) : null}
          <MetadataListItem label="Rows">{n(b.rowCount, loc)}</MetadataListItem>
          {b.kind === 'CUSTOMERS' && b.existingMode ? (
            <MetadataListItem label="When a customer existed">{b.existingMode === 'SKIP' ? 'Skip the row' : 'Fill in empty fields only'}</MetadataListItem>
          ) : null}
        </MetadataList>
        <BatchCounts batch={b} />
        <HStack gap={2} wrap="wrap" vAlign="center">
          {b.status === 'FAILED' ? <ResumeButton batch={b} /> : null}
          {b.errorCount > 0 ? <DownloadErrorsButton batch={b} /> : null}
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
                { key: 'target', header: 'Imported as', width: proportional(1), renderCell: (m) => <Text>{importFieldLabel(importKindOf(b.kind), m.target)}</Text> },
              ]}
            />
          </Collapsible>
        ) : null}
      </VStack>
      {undoOpen ? <UndoImportDialog batchId={b.id} onClose={() => setUndoOpen(false)} /> : null}
    </>
  );
}

