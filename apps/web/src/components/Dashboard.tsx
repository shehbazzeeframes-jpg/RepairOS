'use client';

/*
 * Dashboard (spec §9; template dashboard): four count tiles that open the matching ticket list, then
 * "My queue" and, when it's empty, unassigned tickets with Take. Without tickets.view: the Sprint 0
 * welcome card.
 */

import { DashboardUsageBanner, ToSendCard } from './notifications/ToSendCard';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import {
  BanknotesIcon,
  CalendarDaysIcon,
  ChartBarIcon,
  CheckBadgeIcon,
  DocumentTextIcon,
  ArrowTrendingDownIcon,
  ExclamationTriangleIcon,
  InboxStackIcon,
  PlusIcon,
} from '@heroicons/react/24/outline';
import {
  TicketDetail,
  ticketPath,
  type DashboardSales,
  type InventorySummary,
  type TicketListItem,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ComponentType, type ReactNode, type SVGProps } from 'react';
import { FromLowStockDialog } from './inventory/FromLowStockDialog';
import { useCan } from './RequirePermission';
import { TicketTable } from './tickets/TicketTable';
import { ShortcutHint } from './ui/ShortcutHint';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { qk } from '@/lib/queries';
import { useSession } from '@/lib/shop-context';
import { useDashboard } from '@/lib/sprint2-queries';
import { useInventorySummary } from '@/lib/inventory-queries';
import { formatTime, todayInZone } from '@/lib/timezone';
import { useMoney } from '@/components/quote/QuotePanel';
import { WriteButton } from '@/components/billing/BillingBanner';
import { BusinessRow, GettingStartedCard, WaitingForPickupCard } from './dashboard/Sprint6Sections';
import { TwoFactorPrompt, WelcomeDialog, shouldShowWelcome } from './onboarding/DashboardSprint7';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

export function Tile({
  label,
  value,
  href,
  icon,
  hint,
  isLoading,
  isError,
  onRetry,
  isAlert,
  ariaLabel,
  action,
}: {
  label: string;
  value: number | string | undefined;
  href: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  hint: ReactNode;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  isAlert?: boolean;
  /** Accessible name; defaults to "{label}: {value}". */
  ariaLabel?: string;
  /** A nested small button (Astryx ClickableCardWithNestedButton pattern), e.g. Low stock → "Create orders". */
  action?: ReactNode;
}) {
  const body: ReactNode = isLoading ? (
    <Skeleton width={56} height={40} />
  ) : isError ? (
    <HStack gap={2} vAlign="center">
      <Text color="secondary">Couldn&apos;t load</Text>
      <Button label="Retry" size="sm" variant="ghost" onClick={onRetry} />
    </HStack>
  ) : isAlert && typeof value === 'number' && value > 0 ? (
    <HStack gap={2} vAlign="center">
      <Text type="display-3" hasTabularNumbers>
        {value}
      </Text>
      <Badge
        variant="error"
        label="Needs attention"
        icon={<Icon icon={ExclamationTriangleIcon} size="xsm" />}
      />
    </HStack>
  ) : (
    <Text type="display-3" hasTabularNumbers>
      {value}
    </Text>
  );
  const content = (
    <VStack gap={3}>
      <HStack gap={2} vAlign="center">
        <Icon icon={icon} size="sm" color="secondary" />
        <Text weight="medium" color="secondary">
          {label}
        </Text>
      </HStack>
      {body}
      <Text type="supporting" color="secondary">
        {hint}
      </Text>
      {action && !isLoading && !isError ? <HStack>{action}</HStack> : null}
    </VStack>
  );
  if (isError)
    return (
      <Card padding={5} height="100%">
        {content}
      </Card>
    );
  return (
    <ClickableCard
      label={ariaLabel ?? `${label}: ${value ?? ''}`}
      href={href}
      padding={5}
      height="100%"
    >
      {content}
    </ClickableCard>
  );
}

/** LS2 (spec sprint4 §15.1): low stock count; hidden when the shop tracks nothing. */
export function lowStockTileValues(s: InventorySummary): {
  value: number;
  hint: string;
  ariaLabel: string;
} {
  const value = s.byStatus.low + s.byStatus.out + s.byStatus.negative;
  const parts = [
    s.byStatus.out ? `${s.byStatus.out} out of stock` : null,
    s.byStatus.negative ? `${s.byStatus.negative} owed to tickets` : null,
  ].filter(Boolean);
  const hint =
    value === 0 ? 'Nothing is low' : parts.join(' · ') || 'At or below the reorder point';
  return {
    value,
    hint,
    ariaLabel: `Low stock: ${value}${parts.length ? `, ${parts.join(', ')}` : ''}`,
  };
}

/**
 * Low stock. In the Business row (`reports.view`) the number is `business.lowStock`, the report's own rule (reorder
 * point set and on hand at or below it), so tile and report agree; otherwise the Sprint 4 inventory summary.
 */
function LowStockTile({ reportLink = false, business }: { reportLink?: boolean; business?: { count: number | undefined } }) {
  const q = useInventorySummary();
  const can = useCan();
  const [isOrdering, setIsOrdering] = useState(false);
  if (q.data && q.data.trackedCount === 0) return null;
  const v = business
    ? business.count === undefined
      ? null
      : {
          value: business.count,
          hint: business.count ? 'At or below reorder point' : 'Nothing at or below reorder point',
          ariaLabel: `Low stock: ${business.count}, at or below reorder point`,
        }
    : q.data
      ? lowStockTileValues(q.data)
      : null;
  return (
    <>
      {isOrdering ? <FromLowStockDialog onClose={() => setIsOrdering(false)} /> : null}
      <Tile
        action={
          can('purchasing.manage') && (v?.value ?? 0) > 0 ? (
            <WriteButton
              label="Create orders"
              size="sm"
              variant="ghost"
              onClick={() => setIsOrdering(true)}
            />
          ) : undefined
        }
        label="Low stock"
        value={v?.value}
        href={reportLink ? '/reports/low-stock' : '/inventory/products?stock=low'}
        icon={ArrowTrendingDownIcon}
        hint={v?.hint ?? ''}
        ariaLabel={v?.ariaLabel}
        isLoading={business ? business.count === undefined : q.isPending}
        isError={business ? false : q.isError}
        onRetry={() => void q.refetch()}
      />
    </>
  );
}

function Welcome() {
  const { me, shop } = useSession();
  const today = new Intl.DateTimeFormat(shop.locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: shop.timezone,
  }).format(new Date());
  return (
    <VStack gap={1}>
      <Heading level={1}>Welcome, {firstName(me.user.name)}</Heading>
      <Text color="secondary">
        {today} at {shop.name}
      </Text>
    </VStack>
  );
}

/** Sprint 5 (spec sprint5 §16): Register, Balance due and (reports.view) Sales today. */
function SalesTiles({ sales, hasBusiness }: { sales: DashboardSales; hasBusiness: boolean }) {
  const { shop } = useSession();
  const can = useCan();
  const money = useMoney();
  const open = sales.registers.filter((r) => r.status === 'OPEN');
  const one = sales.registers.length === 1 ? sales.registers[0] : null;
  const value = one ? (one.status === 'OPEN' ? 'Open' : 'Closed') : `${open.length} of ${sales.registers.length} open`;
  const first = open[0];
  const hint = first?.openedAt
    ? `${first.name} · since ${formatTime(first.openedAt, shop)}${first.openedByName ? ` · ${first.openedByName}` : ''}${first.isStale ? ' · open since yesterday' : ''}`
    : 'Open the register to take payments';
  const noop = { isLoading: false, isError: false, onRetry: () => undefined };
  return (
    <>
      <Tile
        label="Register"
        value={value}
        href="/sales/register"
        icon={BanknotesIcon}
        hint={hint}
        ariaLabel={`Register: ${value}${first?.openedAt ? ` since ${formatTime(first.openedAt, shop)}${first.openedByName ? ` by ${first.openedByName}` : ''}` : ''}`}
        action={!open.length && can('register.operate') ? <WriteButton label="Open register" size="sm" variant="ghost" href="/sales/register" /> : undefined}
        {...noop}
      />
      {sales.balanceDue.totalMinor > 0 && !hasBusiness ? (
        <Tile
          label="Balance due"
          value={money(sales.balanceDue.totalMinor)}
          href="/sales/invoices?status=balance_due"
          icon={DocumentTextIcon}
          hint={`${sales.balanceDue.count} invoice${sales.balanceDue.count === 1 ? '' : 's'}`}
          {...noop}
        />
      ) : null}
      {sales.salesToday && can('reports.view') && !hasBusiness ? (
        <Tile
          label="Sales today"
          value={money(sales.salesToday.netMinor)}
          href="/sales/invoices"
          icon={ChartBarIcon}
          hint={`${sales.salesToday.count} sale${sales.salesToday.count === 1 ? '' : 's'}${sales.salesToday.refundsMinor ? ` · refunds ${money(sales.salesToday.refundsMinor)}` : ''}`}
          ariaLabel={`Sales today: ${money(sales.salesToday.netMinor)}, ${sales.salesToday.count} sales`}
          {...noop}
        />
      ) : null}
    </>
  );
}

export function Dashboard() {
  const { me, shop } = useSession();
  const can = useCan();
  const showToast = useToast();
  const queryClient = useQueryClient();
  const canView = can('tickets.view');
  const query = useDashboard(canView);
  const today = todayInZone(shop.timezone);
  const counts = query.data?.counts;
  const sales = query.data?.sales;
  // Spec sprint7 §7.1: the owner's welcome dialog, once per shop (the checklist's tour item reopens it).
  const [welcomeOpen, setWelcomeOpen] = useState(() => shouldShowWelcome(me));
  const gsHeading = useRef<HTMLHeadingElement>(null);

  const take = useMutation({
    mutationFn: (t: TicketListItem) =>
      apiFetch(ticketPath('assign', { id: t.id }), TicketDetail, {
        method: 'POST',
        json: { userId: me.user.id },
      }),
    onSuccess: (d) => showToast({ body: `You took ${d.numberLabel}` }),
    onError: (err) => showToast({ body: errorMessage(err), type: 'error' }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: qk.ticketsAll(shop.id) }),
  });

  const header = (
    <HStack gap={4} hAlign="between" vAlign="end" wrap="wrap">
      <Welcome />
      {can('tickets.create') ? (
        <HStack gap={2} vAlign="center">
          <ShortcutHint keys="n" label="New ticket" />
          <WriteButton
            label="New ticket"
            variant="primary"
            icon={<Icon icon={PlusIcon} />}
            href="/tickets/new"
          />
        </HStack>
      ) : null}
    </HStack>
  );

  if (!canView) {
    return (
      <VStack gap={6}>
        {header}
        <Card padding={8}>
          <EmptyState
            headingLevel={2}
            icon={<Icon icon={InboxStackIcon} size="lg" color="secondary" />}
            title="Nothing to show here yet"
            description="Your role doesn't include tickets. Ask an owner or manager if you need them."
          />
        </Card>
      </VStack>
    );
  }

  const tileState = {
    isLoading: query.isPending,
    isError: query.isError,
    onRetry: () => void query.refetch(),
  };
  // Business row: reports.view and the API sent the block (or it's still loading).
  const hasBusiness = can('reports.view') && (query.isPending || !!query.data?.business);
  const myQueue = query.data?.myQueue ?? [];
  const unassigned = query.data?.unassigned ?? [];
  const now = query.data ? Date.parse(query.data.counts.serverNow) : undefined;

  return (
    <VStack gap={6}>
      <title>Dashboard · RepairOS</title>
      {header}
      {query.data?.gettingStarted && me.role === 'OWNER' ? (
        <GettingStartedCard data={query.data.gettingStarted} onWatchTour={() => setWelcomeOpen(true)} headingRef={gsHeading} />
      ) : null}
      <TwoFactorPrompt />
      {welcomeOpen ? (
        <WelcomeDialog
          onClose={() => setWelcomeOpen(false)}
          onStartSetup={() =>
            window.setTimeout(() => {
              gsHeading.current?.scrollIntoView({ block: 'start' });
              gsHeading.current?.focus();
            }, 0)
          }
        />
      ) : null}
      <DashboardUsageBanner />
      <VStack as="section" aria-labelledby="today-title" gap={3}>
      <VisuallyHidden>
        <Heading level={2} id="today-title">
          Today
        </Heading>
      </VisuallyHidden>
      <Grid columns={{ minWidth: 200, max: 4 }} gap={4}>
        <Tile
          label="Open tickets"
          value={counts?.openAndWaiting}
          href="/tickets?view=open&category=OPEN,WAITING"
          icon={InboxStackIcon}
          hint="In progress or waiting"
          {...tileState}
        />
        <Tile
          label="Ready for pickup"
          value={counts?.ready}
          href="/tickets?view=ready"
          icon={CheckBadgeIcon}
          hint={
            sales && (sales.ready.paid || sales.ready.toPay)
              ? `${sales.ready.paid} paid · ${sales.ready.toPay} to pay`
              : 'Finished, waiting for the customer'
          }
          {...tileState}
        />
        <Tile
          label="Overdue"
          value={counts?.overdue}
          href="/tickets?view=overdue"
          icon={ExclamationTriangleIcon}
          hint="Past their due date"
          isAlert
          {...tileState}
        />
        <Tile
          label="Due today"
          value={counts?.dueToday}
          href={`/tickets?view=open&category=OPEN,WAITING&dueFrom=${today}&dueTo=${today}`}
          icon={CalendarDaysIcon}
          hint="Promised for today"
          {...tileState}
        />
        {can('inventory.view') && !hasBusiness ? <LowStockTile /> : null}
        {sales && can('pos.sell') ? <SalesTiles sales={sales} hasBusiness={hasBusiness} /> : null}
      </Grid>
      </VStack>
      {hasBusiness ? (
        <BusinessRow
          business={query.data?.business}
          Tile={Tile}
          state={tileState}
          lowStockTile={can('inventory.view') ? <LowStockTile reportLink business={{ count: query.data?.business?.lowStock }} /> : null}
        />
      ) : null}
      {query.data?.waitingForPickup ? <WaitingForPickupCard data={query.data.waitingForPickup} /> : null}

      <ToSendCard />
      <Card padding={5}>
        <VStack gap={4} as="section" aria-labelledby="queue-title">
          <HStack gap={3} hAlign="between" vAlign="center">
            <Heading level={2} id="queue-title">
              My queue
            </Heading>
            {query.data && query.data.myQueueTotal > 0 ? (
              <Link href="/tickets?view=mine">{`View all (${query.data.myQueueTotal})`}</Link>
            ) : null}
          </HStack>
          {query.isPending ? (
            <Skeleton height={96} />
          ) : query.isError ? (
            <Text color="secondary">Couldn&apos;t load your queue.</Text>
          ) : myQueue.length > 0 ? (
            <TicketTable
              rows={myQueue}
              now={now}
              density="compact"
              columns={['number', 'device', 'status', 'due', 'priority']}
            />
          ) : (
            <VStack gap={4}>
              <Text color="secondary">Nothing assigned to you.</Text>
              {unassigned.length > 0 ? (
                <VStack gap={3}>
                  <Heading level={3}>Unassigned</Heading>
                  <TicketTable
                    rows={unassigned}
                    now={now}
                    density="compact"
                    columns={['number', 'device', 'status', 'due', 'priority']}
                    endCell={
                      can('tickets.edit')
                        ? (t) => (
                            <WriteButton
                              label={`Take ${t.numberLabel}`}
                              size="sm"
                              isLoading={take.isPending && take.variables?.id === t.id}
                              onClick={() => take.mutate(t)}
                            >
                              Take
                            </WriteButton>
                          )
                        : undefined
                    }
                  />
                </VStack>
              ) : null}
            </VStack>
          )}
        </VStack>
      </Card>
    </VStack>
  );
}
