'use client';

/*
 * Customers + devices and open-ticket imports as a page (spec sprint7 §8.2–§8.8, U20, U22):
 * Upload → Match columns → Dry run → Import → Done. Nothing is written until Import; the run continues on the server.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { BreadcrumbItem, Breadcrumbs } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { FileInput } from '@astryxdesign/core/FileInput';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { Pagination } from '@astryxdesign/core/Pagination';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Step, Stepper } from '@astryxdesign/core/Stepper';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@/lib/toast';
import { Toolbar } from '@astryxdesign/core/Toolbar';
import { VStack } from '@astryxdesign/core/VStack';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { ArrowDownTrayIcon, ExclamationCircleIcon } from '@heroicons/react/24/outline';
import {
  IMPORT_FIELD_GROUPS,
  IMPORT_FIELD_LABELS,
  IMPORT_MAX_BYTES,
  IMPORT_MAX_ROWS,
  IMPORT_PREVIEW_PAGE_SIZE,
  IMPORT_STATUS_SKIP,
  PASSCODE_COLUMN_MESSAGE,
  importDryRunFilename,
  importMappingProblems,
  importTemplateFilename,
  type DataImportPreviewResponse,
  type DataImportPreviewRow,
  type ImportExistingMode,
  type ImportFieldTarget,
  type ImportKindParam,
  type ImportMapping,
  type ImportPreviewShow,
  type ImportStatusMapping,
  type TicketStatus,
} from '@repairos/contracts';
import { z } from 'zod';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { WriteButton } from '@/components/billing/BillingBanner';
import { PageHelpButton } from '@/components/help/HelpUi';
import { NoAccess, PageIntro } from '@/components/PageStates';
import { NotFoundView } from '@/components/NotFoundView';
import { isApiRequestError } from '@/lib/api';
import { useCanWrite } from '@/lib/billing';
import { downloadFile } from '@/lib/download';
import { errorMessage } from '@/lib/errors';
import { useFlag } from '@/lib/flags';
import {
  commitImport,
  fetchPreviewRows,
  importsKeys,
  isActiveStatus,
  n,
  newIdempotencyKey,
  postImportPreview,
  previewResultCsvPath,
  recheckImport,
  templatePath,
  useImportBatch,
} from '@/lib/imports-api';
import { countLabel } from '@/lib/plural';
import { countryLabel } from '@/lib/markets';
import { useOnline } from '@/lib/online';
import { can } from '@/lib/permissions';
import { useSession } from '@/lib/shop-context';
import { RowsSkeleton } from '@/components/PageStates';
import { useTicketStatuses } from '@/lib/sprint2-queries';
import { openSupport } from '@/lib/support';
import { ImportDone, ImportProgressCard } from './ImportParts';

const STEPS = ['Upload', 'Match columns', 'Dry run', 'Import', 'Done'] as const;

interface KindCopy {
  title: string;
  crumb: string;
  crumbHref: string;
  uploadDescription: string;
  noun: string;
}

const COPY: Record<ImportKindParam, KindCopy> = {
  customers: {
    title: 'Import customers and devices',
    crumb: 'Customers',
    crumbHref: '/customers',
    uploadDescription: 'UTF-8 or Excel CSV, up to 4 MB and 20,000 rows. One row per customer; add a row for each extra device.',
    noun: 'customers',
  },
  tickets: {
    title: 'Import open repairs',
    crumb: 'Tickets',
    crumbHref: '/tickets',
    uploadDescription: 'UTF-8 or Excel CSV, up to 4 MB and 2,000 rows. One row per repair.',
    noun: 'open repairs',
  },
};

type FileStatus = { type: 'error' | 'warning'; message: string } | null;
interface UploadProblem {
  field: FileStatus;
  banner: { status: 'warning' | 'error'; title: string; description: string } | null;
}

const TooLargeDetails = z.object({ rowCount: z.number().int().optional(), maxRows: z.number().int().optional() });
const InProgressDetails = z.object({ batchId: z.string().optional() });
const CsvInvalidDetails = z.object({ reason: z.string().optional() });
const TOO_BIG = 'This file is larger than 4 MB. Split it into smaller files.';

/** Spec §8.3 error table, on the API codes in sprint7-import-api-notes. */
export function uploadProblem(err: unknown, kind: ImportKindParam, locale: string): UploadProblem {
  if (!isApiRequestError(err) || err.status === 0) {
    return { field: null, banner: { status: 'error', title: 'The upload failed', description: 'Check your connection and choose the file again.' } };
  }
  const code = err.body.code as string;
  if (code === 'FILE_TOO_LARGE') return { field: { type: 'error', message: TOO_BIG }, banner: null };
  if (code === 'IMPORT_TOO_LARGE') {
    const d = TooLargeDetails.safeParse(err.body.details);
    const max = (d.success ? d.data.maxRows : undefined) ?? IMPORT_MAX_ROWS[kind];
    const rows = d.success ? d.data.rowCount : undefined;
    return {
      field: null,
      banner: {
        status: 'warning',
        title: rows ? `This file has ${countLabel(rows, 'row', locale)}` : 'This file has too many rows',
        description: `Split it into files of up to ${countLabel(max, 'row', locale)} and import them one after another.`,
      },
    };
  }
  if (err.status === 404) {
    return { field: null, banner: { status: 'error', title: "Importing open repairs isn't available yet", description: 'Import your customers first. We will switch this on for your shop.' } };
  }
  if (code === 'CSV_INVALID') {
    const d = CsvInvalidDetails.safeParse(err.body.details);
    const empty = /no rows|no data|empty|header only/i.test(`${d.success ? (d.data.reason ?? '') : ''} ${err.body.message}`);
    return {
      field: { type: 'error', message: empty ? 'This file has no rows under the header.' : "We couldn't read this file as CSV. In Excel, use File → Save as → CSV UTF-8." },
      banner: null,
    };
  }
  return { field: { type: 'error', message: errorMessage(err) }, banner: null };
}

const IGNORE = 'IGNORE' satisfies ImportFieldTarget;
type Mapping = Record<number, string>;

function initialMapping(p: DataImportPreviewResponse): Mapping {
  const out: Mapping = {};
  for (const c of p.columns) out[c.index] = c.neverImported ? IGNORE : (c.field ?? IGNORE);
  return out;
}

function toImportMapping(columns: readonly { index: number; header: string }[], m: Mapping): ImportMapping {
  return columns.map((c) => ({ index: c.index, header: c.header, field: (m[c.index] ?? IGNORE) as ImportFieldTarget }));
}

function initialStatusMap(p: DataImportPreviewResponse): Record<string, string> {
  const sm: Record<string, string> = {};
  for (const v of p.statusValues ?? []) sm[v.key] = v.closedOnly ? IMPORT_STATUS_SKIP : (v.mappedTo ?? v.suggestedStatusId ?? '');
  return sm;
}

/** Second column mapped to a field already used → "Already used by “Mobile”". */
export function duplicateTargets(columns: { index: number; header: string }[], mapping: Mapping): Map<number, string> {
  const firstBy = new Map<string, string>();
  const dup = new Map<number, string>();
  for (const c of columns) {
    const t = mapping[c.index];
    if (!t || t === IGNORE) continue;
    const first = firstBy.get(t);
    if (first !== undefined) dup.set(c.index, first);
    else firstBy.set(t, c.header);
  }
  return dup;
}

/**
 * The first rule problem of the current matching (the shared `importMappingProblems`, so the page and the API agree),
 * ignoring "used twice", which shows on the column itself.
 */
export function mappingProblem(kind: ImportKindParam, columns: readonly { index: number; header: string }[], mapping: Mapping): string | null {
  const dups = duplicateTargets([...columns], mapping);
  const deduped: Mapping = { ...mapping };
  for (const i of dups.keys()) deduped[i] = IGNORE;
  return importMappingProblems(kind, toImportMapping(columns, deduped))[0] ?? null;
}

function fieldOptions(kind: ImportKindParam) {
  const labels = IMPORT_FIELD_LABELS[kind];
  return [
    ...IMPORT_FIELD_GROUPS[kind].map((g) => ({ type: 'section' as const, title: g.label, options: g.fields.map((f) => ({ value: f, label: labels[f] ?? f })) })),
    { value: IGNORE, label: 'Ignore' },
  ];
}

function statusOptions(statuses: TicketStatus[]) {
  const visible = statuses.filter((s) => !s.isHidden && s.category !== 'CLOSED');
  const group = (cat: TicketStatus['category'], title: string) => ({
    type: 'section' as const,
    title,
    options: visible.filter((s) => s.category === cat).map((s) => ({ value: s.id, label: s.name })),
  });
  return [group('OPEN', 'Open'), group('WAITING', 'Waiting'), group('READY', 'Ready'), { value: IMPORT_STATUS_SKIP, label: 'Skip row' }].filter(
    (g) => !('options' in g) || g.options.length > 0,
  );
}

const OUTCOME: Record<string, { label: string; variant: 'success' | 'info' | 'neutral' | 'error' | 'warning' }> = {
  CREATE: { label: 'Create', variant: 'success' },
  ADD_DEVICE: { label: 'Add device', variant: 'info' },
  FILL: { label: 'Fill empty fields', variant: 'info' },
  SKIP: { label: 'Skip', variant: 'neutral' },
  MERGE: { label: 'Merged', variant: 'neutral' },
  ERROR: { label: 'Error', variant: 'error' },
  CREATE_WITH_CUSTOMER: { label: 'Create + new customer', variant: 'success' },
};

function outcomeLabel(r: DataImportPreviewRow): string {
  if (r.outcome === 'SKIP') {
    if (r.skipReason === 'ALREADY_IMPORTED') return r.existingTicket ? `Already imported (${r.existingTicket.numberLabel})` : 'Already imported';
    if (r.skipReason === 'CLOSED_STATUS') return 'Skip (finished)';
    return 'Skip (exists)';
  }
  if (r.outcome === 'MERGE' && r.mergeWithRow) return `Merged with row ${r.mergeWithRow}`;
  return OUTCOME[r.outcome]?.label ?? r.outcome;
}

function Totals({ preview }: { preview: DataImportPreviewResponse }) {
  const { shop } = useSession();
  const loc = shop.locale;
  const x = preview.counts;
  const items: { label: string; value: number; isError?: boolean }[] =
    preview.kind === 'customers'
      ? [
          { label: 'Create customer', value: x.create },
          { label: 'Add device', value: x.addDevice },
          ...(x.fill ? [{ label: 'Fill empty fields', value: x.fill }] : []),
          { label: 'Skip (exists)', value: x.skip },
          { label: 'Merged rows', value: x.merge },
          { label: 'Errors', value: x.error, isError: true },
          { label: 'Warnings', value: x.warning },
        ]
      : [
          { label: 'Create ticket', value: x.create + x.createWithCustomer },
          { label: 'New customers', value: x.createWithCustomer },
          { label: 'Skipped', value: x.skip },
          { label: 'Errors', value: x.error, isError: true },
          { label: 'Warnings', value: x.warning },
        ];
  return (
    <Grid columns={{ minWidth: 150, max: 6 }} gap={3}>
      {items.map((i) => (
        <Card key={i.label} variant="muted" padding={4}>
          <VStack gap={1}>
            <HStack gap={1} vAlign="center">
              {i.isError && i.value > 0 ? <Icon icon={ExclamationCircleIcon} size="sm" color="error" /> : null}
              <Text type="supporting" color="secondary">
                {i.label}
              </Text>
            </HStack>
            <Heading level={3}>{n(i.value, loc)}</Heading>
          </VStack>
        </Card>
      ))}
    </Grid>
  );
}

function DryRunRows({ preview, onExpired }: { preview: DataImportPreviewResponse; onExpired: () => void }) {
  const { shop } = useSession();
  const showToast = useToast();
  const isNarrow = useMediaQuery('(max-width: 1180px)');
  const hasProblems = preview.counts.error > 0 || preview.counts.warning > 0;
  const [show, setShow] = useState<ImportPreviewShow>(hasProblems ? 'problems' : 'all');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const page = cursors.length;
  const cursor = cursors[cursors.length - 1] ?? null;
  const [downloading, setDownloading] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => {
      setQuery(q.trim());
      setCursors([null]);
    }, 300);
    return () => window.clearTimeout(t);
  }, [q]);
  const rows = useQuery({
    queryKey: importsKeys.rows(shop.id, preview.previewId, show, query, cursor),
    queryFn: () => fetchPreviewRows(preview.previewId, show, query, cursor),
    placeholderData: keepPreviousData,
    retry: false,
  });
  useEffect(() => {
    if (isApiRequestError(rows.error) && rows.error.body.code === 'IMPORT_PREVIEW_EXPIRED') onExpired();
  }, [rows.error, onExpired]);

  const isTickets = preview.kind === 'tickets';
  type Row = DataImportPreviewRow & { id: string };
  const deviceText = (r: Row) => r.display.device ?? '—';
  const columns: TableColumn<Row>[] = [
    { key: 'row', header: 'Row', width: pixel(64), renderCell: (r) => <Text hasTabularNumbers>{n(r.rowNumber, shop.locale)}</Text> },
    {
      key: 'outcome',
      header: 'Outcome',
      width: pixel(150),
      renderCell: (r) => {
        const o = OUTCOME[r.outcome] ?? { label: r.outcome, variant: 'neutral' as const };
        const warnings = r.messages.filter((m) => m.level === 'warning').length;
        return (
          <VStack gap={1} hAlign="start">
            <Badge variant={o.variant} label={outcomeLabel(r)} />
            {warnings ? <Badge variant="warning" label={countLabel(warnings, 'warning', shop.locale)} /> : null}
          </VStack>
        );
      },
    },
    ...(isTickets ? [{ key: 'old', header: 'Old #', width: pixel(88), renderCell: (r: Row) => <Text>{r.display.externalRef ?? '—'}</Text> }] : []),
    {
      key: 'customer',
      header: 'Customer',
      width: proportional(2, { minWidth: 160 }),
      renderCell: (r) => (
        <VStack gap={0.5}>
          <Text>{r.display.name ?? '—'}</Text>
          {r.display.phone ? <Text type="supporting">{r.display.phone}</Text> : null}
          {r.existingCustomer && r.outcome !== 'SKIP' ? (
            <Text type="supporting" color="secondary">
              {`Existing customer: ${r.existingCustomer.name}`}
            </Text>
          ) : null}
          {r.display.email ? (
            <Text type="supporting" color="secondary">
              {r.display.email}
            </Text>
          ) : null}
          {isNarrow && r.display.device ? (
            <Text type="supporting" color="secondary">
              {r.display.device}
            </Text>
          ) : null}
        </VStack>
      ),
    },
    ...(isNarrow ? [] : [{ key: 'device', header: 'Device', width: proportional(2, { minWidth: 140 }), renderCell: (r: Row) => <Text>{deviceText(r)}</Text> }]),
    ...(isTickets ? [{ key: 'status', header: 'Status', width: pixel(120), renderCell: (r: Row) => <Text>{r.display.statusName ?? '—'}</Text> }] : []),
    {
      key: 'messages',
      header: 'Messages',
      width: proportional(3, { minWidth: 200 }),
      renderCell: (r) =>
        r.messages.length ? (
          <List density="compact" aria-label={`Messages for row ${r.rowNumber}`}>
            {r.messages.map((m, i) => (
              <ListItem
                key={i}
                label={
                  <Text type="supporting" weight={m.level === 'error' ? 'semibold' : undefined}>
                    {m.text}
                  </Text>
                }
              />
            ))}
          </List>
        ) : (
          <Text type="supporting" color="secondary">
            —
          </Text>
        ),
    },
  ];
  const data = (rows.data?.rows ?? []).map((r) => ({ ...r, id: String(r.rowNumber) }));
  return (
    <VStack gap={3}>
      <Toolbar
        label="Dry-run filters"
        gap={3}
        startContent={
          <HStack gap={3} vAlign="center" wrap="wrap">
            <SegmentedControl
              label="Show"
              size="sm"
              value={show}
              onChange={(v) => {
                setShow(v as ImportPreviewShow);
                setCursors([null]);
              }}
            >
              <SegmentedControlItem value="problems" label="Problems" />
              <SegmentedControlItem value="errors" label="Errors" />
              <SegmentedControlItem value="warnings" label="Warnings" />
              <SegmentedControlItem value="all" label="All" />
            </SegmentedControl>
            <TextInput label="Find row, name or phone" isLabelHidden placeholder="Find row, name or phone" type="search" size="sm" value={q} onChange={setQ} width={240} />
          </HStack>
        }
        endContent={
          <Button
            label={downloading ? 'Preparing CSV…' : 'Download dry-run result (CSV)'}
            variant="secondary"
            size="sm"
            isLoading={downloading}
            icon={<Icon icon={ArrowDownTrayIcon} size="sm" />}
            onClick={() => {
              setDownloading(true);
              const date = new Date().toISOString().slice(0, 10);
              void downloadFile(previewResultCsvPath(preview.previewId), importDryRunFilename(preview.kind, date))
                .then((name) => showToast({ body: `Downloaded ${name}` }))
                .catch((e) => showToast({ body: errorMessage(e), type: 'error' }))
                .finally(() => setDownloading(false));
            }}
          />
        }
      />
      {rows.isPending ? <RowsSkeleton rows={6} label="Loading rows" /> : <Table
        aria-label="Dry-run rows"
        data={data}
        idKey="id"
        columns={columns}
        density="compact"
        emptyState={
          <Text color="secondary">{rows.isError ? errorMessage(rows.error) : show === 'all' ? 'No rows match.' : 'No problems in this file.'}</Text>
        }
      />}
      {rows.data && (page > 1 || rows.data.nextCursor) ? (
        <HStack hAlign="end">
          <Pagination
            label="Dry-run pages"
            variant="compact"
            page={page}
            hasMore={!!rows.data.nextCursor}
            pageSize={IMPORT_PREVIEW_PAGE_SIZE}
            totalItems={rows.data.total}
            onChange={(p) => {
              if (p > page && rows.data?.nextCursor) setCursors((c) => [...c, rows.data!.nextCursor]);
              else if (p < page) setCursors((c) => c.slice(0, Math.max(1, p)));
            }}
          />
        </HStack>
      ) : null}
    </VStack>
  );
}

/** File-level notes from the API (passcodes ignored, full-name split, UK consent proof, phone region, dates, tax, deposits). */
function PreviewNotices({ notices }: { notices: DataImportPreviewResponse['notices'] }) {
  const shown = notices.filter((x) => x.code !== 'ENCODING_CONVERTED' && x.code !== 'NO_NOTIFICATIONS');
  if (!shown.length) return null;
  return (
    <VStack gap={2}>
      {shown.map((x) => (
        <Banner key={x.code} status={x.level} title={x.text} />
      ))}
    </VStack>
  );
}

function useLeaveGuard(isDirty: boolean) {
  const router = useRouter();
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  useEffect(() => {
    if (!isDirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname) return;
      e.preventDefault();
      e.stopPropagation();
      setPendingHref(url.pathname + url.search);
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', click, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', click, true);
    };
  }, [isDirty]);
  const dialog = (
    <AlertDialog
      isOpen={pendingHref !== null}
      onOpenChange={(o) => !o && setPendingHref(null)}
      title="Leave the import?"
      description="Your file and column matches are lost."
      actionLabel="Leave"
      cancelLabel="Stay"
      onAction={() => {
        const href = pendingHref;
        setPendingHref(null);
        if (href) router.push(href);
      }}
    />
  );
  return dialog;
}

export function ImportWizardPage({ kind }: { kind: ImportKindParam }) {
  const { me } = useSession();
  const ticketsFlag = useFlag('import.openTickets');
  if (!can(me.permissions, 'data.import')) return <NoAccessImport />;
  if (kind === 'tickets' && !ticketsFlag) return <NotFoundView />;
  return <Wizard kind={kind} />;
}

function NoAccessImport() {
  return (
    <VStack gap={2}>
      <NoAccess />
      <Text type="supporting" color="secondary" justify="center">
        Ask an owner or manager to import data.
      </Text>
    </VStack>
  );
}

function Wizard({ kind }: { kind: ImportKindParam }) {
  const { me, shop } = useSession();
  const qc = useQueryClient();
  const copy = COPY[kind];
  const online = useOnline();
  const write = useCanWrite();
  const loc = shop.locale;
  const running = me.runningImport ?? null;

  const [step, setStep] = useState(running ? 3 : 0);
  const [file, setFile] = useState<File | null>(null);
  // The latest preview (from the upload or the last check): its previewId is what "Check rows" re-runs.
  const [upload, setUpload] = useState<DataImportPreviewResponse | null>(null);
  const [problem, setProblem] = useState<UploadProblem | null>(null);
  const [mapping, setMapping] = useState<Mapping>({});
  const [existingMode, setExistingMode] = useState<ImportExistingMode>('SKIP');
  const [statusMap, setStatusMap] = useState<Record<string, string>>({});
  const [dryRun, setDryRun] = useState<DataImportPreviewResponse | null>(null);
  const [expired, setExpired] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(running?.batchId ?? null);
  const [inProgress, setInProgress] = useState<{ batchId: string | null; byMe: boolean } | null>(
    running && !running.startedByMe ? { batchId: running.batchId, byMe: false } : null,
  );
  const [serverProblems, setServerProblems] = useState<string[]>([]);
  const doneHeading = useRef<HTMLHeadingElement>(null);
  const statuses = useTicketStatuses(kind === 'tickets');

  const leave = useLeaveGuard(step >= 1 && step <= 2);

  const readPreview = useMutation({
    mutationFn: (f: File) => postImportPreview({ kind, file: f }),
    onSuccess: (p) => {
      setUpload(p);
      setMapping(initialMapping(p));
      setStatusMap(initialStatusMap(p));
      setServerProblems([]);
      setStep(1);
    },
    onError: (e) => handleBusy(e) || setProblem(uploadProblem(e, kind, loc)),
  });

  const firstOpen = statuses.data?.items.find((s) => s.category === 'OPEN' && !s.isHidden)?.id ?? '';
  const effectiveStatusMap = useMemo(() => {
    const out: ImportStatusMapping = {};
    for (const [k, v] of Object.entries(statusMap)) out[k] = v || (k === '' ? firstOpen : '');
    return out;
  }, [statusMap, firstOpen]);

  const check = useMutation({
    mutationFn: async () => {
      const input = {
        mapping: toImportMapping(upload!.columns, mapping),
        existingMode: kind === 'customers' ? existingMode : undefined,
        statusMapping: kind === 'tickets' ? effectiveStatusMap : undefined,
      };
      try {
        // "Check rows" / "Check again": the file already uploaded with this preview, new matching (no re-upload).
        return await recheckImport((dryRun ?? upload)!.previewId, input);
      } catch (e) {
        // 410: the uploaded file is gone after 30 minutes; the browser still has it, so send it again.
        if (isApiRequestError(e) && e.body.code === 'IMPORT_PREVIEW_EXPIRED' && file) return postImportPreview({ kind, file, ...input });
        throw e;
      }
    },
    onSuccess: (p) => {
      setUpload(p);
      setExpired(false);
      if (p.mappingProblems.length) {
        // The API's rules win: stay on Match columns with its sentences.
        setServerProblems(p.mappingProblems);
        setDryRun(null);
        setStep(1);
        return;
      }
      setServerProblems([]);
      setDryRun(p);
      setStep(2);
    },
    onError: (e) => {
      handleBusy(e);
    },
  });

  const commit = useMutation({
    mutationFn: () => commitImport(dryRun!.previewId, newIdempotencyKey()),
    onSuccess: (r) => {
      setConfirming(false);
      setBatchId(r.batchId);
      setStep(3);
      void qc.invalidateQueries({ queryKey: importsKeys.all(shop.id) });
    },
    onError: (e) => {
      setConfirming(false);
      if (isApiRequestError(e) && e.body.code === 'IMPORT_PREVIEW_EXPIRED') setExpired(true);
      else handleBusy(e);
    },
  });

  function handleBusy(e: unknown): boolean {
    if (isApiRequestError(e) && e.body.code === 'IMPORT_IN_PROGRESS') {
      const d = InProgressDetails.safeParse(e.body.details);
      const id = d.success ? (d.data.batchId ?? null) : null;
      setInProgress({ batchId: id, byMe: false });
      if (id) {
        setBatchId(id);
        setStep(3);
      }
      return true;
    }
    return false;
  }

  // Page timer: the preview expires 30 minutes after it was made.
  useEffect(() => {
    if (!dryRun) return;
    const ms = Math.max(0, Date.parse(dryRun.expiresAt) - Date.now());
    const t = window.setTimeout(() => setExpired(true), ms);
    return () => window.clearTimeout(t);
  }, [dryRun]);

  const batch = useImportBatch(shop.id, step >= 3 ? batchId : null);
  // The run finishing moves Import → Done on its own, with focus on the Done heading (§8.7).
  const finished = step === 3 && !!batch.data && !isActiveStatus(batch.data.status);
  const shownStep = finished ? 4 : step;
  useEffect(() => {
    if (finished) window.setTimeout(() => doneHeading.current?.focus(), 0);
  }, [finished]);

  const reset = () => {
    setStep(0);
    setFile(null);
    setUpload(null);
    setDryRun(null);
    setBatchId(null);
    setInProgress(null);
    setProblem(null);
    setServerProblems([]);
  };

  const choose = (f: File | null) => {
    setProblem(null);
    setFile(f);
    if (!f) return;
    if (f.size > IMPORT_MAX_BYTES) {
      setProblem({ field: { type: 'error', message: TOO_BIG }, banner: null });
      return;
    }
    readPreview.mutate(f);
  };

  const columns = upload?.columns ?? [];
  const dups = duplicateTargets(columns, mapping);
  const ruleProblem = mappingProblem(kind, columns, mapping);
  const unchosenStatuses = Object.entries(effectiveStatusMap).filter(([, v]) => !v).length;
  const canCheck = !!file && dups.size === 0 && !ruleProblem && unchosenStatuses === 0 && online && write.canWrite;

  const fieldOpts = useMemo(() => fieldOptions(kind), [kind]);
  type ColRow = (typeof columns)[number] & { id: string };
  const matchColumns: TableColumn<ColRow>[] = [
    {
      key: 'header',
      header: 'File column',
      width: proportional(4, { minWidth: 200 }),
      renderCell: (c) => (
        <VStack gap={0.5}>
          <Text weight="semibold">{c.header}</Text>
          {c.samples.map((s, i) => (
            <Text key={i} type="supporting" color="secondary" maxLines={1}>
              {s}
            </Text>
          ))}
          {mapping[c.index] === 'full_name' ? (
            <Text type="supporting" color="secondary">
              We split on the last space: “Mary Ann Smith” → Mary Ann · Smith.
            </Text>
          ) : null}
          {c.neverImported ? (
            <Text type="supporting" color="secondary">
              {PASSCODE_COLUMN_MESSAGE}
            </Text>
          ) : null}
        </VStack>
      ),
    },
    {
      key: 'target',
      header: 'Import as',
      width: pixel(300),
      renderCell: (c) => {
        const dup = dups.get(c.index);
        return (
          <Selector
            label={`Import as ${c.header}`}
            isLabelHidden
            size="sm"
            hasSearch
            isDisabled={c.neverImported}
            value={mapping[c.index] ?? IGNORE}
            onChange={(v) => setMapping((m) => ({ ...m, [c.index]: v ?? IGNORE }))}
            options={fieldOpts}
            status={dup ? { type: 'error', message: `Already used by “${dup}”` } : undefined}
          />
        );
      },
    },
    {
      key: 'status',
      header: 'Status',
      width: pixel(140),
      renderCell: (c) => {
        const t = mapping[c.index] ?? IGNORE;
        if (c.neverImported) return <Badge variant="warning" label="Never imported" />;
        if (t === IGNORE) return <Badge label="Ignored" />;
        if (c.autoMatched && c.suggestedField === t) return <Badge variant="info" label="Auto-matched" />;
        return <Badge variant="success" label="Matched" />;
      },
    },
  ];

  const statusRows = (upload?.statusValues ?? []).map((v) => ({ ...v, id: v.key || '(empty)' }));
  const statusOpts = useMemo(() => statusOptions(statuses.data?.items ?? []), [statuses.data]);
  const statusColumns: TableColumn<(typeof statusRows)[number]>[] = [
    { key: 'value', header: 'Status in your file', width: proportional(2, { minWidth: 160 }), renderCell: (v) => <Text>{v.value || '(empty)'}</Text> },
    { key: 'rows', header: 'Rows', width: pixel(80), renderCell: (v) => <Text hasTabularNumbers>{n(v.rowCount, loc)}</Text> },
    {
      key: 'map',
      header: 'RepairOS status',
      width: pixel(300),
      renderCell: (v) => (
        <HStack gap={2} vAlign="center">
          <Selector
            label={`RepairOS status for ${v.value || '(empty)'}`}
            isLabelHidden
            size="sm"
            isDisabled={v.closedOnly}
            disabledMessage={v.closedOnly ? 'Only repairs still in the shop are imported.' : undefined}
            placeholder="Choose a status"
            value={effectiveStatusMap[v.key] ?? ''}
            onChange={(x) => setStatusMap((m) => ({ ...m, [v.key]: x ?? '' }))}
            options={statusOpts}
          />
          {!v.closedOnly && v.suggestedStatusId && statusMap[v.key] === v.suggestedStatusId ? <Badge variant="info" label="Suggested" /> : null}
        </HStack>
      ),
    },
  ];

  const importable = dryRun?.counts.importable ?? 0;
  const tnp = dryRun?.ticketNumberPreview ?? null;
  const confirmTitle = `Import ${countLabel(importable, kind === 'customers' ? 'customer' : 'open repair', loc)}?`;
  const confirmDescription =
    kind === 'customers'
      ? 'No messages are sent to customers. You can undo this import for 7 days, as long as nothing it created has been used.'
      : `${tnp ? `They get ticket numbers ${tnp.fromLabel} to ${tnp.toLabel}. ` : ''}No messages are sent to customers. You can undo for 7 days if nothing has changed on them and no new ticket was created after them.`;
  const offlineTip = online ? undefined : "You're offline";

  const footer = (back: (() => void) | null, primary: React.ReactNode) => (
    <Toolbar label="Import step actions" dividers={['top']} startContent={back ? <Button label="Back" variant="ghost" onClick={back} /> : undefined} endContent={primary} />
  );

  return (
    <>
      <title>{`${copy.title} · RepairOS`}</title>
      <VStack gap={5}>
        <Breadcrumbs>
          <BreadcrumbItem href={copy.crumbHref}>{copy.crumb}</BreadcrumbItem>
          <BreadcrumbItem isCurrent>Import</BreadcrumbItem>
        </Breadcrumbs>
        <HStack gap={4} hAlign="between" vAlign="end" wrap="wrap">
          <PageIntro
            title={copy.title}
            helpButton={false}
            description="Bring your customers across from your old system or a spreadsheet. Nothing is saved until you check the file and press Import."
          />
          <HStack gap={2} vAlign="center">
            <PageHelpButton />
            <Button label="Need help? Send us your export" variant="ghost" onClick={() => openSupport({ topic: 'IMPORT_HELP' })} />
          </HStack>
        </HStack>
        <Stepper
          activeStep={shownStep}
          label="Import steps"
          density="compact"
          onStepClick={(s) => {
            if (step <= 2 && s < step) setStep(s);
          }}
        >
          {STEPS.map((label, i) => (
            <Step key={label} step={i} label={label} />
          ))}
        </Stepper>

        {!write.canWrite && write.tooltip && step <= 2 ? (
          <Banner status="warning" title="This shop is read-only. Imports start again after you subscribe." />
        ) : null}
        {inProgress ? (
          <Banner
            status="info"
            title="An import is running"
            description={`Someone in your shop is importing ${running?.kind === 'tickets' ? 'open repairs' : 'customers'}. You can start another one when it finishes.`}
            endContent={inProgress.batchId ? <Button label="View it" size="sm" variant="ghost" href={`/settings/imports/${encodeURIComponent(inProgress.batchId)}`} /> : undefined}
          />
        ) : null}

        {step === 0 ? (
          <Section>
            <VStack gap={4}>
              {problem?.banner ? <Banner status={problem.banner.status} title={problem.banner.title} description={problem.banner.description} /> : null}
              <FileInput
                label="CSV file"
                mode="dropzone"
                accept=".csv,text/csv"
                maxSize={IMPORT_MAX_BYTES}
                value={file}
                onChange={(f) => choose(Array.isArray(f) ? (f[0] ?? null) : f)}
                description={copy.uploadDescription}
                placeholder="Drop a CSV file here or browse"
                isDisabled={!write.canWrite || readPreview.isPending}
                disabledMessage={!online ? "You're offline" : (write.tooltip ?? undefined)}
                status={problem?.field ?? undefined}
              />
              {readPreview.isPending ? <ProgressBar label={`Reading ${file?.name ?? 'the file'}…`} isIndeterminate /> : null}
              <HStack gap={3} vAlign="center" wrap="wrap">
                <Button
                  label="Download the template"
                  variant="secondary"
                  icon={<Icon icon={ArrowDownTrayIcon} size="sm" />}
                  onClick={() => void downloadFile(templatePath(kind), importTemplateFilename(kind)).catch(() => undefined)}
                />
                <Text type="supporting" color="secondary">
                  {`The template has example rows for ${countryLabel(shop.country)}. Keep the header row.`}
                </Text>
              </HStack>
              <Text type="supporting" color="secondary">
                <Link href={`/help/import-customers-and-devices?market=${shop.country}`} target="_blank" type="supporting">
                  What can I import from RepairDesk, RepairShopr or Square?
                </Link>
              </Text>
            </VStack>
          </Section>
        ) : null}

        {step === 1 && upload ? (
          <VStack gap={6}>
            {upload.encodingConverted ? (
              <Banner status="info" title="This file wasn't UTF-8. We converted it; check that names with accents look right below." />
            ) : null}
            {check.isError && !isApiRequestError(check.error) ? (
              <Banner status="error" title="The check failed" description="Check your connection and try again." />
            ) : check.isError ? (
              <Banner status="error" title="The check failed" description={errorMessage(check.error)} />
            ) : null}
            <Table aria-label="Match columns" data={columns.map((c) => ({ ...c, id: String(c.index) }))} idKey="id" columns={matchColumns} density="compact" />
            {ruleProblem ? (
              <Banner status="error" title={ruleProblem} />
            ) : serverProblems.length ? (
              <Banner status="error" title={serverProblems[0]!} description={serverProblems.length > 1 ? serverProblems.slice(1).join(' ') : undefined} />
            ) : null}

            {kind === 'customers' ? (
              <VStack gap={2}>
                <RadioList label="When a customer already exists" value={existingMode} onChange={(v) => setExistingMode(v as ImportExistingMode)}>
                  <RadioListItem value="SKIP" label="Skip the row" description="The customer in RepairOS stays exactly as it is. New devices on the row are still added." />
                  <RadioListItem value="FILL_EMPTY" label="Fill in empty fields only" description="Adds missing details, like an email, to the existing customer. Updates are not undone." />
                </RadioList>
                <Text type="supporting" color="secondary">
                  Customers are matched by phone, then email. Names alone never match.
                </Text>
              </VStack>
            ) : (
              <Section>
                <VStack gap={3}>
                  <Heading level={2}>Match your statuses</Heading>
                  <Text type="supporting" color="secondary">
                    Only repairs still in the shop are imported. Map finished statuses to Skip row.
                  </Text>
                  {statusRows.length ? (
                    <Table aria-label="Match your statuses" data={statusRows} idKey="id" columns={statusColumns} density="compact" />
                  ) : (
                    <Text color="secondary">No status column matched. Every repair starts in your first open status.</Text>
                  )}
                  {unchosenStatuses ? <Banner status="error" title={`Choose a status for ${countLabel(unchosenStatuses, 'value', loc)}`} /> : null}
                </VStack>
              </Section>
            )}
            <PreviewNotices notices={upload.notices} />
            {footer(
              () => setStep(0),
              <WriteButton
                label={check.isPending ? 'Checking…' : 'Check rows'}
                variant="primary"
                isLoading={check.isPending}
                isDisabled={!canCheck}
                tooltip={offlineTip}
                onClick={() => check.mutate()}
              />,
            )}
          </VStack>
        ) : null}

        {step === 2 && dryRun ? (
          <VStack gap={4}>
            <Totals preview={dryRun} />
            <Text>
              {kind === 'customers'
                ? `${countLabel(dryRun.rowCount, 'row', loc)}: ${n(importable, loc)} will be imported${dryRun.counts?.error ? `, ${n(dryRun.counts.error, loc)} ${dryRun.counts.error === 1 ? 'has an error and' : 'have errors and'} will be left out` : ''}.`
                : tnp
                  ? `${countLabel(importable, 'repair', loc)} will get ${importable === 1 ? `ticket number ${tnp.fromLabel}` : `ticket numbers ${tnp.fromLabel} to ${tnp.toLabel}`}.`
                  : `${countLabel(importable, 'repair', loc)} will be imported.`}
            </Text>
            {expired ? (
              <Banner
                status="warning"
                title="This check is more than 30 minutes old"
                description="Check the file again before importing."
                endContent={<Button label="Check again" variant="primary" size="sm" isLoading={check.isPending} onClick={() => check.mutate()} />}
              />
            ) : null}
            <Banner status="info" title="No messages are sent to customers by an import." />
            <DryRunRows key={dryRun.previewId} preview={dryRun} onExpired={() => setExpired(true)} />
            {footer(
              () => setStep(1),
              <WriteButton
                label={`Import ${countLabel(importable, 'row', loc)}`}
                variant="primary"
                isDisabled={!dryRun.canCommit || importable === 0 || expired || !online}
                tooltip={importable === 0 ? 'Nothing to import' : offlineTip}
                onClick={() => setConfirming(true)}
              />,
            )}
            <AlertDialog
              isOpen={confirming}
              onOpenChange={setConfirming}
              title={confirmTitle}
              description={confirmDescription}
              actionLabel="Import"
              actionVariant="primary"
              isActionLoading={commit.isPending}
              onAction={() => commit.mutate()}
            />
          </VStack>
        ) : null}

        {shownStep === 3 ? (
          batch.data ? (
            <ImportProgressCard batch={batch.data} />
          ) : batch.isError ? (
            <Banner status="error" title="Couldn't load the import" description={errorMessage(batch.error)} endContent={<Button label="Try again" size="sm" onClick={() => void batch.refetch()} />} />
          ) : (
            <ProgressBar label="Waiting to start…" isIndeterminate />
          )
        ) : null}

        {shownStep === 4 && batch.data ? <ImportDone batch={batch.data} headingRef={doneHeading} onImportAnother={reset} /> : null}
      </VStack>
      {leave}
    </>
  );
}

