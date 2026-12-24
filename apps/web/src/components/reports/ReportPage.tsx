'use client';

/*
 * Shared report anatomy (spec sprint6 §3, D1): breadcrumb, h1 + period line, Print / Export CSV, definition, one
 * filter bar (Period + report filters + Group by + Reset), notices, totals strip, the report body, footer. States:
 * first load skeleton after 200 ms, refetch dims the previous result (aria-busy, "Updating…"), first-use vs
 * no-results empty, REPORT_TIMEOUT / load error with request id, 403 NoAccess. Print: §5 through globals.css.
 */

import { Banner } from '@astryxdesign/core/Banner';
import { BreadcrumbItem, Breadcrumbs } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { DropdownMenu, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { InfoTip } from '@astryxdesign/core/InfoTip';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { Toolbar } from '@astryxdesign/core/Toolbar';
import { VStack } from '@astryxdesign/core/VStack';
import { ArrowDownTrayIcon, PrinterIcon } from '@heroicons/react/24/outline';
import {
  REPORTS,
  REPORT_PRESET_LABELS,
  REPORT_PERIOD_OPTIONS,
  REPORT_MAX_RANGE_DAYS,
  reportCsvFileName,
  weekStartsOn,
  type ReportKey,
  type ReportMeta,
  type ReportPreset,
} from '@repairos/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DateRangeFilter } from '@/components/DateRangeFilter';
import { NoAccess, PageEmpty, PageLoadError, RowsSkeleton, useDelayedFlag } from '@/components/PageStates';
import { ShortcutHint } from '@/components/ui/ShortcutHint';
import { isApiRequestError } from '@/lib/api';
import { errorCode } from '@/lib/errors';
import { useOnline } from '@/lib/online';
import { can } from '@/lib/permissions';
import {
  GROUP_BY_OPTIONS,
  formatRange,
  hasExtraFilters,
  longerPreset,
  parseReportUrl,
  reportApiSearch,
  reportUrlSearch,
  withDates,
  withFilter,
  withPreset,
  type ReportUrlState,
} from '@/lib/report-query';
import { CsvTruncatedError, downloadReportCsv, exportPath, retryAtText, useReport, type ReportResponse } from '@/lib/reports-api';
import { useSession } from '@/lib/shop-context';
import { formatDateTime, todayInZone } from '@/lib/timezone';

// ---------- URL state ----------

export interface ReportState {
  state: ReportUrlState;
  today: string;
  ws: 0 | 1;
  /** Pushes history (Back undoes a filter change). */
  update: (next: ReportUrlState) => void;
  /** null while the range is invalid (no request). */
  apiSearch: string | null;
}

export function useReportState(key: ReportKey): ReportState {
  const { shop } = useSession();
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const today = todayInZone(shop.timezone);
  const ws = weekStartsOn(shop.country);
  const search = params.toString();
  const state = useMemo(() => parseReportUrl(key, new URLSearchParams(search), today, ws), [key, search, today, ws]);
  useEffect(() => {
    if (state.needsRewrite) router.replace(`${pathname}?${reportUrlSearch(state)}`, { scroll: false });
  }, [state, router, pathname]);
  const update = useCallback((next: ReportUrlState) => router.push(`${pathname}?${reportUrlSearch(next)}`, { scroll: false }), [router, pathname]);
  return { state, today, ws, update, apiSearch: state.rangeError ? null : reportApiSearch(state) };
}

// ---------- Period ----------

export function PeriodFilter({ rs }: { rs: ReportState }) {
  const { state, update, today, ws } = rs;
  const err =
    state.rangeError === 'REPORT_RANGE_TOO_LONG'
      ? 'Pick up to one year.'
      : state.rangeError === 'INVALID_DATE_RANGE'
        ? 'The end date is before the start date.'
        : undefined;
  return (
    <HStack gap={2} vAlign="end" wrap="wrap">
      <Selector
        label="Period"
        size="md"
        width={180}
        value={state.preset}
        onChange={(v) => {
          if (!v || v === 'custom') return;
          update(withPreset(state, v as ReportPreset, today, ws));
        }}
        options={REPORT_PERIOD_OPTIONS.map((p) => ({ value: p, label: REPORT_PRESET_LABELS[p] }))}
        data-report-first-filter=""
      />
      <DateRangeFilter
        label="Dates"
        value={{ from: state.from, to: state.to }}
        onChange={(r) => update(withDates(state, r.from, r.to))}
        presets={[]}
        maxDays={REPORT_MAX_RANGE_DAYS}
        weekStartsOn={ws}
        error={err}
      />
    </HStack>
  );
}

/** Group by control (Day / Week / Month, "None" where offered). */
export function GroupByFilter({ rs, reportKey }: { rs: ReportState; reportKey: ReportKey }) {
  const opts = GROUP_BY_OPTIONS[reportKey];
  if (!opts) return null;
  const value = rs.state.groupBy ?? 'none';
  const labels = { none: 'None', day: 'Day', week: 'Week', month: 'Month' } as const;
  return (
    <VStack gap={1}>
      <Text type="label" color="secondary">
        Group by
      </Text>
      <SegmentedControl label="Group by" size="sm" value={value} onChange={(v) => rs.update(withFilter(rs.state, 'groupBy', v === 'none' && opts[0] === 'none' ? null : v))}>
        {opts.map((o) => (
          <SegmentedControlItem key={o} value={o} label={labels[o]} />
        ))}
      </SegmentedControl>
    </VStack>
  );
}

/** A Selector filter bound to one URL param ("" = the "all" option). */
export function ParamSelector({
  rs,
  param,
  label,
  allLabel,
  options,
  hasSearch,
  width = 200,
}: {
  rs: ReportState;
  param: string;
  label: string;
  allLabel: string;
  options: { value: string; label: string }[];
  hasSearch?: boolean;
  width?: number;
}) {
  return (
    <Selector
      label={label}
      width={width}
      hasSearch={hasSearch}
      value={rs.state.filters[param] ?? ''}
      onChange={(v) => rs.update(withFilter(rs.state, param, v || null))}
      options={[{ value: '', label: allLabel }, ...options]}
    />
  );
}

/** A SegmentedControl filter bound to one URL param (first option = absent). */
export function ParamSegments({ rs, param, label, options }: { rs: ReportState; param: string; label: string; options: { value: string; label: string }[] }) {
  return (
    <VStack gap={1}>
      <Text type="label" color="secondary">
        {label}
      </Text>
      <SegmentedControl label={label} size="sm" value={rs.state.filters[param] ?? options[0]!.value} onChange={(v) => rs.update(withFilter(rs.state, param, v === options[0]!.value ? null : v))}>
        {options.map((o) => (
          <SegmentedControlItem key={o.value} value={o.value} label={o.label} />
        ))}
      </SegmentedControl>
    </VStack>
  );
}

// ---------- Totals ----------

export interface TotalItem {
  label: string;
  value: ReactNode;
  note?: ReactNode;
}

export function ReportTotals({ items }: { items: readonly TotalItem[] }) {
  return (
    <Grid columns={{ minWidth: 160, max: 6 }} gap={4} data-report-totals="">
      {items.map((t) => (
        <Card key={t.label} variant="muted" padding={4}>
          <VStack gap={1}>
            <Text type="supporting" color="secondary">
              {t.label}
            </Text>
            <Text type="large" weight="semibold" hasTabularNumbers>
              {t.value}
            </Text>
            {t.note ? (
              <Text type="supporting" color="secondary">
                {t.note}
              </Text>
            ) : null}
          </VStack>
        </Card>
      ))}
    </Grid>
  );
}

export function TotalsSkeleton() {
  return (
    <Grid columns={{ minWidth: 160, max: 6 }} gap={4}>
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} index={i} height={88} />
      ))}
    </Grid>
  );
}

// ---------- Export ----------

type ExportProblem = { kind: 'too-large' | 'rate' | 'timeout' | 'truncated'; retryAt?: string | null } | null;

function useExport(reportKey: ReportKey, rs: ReportState, onLast30: () => void) {
  const { shop } = useSession();
  const showToast = useToast();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ExportProblem>(null);
  const inFlight = useRef(false);
  const run = (detail = false) => {
    if (inFlight.current || rs.apiSearch === null) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    const s = rs.state;
    const from = s.snapshot ? rs.today : s.from;
    const to = s.snapshot ? rs.today : s.to;
    const name = reportCsvFileName(detail ? 'invoice-lines' : reportKey, from, to);
    downloadReportCsv(exportPath(reportKey, rs.apiSearch, detail), name)
      .then((saved) => showToast({ body: `Downloaded ${saved}` }))
      .catch((err) => {
        if (err instanceof CsvTruncatedError) return setProblem({ kind: 'truncated' });
        const code = errorCode(err);
        const status = isApiRequestError(err) ? err.status : 0;
        if (code === 'EXPORT_TOO_LARGE' || status === 422 || status === 413) return setProblem({ kind: 'too-large' });
        if (code === 'RATE_LIMITED' || status === 429)
          return setProblem({ kind: 'rate', retryAt: retryAtText(isApiRequestError(err) ? err.retryAfterSeconds : null, shop.locale, shop.timezone) });
        if (code === 'REPORT_TIMEOUT' || status === 503) return setProblem({ kind: 'timeout' });
        showToast({ body: 'Export failed. Check your connection and try again.', type: 'error' });
      })
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
  };
  const banner = problem ? <ExportProblemBanner problem={problem} onDismiss={() => setProblem(null)} onLast30={onLast30} /> : null;
  return { run, busy, banner };
}

function ExportProblemBanner({ problem, onDismiss, onLast30 }: { problem: NonNullable<ExportProblem>; onDismiss: () => void; onLast30: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[data-banner-title], h2, h3, strong')?.focus?.();
    ref.current?.focus();
  }, [problem]);
  const copy = {
    'too-large': { status: 'warning' as const, title: 'This export is too large', description: 'It has more than 100,000 rows. Pick a shorter period.' },
    rate: {
      status: 'warning' as const,
      title: "You've exported a lot this hour",
      description: `You can export 30 reports an hour. Try again ${problem.retryAt ? `after ${problem.retryAt}` : 'in a few minutes'}.`,
    },
    timeout: { status: 'error' as const, title: 'The export took too long', description: 'Pick a shorter period.' },
    truncated: { status: 'error' as const, title: 'The export stopped before the end', description: 'The file may be incomplete. Try again, or pick a shorter period.' },
  }[problem.kind];
  return (
    <VStack ref={ref} tabIndex={-1} aria-live="polite">
      <Banner
        status={copy.status}
        title={copy.title}
        description={copy.description}
        isDismissable
        onDismiss={onDismiss}
        endContent={problem.kind === 'too-large' ? <Button label="Last 30 days" size="sm" variant="secondary" onClick={onLast30} /> : undefined}
      />
    </VStack>
  );
}

// ---------- Page ----------

export interface ReportPageProps<K extends ReportKey> {
  reportKey: K;
  rs: ReportState;
  /** Report filters after Period (Selectors / SegmentedControls). */
  filters?: ReactNode;
  /** Definition InfoTip text (the counting rule that matters most). */
  infoTip?: string;
  /** Definition line override (else `meta.definition`). */
  definition?: (data: ReportResponse<K>) => string;
  totals?: (data: ReportResponse<K>) => TotalItem[];
  /** Under the totals ("Average sale $86.40 · 214 invoices"). */
  totalsNote?: (data: ReportResponse<K>) => ReactNode;
  notices?: (data: ReportResponse<K>) => ReactNode;
  body: (data: ReportResponse<K>, ctx: { caption: string; setColumnCount: (n: number) => void }) => ReactNode;
  isEmpty: (data: ReportResponse<K>) => boolean;
  empty: { title: string; description?: string; noResultsTitle?: string; firstUseAction?: { label: string; href: string } | null; tone?: 'success' };
  /** Sales summary: Export CSV is a menu with the invoice-lines detail export. */
  hasDetailExport?: boolean;
  headerExtra?: ReactNode;
  footer?: (data: ReportResponse<K>) => ReactNode;
}

function filtersInWords(meta: ReportMeta): string {
  const f = Object.entries(meta.filters).filter(([k]) => !['from', 'to', 'preset', 'cursor'].includes(k));
  return f.length ? f.map(([k, v]) => `${k}: ${String(v)}`).join(' · ') : 'All';
}

export function ReportPage<K extends ReportKey>(props: ReportPageProps<K>) {
  const { reportKey, rs } = props;
  const { me, shop } = useSession();
  const info = REPORTS[reportKey];
  const canExport = can(me.permissions, 'reports.export');
  const online = useOnline();
  const query = useReport(reportKey, rs.apiSearch);
  const data = query.data as ReportResponse<K> | undefined;
  const showSkeleton = useDelayedFlag(query.isPending && rs.apiSearch !== null);
  const [columnCount, setColumnCount] = useState(6);
  const isFetchingNew = query.isFetching && query.isPlaceholderData;
  const last30 = () => rs.update(withPreset(rs.state, 'last_30_days', rs.today, rs.ws));
  const exp = useExport(reportKey, rs, last30);
  const filtersRef = useRef<HTMLDivElement>(null);

  const print = () => window.print();
  useHotkeys([
    { keys: 'f', onPress: () => filtersRef.current?.querySelector<HTMLElement>('button, input')?.focus() },
    { keys: 'p', onPress: print },
    { keys: 'e', onPress: () => exp.run(), isDisabled: !canExport || props.hasDetailExport },
  ]);

  if (!can(me.permissions, 'reports.view')) return <NoAccess />;
  if (query.isError && isApiRequestError(query.error) && query.error.status === 403) return <NoAccess />;

  const range = rs.state.snapshot ? null : formatRange(rs.state.from, rs.state.to, shop.locale);
  const periodLine = rs.state.snapshot
    ? `As of now, ${data ? formatDateTime(data.meta.generatedAt, shop) : '…'}`
    : `${rs.state.preset !== 'custom' ? `${REPORT_PRESET_LABELS[rs.state.preset]}: ` : ''}${range} · ${shop.timezone}`;
  const caption = `${info.title}, ${range ?? 'as of now'}`;
  const extra = hasExtraFilters(rs.state);
  const reset = () =>
    rs.update({ ...rs.state, filters: Object.fromEntries(Object.entries(rs.state.filters).filter(([k]) => k === 'groupBy' && reportKey !== 'payments' && reportKey !== 'tax')) });
  const paper = shop.country === 'US' ? 'letter' : 'a4';
  const orientation = columnCount > 7 ? 'landscape' : 'portrait';

  const exportButton = canExport ? (
    props.hasDetailExport ? (
      <DropdownMenu
        button={{ label: exp.busy ? 'Preparing CSV…' : 'Export CSV', variant: 'secondary', icon: <Icon icon={ArrowDownTrayIcon} size="sm" />, isDisabled: !online || rs.apiSearch === null }}
        alignment="end"
        menuWidth={320}
      >
        <DropdownMenuItem label="This report" description="Rows as on screen, with every column." onClick={() => exp.run(false)} />
        <DropdownMenuItem label="Invoice lines (detail)" description="One row per invoice line and credit-note line. What accountants usually ask for." onClick={() => exp.run(true)} />
      </DropdownMenu>
    ) : (
      <Button
        label={exp.busy ? 'Preparing CSV…' : 'Export CSV'}
        variant="secondary"
        icon={<Icon icon={ArrowDownTrayIcon} size="sm" />}
        isLoading={exp.busy}
        isDisabled={!online || rs.apiSearch === null}
        tooltip={!online ? "You're offline" : rs.apiSearch === null ? 'Pick up to one year.' : undefined}
        onClick={() => exp.run()}
      />
    )
  ) : null;

  let content: ReactNode;
  if (rs.apiSearch === null) {
    content = data ? null : <Text color="secondary">Pick a period of up to one year to see this report.</Text>;
  }
  if (query.isError && !data) {
    const timeout = errorCode(query.error) === 'REPORT_TIMEOUT';
    content = (
      <PageLoadError
        error={query.error}
        onRetry={() => void query.refetch()}
        title={timeout ? 'This report took too long' : undefined}
        description={timeout ? 'Pick a shorter period.' : undefined}
        extraActions={timeout ? <Button label="Last 30 days" variant="secondary" onClick={last30} /> : undefined}
      />
    );
  } else if (!data) {
    content = showSkeleton ? (
      <VStack gap={6}>
        <TotalsSkeleton />
        <RowsSkeleton rows={8} label={`Loading ${info.title}`} />
      </VStack>
    ) : content ?? null;
  } else if (props.isEmpty(data)) {
    content = extra ? (
      <PageEmpty kind="no-results" title={props.empty.noResultsTitle ?? props.empty.title} action={{ label: 'Reset filters', onClick: reset }} />
    ) : (
      <PageEmpty
        kind="first-use"
        title={props.empty.title}
        description={props.empty.description}
        action={
          props.empty.firstUseAction !== undefined
            ? props.empty.firstUseAction
            : rs.state.snapshot
              ? null
              : { label: 'Try a longer period', variant: 'ghost', onClick: () => rs.update(withPreset(rs.state, longerPreset(rs.state), rs.today, rs.ws)) }
        }
      />
    );
  } else {
    content = (
      <VStack gap={6}>
        {props.totals ? <ReportTotals items={props.totals(data)} /> : null}
        {props.totalsNote ? props.totalsNote(data) : null}
        {props.body(data, { caption, setColumnCount })}
      </VStack>
    );
  }

  return (
    <VStack gap={5} data-report-root="" data-paper={paper} data-orientation={orientation}>
      <title>{`${info.title} · RepairOS`}</title>
      <VStack data-print-hide="">
        <Breadcrumbs>
          <BreadcrumbItem href="/reports">Reports</BreadcrumbItem>
          <BreadcrumbItem isCurrent>{info.title}</BreadcrumbItem>
        </Breadcrumbs>
      </VStack>
      {/* Print-only header (PV1): shop name is styled text, not a second h1. */}
      <VStack gap={1} data-print-only="">
        <Text type="display-3">{shop.name}</Text>
        <Text>{`${info.title} · ${range ?? 'As of now'}, ${shop.timezone}`}</Text>
        {data ? (
          <>
            <Text type="supporting">{`Filters: ${filtersInWords(data.meta)}`}</Text>
            <Text type="supporting">{`Generated ${formatDateTime(data.meta.generatedAt, shop)} by ${data.meta.generatedBy}`}</Text>
          </>
        ) : null}
      </VStack>
      <HStack gap={4} hAlign="between" vAlign="start" wrap="wrap">
        <VStack gap={1}>
          <Heading level={1}>{info.title}</Heading>
          <Text color="secondary">{periodLine}</Text>
        </VStack>
        <HStack gap={2} vAlign="center" wrap="wrap" data-print-hide="">
          {query.isFetching && data ? <Spinner size="sm" label="Updating…" /> : null}
          {props.headerExtra}
          <ShortcutHint keys="p" label="Print" />
          <Button label="Print" variant="secondary" icon={<Icon icon={PrinterIcon} size="sm" />} onClick={print} />
          {exportButton ? (
            <>
              {props.hasDetailExport ? null : <ShortcutHint keys="e" label="Export CSV" />}
              {exportButton}
            </>
          ) : null}
        </HStack>
      </HStack>
      <HStack gap={1} vAlign="center">
        <Text type="supporting" color="secondary">
          {data && !props.definition ? data.meta.definition : data && props.definition ? props.definition(data) : info.definition}
        </Text>
        {props.infoTip ? <InfoTip label="How this is counted" content={props.infoTip} size="sm" /> : null}
      </HStack>
      <VStack ref={filtersRef} data-print-hide="">
        <Toolbar
          label="Report filters"
          startContent={
            <HStack gap={3} vAlign="end" wrap="wrap">
              {rs.state.snapshot ? null : <PeriodFilter rs={rs} />}
              {props.filters}
              <GroupByFilter rs={rs} reportKey={reportKey} />
              {extra ? <Button label="Reset filters" variant="ghost" onClick={reset} /> : null}
            </HStack>
          }
        />
      </VStack>
      {exp.banner}
      {data && props.notices ? props.notices(data) : null}
      <VStack gap={6} aria-busy={isFetchingNew ? 'true' : undefined}>
        {content}
      </VStack>
      {data ? (
        <Text type="supporting" color="secondary">
          {`Generated ${formatDateTime(data.meta.generatedAt, shop)} · amounts in ${data.meta.currency}`}
          {props.footer ? <> · {props.footer(data)}</> : null}
        </Text>
      ) : null}
    </VStack>
  );
}

export { withFilter, withPreset };
