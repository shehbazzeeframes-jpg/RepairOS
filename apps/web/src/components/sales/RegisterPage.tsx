'use client';

/* Register page (spec sprint5 §4.4), ZReportView (§4.7) and the session page (§4.8). */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { BreadcrumbItem, Breadcrumbs } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Selector } from '@astryxdesign/core/Selector';
import { Table, pixel, proportional } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { useToast } from '@astryxdesign/core/Toast';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { VStack } from '@astryxdesign/core/VStack';
import { BanknotesIcon, ChatBubbleLeftIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline';
import type { RegisterSessionDto, ZReportSummary } from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { errorMessage } from '@/lib/errors';
import { addSessionNote } from '@/lib/sales-api';
import { durationText, negMoney, overShortText } from '@/lib/sales-display';
import { useInvalidateMoney, useRegisterSession, useRegisterSessions } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { formatDateTime, formatShortDate, formatTime } from '@/lib/timezone';
import { SessionStatus } from './Badges';
import { CashMovementDialog, CloseRegisterDialog, OpenRegisterDialog } from './RegisterDialogs';
import { useSalesRegister } from './SalesFrame';
import { WriteButton } from '@/components/billing/BillingBanner';

// ---------- ZReportView (§4.7) ----------

export function ZReportView({ report, session }: { report: ZReportSummary; session: Pick<RegisterSessionDto, 'register' | 'number' | 'openedAt' | 'openedByName' | 'closedAt' | 'closedByName'> }) {
  const { shop } = useSession();
  const money = useMoney();
  const d = report.drawer;
  return (
    <VStack gap={5}>
      <VStack gap={2} as="section" aria-label="Session">
        <Heading level={3}>Session</Heading>
        <MetadataList label={{ position: 'start', width: 200 }}>
          <MetadataListItem label="Register">{session.register.name}</MetadataListItem>
          <MetadataListItem label="Session">{`#${session.number}`}</MetadataListItem>
          <MetadataListItem label="Opened">{`${formatDateTime(session.openedAt, shop)} · ${session.openedByName}`}</MetadataListItem>
          {session.closedAt ? <MetadataListItem label="Closed">{`${formatDateTime(session.closedAt, shop)} · ${session.closedByName ?? ''}`}</MetadataListItem> : null}
          <MetadataListItem label="Duration">{durationText(session.openedAt, session.closedAt)}</MetadataListItem>
        </MetadataList>
      </VStack>
      <VStack gap={2} as="section" aria-label="Sales">
        <Heading level={3}>Sales</Heading>
        <MetadataList label={{ position: 'start', width: 200 }}>
          <MetadataListItem label="Invoices issued">{`${report.sales.invoices.count} · ${money(report.sales.invoices.totalMinor)}`}</MetadataListItem>
          <MetadataListItem label="Voids">{`${report.sales.voids.count} · ${money(report.sales.voids.totalMinor)}`}</MetadataListItem>
          <MetadataListItem label="Refunds">{`${report.sales.refunds.count} · ${money(report.sales.refunds.totalMinor)}`}</MetadataListItem>
          <MetadataListItem label="Net sales">
            <Text weight="semibold" hasTabularNumbers>
              {money(report.sales.netSalesMinor)}
            </Text>
          </MetadataListItem>
          <MetadataListItem label="Discounts given">{money(report.sales.discountsMinor)}</MetadataListItem>
          <MetadataListItem label="Deposits taken">{money(report.sales.depositsTakenMinor)}</MetadataListItem>
          <MetadataListItem label="Deposits returned">{money(report.sales.depositsReturnedMinor)}</MetadataListItem>
        </MetadataList>
        {report.sales.taxRows.length ? (
          <Table
            aria-label="Tax"
            density="compact"
            idKey="key"
            data={report.sales.taxRows.map((t) => ({ ...t, key: `${t.name}-${t.rateMilliPct}` }))}
            columns={[
              { key: 'rate', header: 'Rate', width: proportional(1), renderCell: (t) => <Text>{`${t.name} ${t.rateMilliPct / 1000} %`}</Text> },
              { key: 'net', header: 'Net', width: pixel(140), renderCell: (t) => <Text hasTabularNumbers>{money(t.netMinor)}</Text> },
              { key: 'tax', header: 'Tax', width: pixel(140), renderCell: (t) => <Text hasTabularNumbers>{money(t.taxMinor)}</Text> },
            ]}
          />
        ) : null}
      </VStack>
      <VStack gap={2} as="section" aria-label="Tenders">
        <Heading level={3}>Tenders</Heading>
        <Table
          aria-label="Tenders"
          density="compact"
          idKey="key"
          data={report.tenders.map((t) => ({ ...t, key: `${t.method}-${t.otherMethodId ?? ''}` }))}
          columns={[
            { key: 'method', header: 'Method', width: proportional(1), renderCell: (t) => <Text>{t.label}</Text> },
            { key: 'taken', header: 'Taken', width: pixel(120), renderCell: (t) => <Text hasTabularNumbers>{money(t.takenMinor)}</Text> },
            { key: 'refunded', header: 'Refunded', width: pixel(120), renderCell: (t) => <Text hasTabularNumbers>{money(t.refundedMinor)}</Text> },
            { key: 'net', header: 'Net', width: pixel(120), renderCell: (t) => <Text weight="semibold" hasTabularNumbers>{money(t.netMinor)}</Text> },
          ]}
        />
        {report.card.terminalTotalMinor !== null ? (
          <Text hasTabularNumbers>{`Terminal ${money(report.card.terminalTotalMinor)} · recorded ${money(report.card.recordedMinor)} · difference ${overShortText(report.card.differenceMinor ?? 0, money).replace(/ (over|short)$/, '')}`}</Text>
        ) : null}
      </VStack>
      <VStack gap={2} as="section" aria-label="Cash drawer">
        <Heading level={3}>Cash drawer</Heading>
        <MetadataList label={{ position: 'start', width: 200 }}>
          <MetadataListItem label="Opening float">
            {`${money(d.openingFloatMinor)}${d.openingVarianceMinor ? ` (${overShortText(d.openingVarianceMinor, money).replace(/ (over|short)$/, '')} vs last close)` : ''}`}
          </MetadataListItem>
          <MetadataListItem label="Cash sales">{money(d.cashSalesMinor)}</MetadataListItem>
          <MetadataListItem label="Cash deposits">{money(d.cashDepositsMinor)}</MetadataListItem>
          <MetadataListItem label="Cash refunds">{negMoney(d.cashRefundsMinor, money)}</MetadataListItem>
          {d.cashRoundingMinor ? <MetadataListItem label="Cash rounding">{overShortText(d.cashRoundingMinor, money).replace(/ (over|short)$/, '')}</MetadataListItem> : null}
          {d.payIns.map((p, i) => (
            <MetadataListItem key={`in-${i}`} label="Pay in">{`${p.reason} · ${money(p.amountMinor)}`}</MetadataListItem>
          ))}
          {d.payOuts.map((p, i) => (
            <MetadataListItem key={`out-${i}`} label="Pay out">{`${p.reason} · ${negMoney(p.amountMinor, money)}`}</MetadataListItem>
          ))}
          <MetadataListItem label="Expected">
            <Text weight="semibold" hasTabularNumbers>
              {money(d.expectedMinor)}
            </Text>
          </MetadataListItem>
          {d.countedMinor !== null ? <MetadataListItem label="Counted">{money(d.countedMinor)}</MetadataListItem> : null}
          {d.overShortMinor !== null ? <MetadataListItem label="Over / short">{overShortText(d.overShortMinor, money)}</MetadataListItem> : null}
          {d.leftInDrawerMinor !== null ? <MetadataListItem label="Left in drawer">{money(d.leftInDrawerMinor)}</MetadataListItem> : null}
          {d.removedMinor !== null ? <MetadataListItem label="Removed">{money(d.removedMinor)}</MetadataListItem> : null}
        </MetadataList>
      </VStack>
      <VStack gap={2} as="section" aria-label="Owed">
        <Heading level={3}>Owed</Heading>
        <Text>{`Invoices with a balance due: ${report.owed.count} · ${money(report.owed.totalMinor)}`}</Text>
      </VStack>
    </VStack>
  );
}

// ---------- Register page (§4.4) ----------

/** `sessionId` is kept from when the dialog opened: the close result stays up after the session list refreshes. */
type Dlg = { kind: 'open' | 'in' | 'out' | 'close'; registerId: string; sessionId?: string } | null;

export function RegisterPage() {
  const can = useCan();
  const reg = useSalesRegister();
  const owner = can('reports.view');
  const [dialog, setDialog] = useState<Dlg>(null);
  const [registerFilter, setRegisterFilter] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const q = new URLSearchParams({ limit: '25', ...(registerFilter ? { registerId: registerFilter } : {}), ...(cursor ? { cursor } : {}) });
  const history = useRegisterSessions(owner ? q.toString() : 'mine=true&limit=10', owner || can('register.operate'));
  const cards = owner ? reg.active : reg.register ? [reg.register] : [];
  const dReg = dialog ? reg.all.find((r) => r.id === dialog.registerId) : undefined;

  if (reg.isLoading) return <RowsSkeleton rows={6} />;
  if (reg.error) return <LoadError error={reg.error} onRetry={() => void reg.refetch()} />;

  return (
    <VStack gap={6}>
      {cards.length === 0 ? (
        <EmptyState headingLevel={2} icon={<Icon icon={BanknotesIcon} size="lg" color="secondary" />} title="No register yet" description="Add one in Settings → Sales & registers." />
      ) : (
        <VStack gap={4}>
          {cards.map((r) => (
            <CurrentSessionCard
              key={r.id}
              registerId={r.id}
              name={r.name}
              sessionId={r.openSession?.id ?? null}
              session={r.openSession}
              onAction={(kind) => setDialog({ kind, registerId: r.id, sessionId: r.openSession?.id })}
            />
          ))}
        </VStack>
      )}

      <VStack gap={3} as="section" aria-label={owner ? 'Sessions' : 'Sessions I closed'}>
        <Heading level={2}>{owner ? 'Sessions' : 'Sessions I closed'}</Heading>
        {owner ? (
          <HStack gap={3} wrap="wrap">
            <Selector
              label="Register"
              size="sm"
              value={registerFilter}
              onChange={(v) => (setRegisterFilter(v ?? ''), setCursor(null))}
              options={[{ value: '', label: 'All registers' }, ...reg.all.map((r) => ({ value: r.id, label: r.archivedAt ? `${r.name} (archived)` : r.name }))]}
            />
          </HStack>
        ) : null}
        {history.isPending ? (
          <RowsSkeleton rows={5} />
        ) : history.isError ? (
          <LoadError error={history.error} onRetry={() => void history.refetch()} />
        ) : history.data.items.length === 0 ? (
          <Text color="secondary">{owner ? 'No register sessions yet. Open the register to start taking payments.' : "You haven't closed a register yet."}</Text>
        ) : (
          <SessionTable items={history.data.items} owner={owner} />
        )}
        {owner && history.data?.nextCursor ? (
          <HStack>
            <Button label="Older sessions" variant="secondary" size="sm" onClick={() => setCursor(history.data!.nextCursor)} />
          </HStack>
        ) : null}
      </VStack>

      {dialog && dReg ? (
        dialog.kind === 'open' ? (
          <OpenRegisterDialog register={dReg} onClose={() => setDialog(null)} />
        ) : dialog.kind === 'close' && dialog.sessionId ? (
          <CloseRegisterDialog register={dReg} sessionId={dialog.sessionId} onClose={() => setDialog(null)} onOpenNew={() => setDialog({ kind: 'open', registerId: dReg.id })} />
        ) : dReg.openSession ? (
          dialog.kind === 'close' ? null : (
            <CashMovementDialog kind={dialog.kind === 'in' ? 'PAY_IN' : 'PAY_OUT'} register={dReg} sessionId={dReg.openSession.id} onClose={() => setDialog(null)} />
          )
        ) : null
      ) : null}
    </VStack>
  );
}

function CurrentSessionCard({
  name,
  sessionId,
  session,
  onAction,
}: {
  registerId: string;
  name: string;
  sessionId: string | null;
  session: { id: string; number: number; openedAt: string; openedByName: string; isStale: boolean } | null;
  onAction: (k: 'open' | 'in' | 'out' | 'close') => void;
}) {
  const { shop } = useSession();
  const money = useMoney();
  const can = useCan();
  const detail = useRegisterSession(sessionId);
  const full = detail.data?.view === 'full' ? detail.data : null;
  const operate = can('register.operate');
  return (
    <Card padding={5}>
      <VStack gap={4}>
        <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
          <VStack gap={1}>
            <Heading level={2}>{name}</Heading>
            <SessionStatus session={session} />
            {session ? (
              <Text type="supporting" color="secondary">{`Session #${session.number} · opened by ${session.openedByName} at ${formatTime(session.openedAt, shop)}`}</Text>
            ) : null}
          </VStack>
          {operate ? (
            session ? (
              <HStack gap={2}>
                <WriteButton label="Pay in" size="sm" variant="secondary" onClick={() => onAction('in')} />
                <WriteButton label="Pay out" size="sm" variant="secondary" onClick={() => onAction('out')} />
                <WriteButton action="register_close" label="Close register" size="sm" variant="primary" onClick={() => onAction('close')} />
              </HStack>
            ) : (
              <WriteButton label="Open register" size="sm" variant="primary" onClick={() => onAction('open')} />
            )
          ) : null}
        </HStack>
        {full ? (
          <VStack gap={3}>
            <Text type="large" weight="semibold" hasTabularNumbers>{`Expected cash ${money(full.expectedCashMinor)}`}</Text>
            <Collapsible trigger="X-report" defaultIsOpen={false}>
              <ZReportView report={full.report} session={full} />
            </Collapsible>
            <HStack>
              <Link href={`/print/register-sessions/${full.id}?live=1&format=THERMAL_80`} target="_blank">
                Print X-report
              </Link>
            </HStack>
          </VStack>
        ) : detail.data?.view === 'operator' ? (
          <MetadataList>
            <MetadataListItem label="My activity">
              {[`Payments I took: ${detail.data.myActivity.count}`, ...detail.data.myActivity.byMethod.map((m) => `${m.label} ${money(m.netMinor)}`)].join(' · ')}
            </MetadataListItem>
          </MetadataList>
        ) : null}
      </VStack>
    </Card>
  );
}

function SessionTable({ items, owner }: { items: NonNullable<ReturnType<typeof useRegisterSessions>['data']>['items']; owner: boolean }) {
  const { shop } = useSession();
  const money = useMoney();
  if (!owner) {
    return (
      <List hasDividers aria-label="Sessions I closed">
        {items.map((s) => (
          <ListItem key={s.id} label={`${s.register.name} · Session #${s.number}`} description={s.closedAt ? `Closed ${formatShortDate(s.closedAt, shop)} ${formatTime(s.closedAt, shop)}` : 'Open'} href={`/sales/register/sessions/${s.id}`} />
        ))}
      </List>
    );
  }
  return (
    <Table
      aria-label="Register sessions"
      density="compact"
      idKey="id"
      data={items}
      columns={[
        { key: 'session', header: 'Session', width: pixel(96), renderCell: (s) => <Link href={`/sales/register/sessions/${s.id}`}>{`#${s.number}`}</Link> },
        { key: 'register', header: 'Register', width: proportional(1), renderCell: (s) => <Text>{s.register.archived ? `${s.register.name} (archived)` : s.register.name}</Text> },
        { key: 'opened', header: 'Opened', width: proportional(1), renderCell: (s) => <Text>{`${formatShortDate(s.openedAt, shop)} ${formatTime(s.openedAt, shop)} · ${s.openedByName}`}</Text> },
        {
          key: 'closed',
          header: 'Closed',
          width: proportional(1),
          renderCell: (s) => <Text>{s.closedAt ? `${formatShortDate(s.closedAt, shop)} ${formatTime(s.closedAt, shop)} · ${s.closedByName ?? ''}` : 'Open'}</Text>,
        },
        { key: 'expected', header: 'Expected', width: pixel(112), renderCell: (s) => <Text hasTabularNumbers>{s.expectedCashMinor != null ? money(s.expectedCashMinor) : '—'}</Text> },
        { key: 'counted', header: 'Counted', width: pixel(112), renderCell: (s) => <Text hasTabularNumbers>{s.countedCashMinor != null ? money(s.countedCashMinor) : '—'}</Text> },
        {
          key: 'os',
          header: 'Over / short',
          width: pixel(140),
          renderCell: (s) =>
            s.overShortMinor == null ? (
              <Text>—</Text>
            ) : s.beyondThreshold ? (
              <Badge variant="warning" label={overShortText(s.overShortMinor, money)} icon={<Icon icon={ExclamationTriangleIcon} size="xsm" />} />
            ) : (
              <Text hasTabularNumbers>{overShortText(s.overShortMinor, money)}</Text>
            ),
        },
        {
          key: 'note',
          header: 'Note',
          width: pixel(72),
          renderCell: (s) =>
            s.closeNote ? (
              <Tooltip content={s.closeNote}>
                <Icon icon={ChatBubbleLeftIcon} size="sm" aria-label={`Note: ${s.closeNote}`} />
              </Tooltip>
            ) : null,
        },
      ]}
    />
  );
}

// ---------- Session page (§4.8) ----------

export function SessionPage({ id }: { id: string }) {
  const { shop } = useSession();
  const can = useCan();
  const toast = useToast();
  const invalidate = useInvalidateMoney();
  const q = useRegisterSession(id);
  const [note, setNote] = useState('');
  const add = useMutation({
    mutationFn: () => addSessionNote(id, { body: note.trim() }),
    onSuccess: () => {
      setNote('');
      void invalidate();
      toast({ body: 'Note added' });
    },
  });
  if (q.isPending) return <RowsSkeleton rows={8} />;
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  const s = q.data;
  const report = s.view === 'full' ? s.report : s.zReport;
  return (
    <VStack gap={5}>
      <Breadcrumbs>
        <BreadcrumbItem href="/sales">Sales</BreadcrumbItem>
        <BreadcrumbItem href="/sales/register">Register</BreadcrumbItem>
        <BreadcrumbItem isCurrent>{`Session #${s.number}`}</BreadcrumbItem>
      </Breadcrumbs>
      <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
        <HStack gap={2} vAlign="center">
          <Heading level={1}>{`${s.register.name} · Session #${s.number}`}</Heading>
          <Badge label={s.status === 'CLOSED' ? 'Closed' : 'Open'} variant={s.status === 'CLOSED' ? 'neutral' : 'success'} />
        </HStack>
        <HStack gap={2}>
          <Link href={`/print/register-sessions/${s.id}?format=THERMAL_80${s.status === 'CLOSED' ? '' : '&live=1'}`} target="_blank">
            {s.status === 'CLOSED' ? 'Print Z-report' : 'Print X-report'}
          </Link>
        </HStack>
      </HStack>
      {report ? <ZReportView report={report} session={s} /> : <Text color="secondary">The report shows for managers and for the person who closed it.</Text>}
      {s.view === 'full' ? (
        <VStack gap={3} as="section" aria-label="Notes">
          <Heading level={2}>Notes</Heading>
          {s.closeNote ? <Text>{`${s.closeNote} — ${s.closedByName ?? ''}, ${s.closedAt ? formatDateTime(s.closedAt, shop) : ''}`}</Text> : null}
          {s.notes.length ? (
            <List hasDividers aria-label="Manager notes">
              {s.notes.map((n) => (
                <ListItem key={n.id} label={n.body} description={`${n.createdByName} · ${formatDateTime(n.createdAt, shop)}`} />
              ))}
            </List>
          ) : null}
          {can('reports.view') ? (
            <VStack gap={2}>
              <TextArea label="Add a note" value={note} onChange={setNote} description="Notes can't be edited or removed." />
              {add.isError ? <Banner status="error" title={errorMessage(add.error)} /> : null}
              <HStack>
                <WriteButton label="Add note" size="sm" variant="secondary" isDisabled={note.trim().length < 3} isLoading={add.isPending} onClick={() => add.mutate()} />
              </HStack>
            </VStack>
          ) : null}
        </VStack>
      ) : null}
    </VStack>
  );
}
