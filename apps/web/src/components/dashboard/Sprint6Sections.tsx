'use client';

/*
 * Dashboard additions (spec sprint6 §13): Business tiles (reports.view), Waiting for pickup over 3 days, Getting
 * started (owner). The tiles reuse the Sprint 2 `Tile` (ClickableCard).
 */

import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Timestamp } from '@astryxdesign/core/Timestamp';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import {
  ArrowTrendingDownIcon,
  ArrowTrendingUpIcon,
  CalendarDaysIcon,
  ChartBarIcon,
  CheckBadgeIcon,
  CheckCircleIcon,
  ClockIcon,
  DocumentTextIcon,
  EllipsisHorizontalCircleIcon,
  MinusCircleIcon,
  ScaleIcon,
  ShoppingCartIcon,
} from '@heroicons/react/24/outline';
import {
  DASHBOARD_GETTING_STARTED_DISMISS_PATH,
  formatTurnaround,
  type DashboardBusiness,
  type GettingStarted,
  type AnyGettingStartedItemKey,
  type DashboardSummary,
  type TicketPaymentState,
  type WaitingForPickup,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { WriteButton } from '@/components/billing/BillingBanner';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { PaymentStateBadge } from '@/components/sales/Badges';
import { apiFetch } from '@/lib/api';
import { useBilling, useCanWrite } from '@/lib/billing';
import { useFlag } from '@/lib/flags';
import { helpHref } from '@/lib/help';
import { ITEM_COPY, isSettled, isSkippable, orderItems, skipItem, unskipItem } from '@/lib/onboarding';
import { errorMessage } from '@/lib/errors';
import { qk } from '@/lib/queries';
import { MINUS } from '@/lib/sales-display';
import { useSession } from '@/lib/shop-context';
import type { ComponentType, ReactNode, Ref, SVGProps } from 'react';

export type TileComponent = ComponentType<{
  label: string;
  value: number | string | undefined;
  href: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  hint: ReactNode;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  isAlert?: boolean;
  ariaLabel?: string;
  action?: ReactNode;
}>;

/** "▲ Up 12 % vs last week (Sun–Thu)" with the arrow hidden from screen readers. */
export function changeText(changePct: number | null): { words: string; up: boolean | null } {
  if (changePct === null) return { words: 'No sales last week to compare', up: null };
  if (changePct === 0) return { words: 'Same as last week', up: null };
  return { words: `${changePct > 0 ? 'Up' : 'Down'} ${Math.abs(changePct)} % vs last week`, up: changePct > 0 };
}

export function BusinessRow({
  business,
  Tile,
  state,
  lowStockTile,
}: {
  business: DashboardBusiness | undefined;
  Tile: TileComponent;
  state: { isLoading: boolean; isError: boolean; onRetry: () => void };
  lowStockTile: ReactNode;
}) {
  const money = useMoney();
  const m = (n: number) => (n < 0 ? `${MINUS}${money(-n)}` : money(n));
  const b = business;
  const ch = b ? changeText(b.thisWeek.changePct) : null;
  return (
    <VStack gap={3} as="section" aria-labelledby="business-title">
      <HStack gap={3} hAlign="between" vAlign="center">
        <Heading level={2} id="business-title">
          Business
        </Heading>
        <Link href="/reports">All reports</Link>
      </HStack>
      <Grid columns={{ minWidth: 200, max: 4 }} gap={4}>
        <Tile
          label="Sales today"
          value={b ? m(b.salesToday.netMinor) : undefined}
          href="/reports/sales?preset=today"
          icon={ChartBarIcon}
          hint={b ? `Net after refunds · ${b.salesToday.count} sale${b.salesToday.count === 1 ? '' : 's'}${b.salesToday.refundsMinor ? ` · refunds ${money(b.salesToday.refundsMinor)}` : ''}` : ''}
          {...state}
        />
        <Tile
          label="This week"
          value={b ? m(b.thisWeek.netMinor) : undefined}
          href="/reports/sales?preset=this_week&groupBy=day"
          icon={CalendarDaysIcon}
          ariaLabel={b && ch ? `This week: ${m(b.thisWeek.netMinor)} net after refunds, ${ch.words.toLowerCase()} so far` : undefined}
          hint={
            ch ? (
              <HStack gap={1} vAlign="center">
                {ch.up !== null ? <Icon icon={ch.up ? ArrowTrendingUpIcon : ArrowTrendingDownIcon} size="xsm" color={ch.up ? 'success' : 'warning'} /> : null}
                {ch.words}
              </HStack>
            ) : (
              ''
            )
          }
          {...state}
        />
        <Tile
          label="Completed this week"
          value={b?.completedThisWeek}
          href="/reports/tickets?preset=this_week"
          icon={CheckBadgeIcon}
          hint="Tickets first ready this week"
          {...state}
        />
        <Tile
          label="Turnaround"
          value={b ? formatTurnaround(b.medianTurnaround30d) : undefined}
          href="/reports/tickets?preset=last_30_days"
          icon={ClockIcon}
          hint="Median, last 30 days"
          {...state}
        />
        <Tile
          label="Money owed"
          value={b ? money(b.moneyOwed.totalMinor) : undefined}
          href="/reports/owed"
          icon={DocumentTextIcon}
          hint={b ? (b.moneyOwed.count ? `${b.moneyOwed.count} invoice${b.moneyOwed.count === 1 ? '' : 's'}` : 'Nobody owes you') : ''}
          {...state}
        />
        {lowStockTile}
        <Tile
          label="Cash variance"
          value={b ? m(b.cashVariance7d.netMinor) : undefined}
          href="/reports/registers?preset=last_7_days"
          icon={ScaleIcon}
          isAlert={!!b && b.cashVariance7d.beyondThreshold > 0}
          hint={
            b
              ? b.cashVariance7d.beyondThreshold > 0
                ? `Last 7 days · ${b.cashVariance7d.beyondThreshold} session${b.cashVariance7d.beyondThreshold === 1 ? '' : 's'} over ${money(b.cashVariance7d.thresholdMinor)}`
                : `All within ${money(b.cashVariance7d.thresholdMinor)}`
              : ''
          }
          {...state}
        />
      </Grid>
    </VStack>
  );
}

/** §13.2: at 1024 the row's Check out becomes icon-only (label "Check out T-1042" stays as its name). */
const ICON_ONLY_CHECKOUT_QUERY = '(max-width: 1180px)';

export function WaitingForPickupCard({ data }: { data: WaitingForPickup }) {
  const can = useCan();
  const { shop } = useSession();
  const iconOnly = useMediaQuery(ICON_ONLY_CHECKOUT_QUERY);
  return (
    <Card padding={5}>
      <VStack gap={3} as="section" aria-labelledby="waiting-title">
        <HStack gap={3} hAlign="between" vAlign="center">
          <Heading level={2} id="waiting-title">
            Waiting for pickup over 3 days
          </Heading>
          {data.total > 0 ? <Link href="/tickets?view=ready&sort=ready_asc">{`View all (${data.total})`}</Link> : null}
        </HStack>
        {data.items.length === 0 ? (
          <Text color="secondary">Nothing has waited more than 3 days.</Text>
        ) : (
          <List hasDividers density="compact">
            {data.items.map((t) => (
              <ListItem
                key={t.ticketId}
                startContent={<Link href={`/tickets/${encodeURIComponent(t.ticketId)}`}>{t.numberLabel}</Link>}
                label={[t.customerName, t.deviceLabel].filter(Boolean).join(' · ') || t.numberLabel}
                description={
                  <>
                    Ready <Timestamp value={t.firstReadyAt} format="relative" timezoneID={shop.timezone} />
                  </>
                }
                endContent={
                  <HStack gap={2} vAlign="center">
                    {t.paymentState ? <PaymentStateBadge state={t.paymentState as TicketPaymentState} /> : null}
                    {can('pos.sell') ? (
                      <WriteButton
                        label={iconOnly ? `Check out ${t.numberLabel}` : 'Check out'}
                        aria-label={`Check out ${t.numberLabel}`}
                        icon={iconOnly ? <Icon icon={ShoppingCartIcon} /> : undefined}
                        isIconOnly={iconOnly}
                        size="sm"
                        variant="ghost"
                        href={`/tickets/${encodeURIComponent(t.ticketId)}?checkout=1`}
                      />
                    ) : null}
                  </HStack>
                }
              />
            ))}
          </List>
        )}
      </VStack>
    </Card>
  );
}

export function gettingStartedDescription(
  key: AnyGettingStartedItemKey,
  ctx: { country: string; progress?: { value: number; max: number }; trialDaysLeft: number | null },
): string {
  switch (key) {
    case 'shop_details':
      return 'Add your address, phone and logo. They print on every receipt.';
    case 'tax_rates': {
      const name = ctx.country === 'GB' ? 'the UK' : ctx.country === 'US' ? 'the US' : ctx.country === 'PK' ? 'Pakistan' : ctx.country;
      return `Check the tax rates we set up for ${name}.`;
    }
    case 'price_list':
      return `Add at least ${ctx.progress?.max ?? 5} repairs you do often.${ctx.progress ? ` ${ctx.progress.value} of ${ctx.progress.max} so far.` : ''}`;
    case 'invite_team':
      return 'Give each person their own login.';
    case 'products':
      return 'Add parts and accessories, or import a spreadsheet.';
    case 'open_register':
      return 'Count the float and start taking payments.';
    case 'first_ticket':
      return 'It takes under a minute.';
    case 'subscribe':
      return ctx.trialDaysLeft !== null && ctx.trialDaysLeft > 0
        ? `${ctx.trialDaysLeft} day${ctx.trialDaysLeft === 1 ? '' : 's'} left in your trial.`
        : 'Your trial has ended.';
    // Sprint 7 (spec sprint7 §7.2)
    case 'watch_tour':
      return 'See the counter, tickets and checkout.';
    case 'import_customers':
      return 'Bring your customer list from your old system or a spreadsheet.';
    case 'import_tickets':
      return 'Add the repairs that are in your shop right now.';
    case 'print_test':
      return 'Check your printer before the first customer arrives.';
    case 'two_factor':
      return 'Protect your shop with a code from your phone.';
  }
}

export function GettingStartedCard({ data, onWatchTour, headingRef }: { data: GettingStarted; onWatchTour?: () => void; headingRef?: Ref<HTMLHeadingElement> }) {
  const { shop } = useSession();
  const billing = useBilling();
  const showToast = useToast();
  const qc = useQueryClient();
  const write = useCanWrite();
  const showImportTickets = useFlag('import.openTickets');
  const show2fa = useFlag('security.2faPrompt');
  const set = useMutation({
    mutationFn: (dismiss: boolean) => apiFetch(DASHBOARD_GETTING_STARTED_DISMISS_PATH, z.unknown(), { method: dismiss ? 'POST' : 'DELETE' }),
    onSuccess: (_d, dismiss) => {
      if (dismiss)
        showToast({
          body: 'Getting started hidden',
          // Plain Button: the toast renders outside the session context (no WriteButton here).
          endContent: <Button label="Undo" size="sm" variant="ghost" onClick={() => set.mutate(false)} />,
        });
    },
    onError: (err) => showToast({ body: errorMessage(err), type: 'error' }),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.dashboard(shop.id) }),
  });
  // Skip / Undo skip (OB1.2): optimistic on the dashboard cache, toast with Undo.
  const skip = useMutation({
    mutationFn: ({ key, skipped }: { key: string; skipped: boolean }) => (skipped ? skipItem(key) : unskipItem(key)),
    onMutate: async ({ key, skipped }) => {
      await qc.cancelQueries({ queryKey: qk.dashboard(shop.id) });
      const prev = qc.getQueryData<DashboardSummary>(qk.dashboard(shop.id));
      if (prev?.gettingStarted)
        qc.setQueryData<DashboardSummary>(qk.dashboard(shop.id), {
          ...prev,
          gettingStarted: { ...prev.gettingStarted, items: prev.gettingStarted.items.map((i) => (i.key === key ? { ...i, skipped } : i)) },
        });
      return { prev };
    },
    onSuccess: (_d, { key, skipped }) => {
      if (skipped)
        showToast({
          body: `Skipped ${ITEM_COPY[key as AnyGettingStartedItemKey]?.label ?? key}`,
          endContent: <Button label="Undo" size="sm" variant="ghost" onClick={() => skip.mutate({ key, skipped: false })} />,
        });
    },
    onError: (err, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.dashboard(shop.id), ctx.prev);
      showToast({ body: errorMessage(err), type: 'error' });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.dashboard(shop.id) }),
  });
  const items = orderItems(data.items).filter((i) => (i.key === 'import_tickets' ? showImportTickets : i.key === 'two_factor' ? show2fa : true));
  const settled = items.filter(isSettled);
  const todo = items.filter((i) => !isSettled(i));
  if (data.dismissed || todo.length === 0) return null;
  const row = (i: (typeof items)[number]) => {
    const c = ITEM_COPY[i.key];
    const skipped = !i.done && i.skipped === true;
    const how = (
      <Link href={helpHref(c.help, shop.country)} target="_blank" aria-label={`How to: ${c.label}`} type="supporting">
        How?
      </Link>
    );
    return (
      <ListItem
        key={i.key}
        href={i.key === 'watch_tour' && onWatchTour ? undefined : c.href}
        onClick={i.key === 'watch_tour' && onWatchTour ? onWatchTour : undefined}
        startContent={
          i.done ? (
            <>
              <Icon icon={CheckCircleIcon} size="sm" color="success" />
              <VisuallyHidden>Done</VisuallyHidden>
            </>
          ) : skipped ? (
            <>
              <Icon icon={MinusCircleIcon} size="sm" color="secondary" />
              <VisuallyHidden>Skipped</VisuallyHidden>
            </>
          ) : (
            <Icon icon={EllipsisHorizontalCircleIcon} size="sm" color="secondary" />
          )
        }
        label={i.done || skipped ? <Text color="secondary">{c.label}</Text> : c.label}
        description={i.done ? undefined : skipped ? 'Skipped' : gettingStartedDescription(i.key, { country: shop.country, progress: i.progress, trialDaysLeft: billing?.trialDaysLeft ?? null })}
        endContent={
          <HStack gap={2} vAlign="center">
            {i.done ? (
              <Text type="supporting" color="secondary">
                Done
              </Text>
            ) : (
              <>
                {how}
                {skipped ? (
                  <WriteButton label="Undo skip" size="sm" variant="ghost" aria-label={`Undo skip ${c.label}`} onClick={() => skip.mutate({ key: i.key, skipped: false })} />
                ) : isSkippable(i.key) ? (
                  <Button
                    label="Skip"
                    size="sm"
                    variant="ghost"
                    aria-label={`Skip ${c.label}`}
                    isDisabled={!write.canWrite}
                    tooltip={write.canWrite ? 'Not needed' : write.tooltip}
                    onClick={() => skip.mutate({ key: i.key, skipped: true })}
                  />
                ) : null}
              </>
            )}
          </HStack>
        }
      />
    );
  };
  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby="gs-title">
        <HStack gap={3} hAlign="between" vAlign="center">
          <Heading level={2} id="gs-title" ref={headingRef} tabIndex={-1}>
            Getting started
          </Heading>
          <MoreMenu label="Getting started options" alignment="end" items={[{ label: 'Hide this list', onClick: () => set.mutate(true) }]} />
        </HStack>
        <ProgressBar label="Setup progress" value={settled.length} max={items.length} hasValueLabel formatValueLabel={() => `${settled.length} of ${items.length} done`} />
        <List hasDividers aria-label="To do">{todo.map(row)}</List>
        {settled.length ? (
          <Collapsible defaultIsOpen={false} trigger={<Text weight="medium">{`Done and skipped (${settled.length})`}</Text>}>
            <List hasDividers aria-label="Done and skipped">{settled.map(row)}</List>
          </Collapsible>
        ) : null}
      </VStack>
    </Card>
  );
}
