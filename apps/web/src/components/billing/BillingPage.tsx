'use client';

import { ResendEmailButton } from '@/components/FrameBanners';
import { useEmailVerified } from '@/lib/email-verified';
import { isApiRequestError } from '@/lib/api';

/*
 * Settings → Billing (spec sprint6 §9–§10, §11.3). Owner (`billing.manage`): GET /api/billing (BillingDetails), all
 * plan states, checkout / bundle return handling, switch to annual, extra users, SMS bundle, portal, Test controls
 * (fake provider on staging). Manager: GET /api/billing/status, read-only view.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { ArrowTopRightOnSquareIcon, CheckCircleIcon } from '@heroicons/react/24/outline';
import {
  INCLUDED_SEATS,
  STRIPE_MIN_TRIAL_HOURS,
  type BillingDetails,
  type BillingInterval,
  type BillingStatusResponse,
} from '@repairos/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { NoAccess, PageLoadError } from '@/components/PageStates';
import { formatMoney } from '@/lib/format';
import { billingDate } from '@/lib/billing';
import {
  fetchBillingStatus,
  goTo,
  openPortal,
  resumeSubscription,
  runTestAction,
  usePlanPreview,
  useSeatsPreview,
  startCheckout,
  startSmsBundleCheckout,
  switchToAnnual,
  syncCheckout,
  updateSeats,
  useBillingDetails,
  useBillingStatus,
  useRefreshBilling,
} from '@/lib/billing-api';
import { errorCode, errorMessage } from '@/lib/errors';
import { can } from '@/lib/permissions';
import { useSession } from '@/lib/shop-context';
import { BillingStatusText } from './BillingBanner';

// ---------- copy helpers (unit-tested) ----------

/** §9.2 / §18 billing copy: lib/errors SPRINT6_ERROR_COPY covers every billing code. */
export function billingErrorCopy(err: unknown): string {
  return errorMessage(err);
}

/** Trial charge note (F21): Stripe can't hold a trial shorter than 48 h, so the charge is today. */
export function chargeNote(d: Pick<BillingDetails, 'trial' | 'status' | 'mode'>, amount: string, locale: string, now = Date.now()): string {
  if (d.mode === 'READ_ONLY' || !d.trial) return `You'll be charged ${amount} today.`;
  const hoursLeft = (Date.parse(d.trial.endsAt) - now) / 3_600_000;
  if (hoursLeft <= STRIPE_MIN_TRIAL_HOURS) return `You'll be charged ${amount} today.`;
  return `You won't be charged until your trial ends on ${billingDate(d.trial.endsAt, locale)}.`;
}

function useMoneyIn(currency: BillingDetails['prices']['currency']) {
  const { shop } = useSession();
  return (minor: number) => formatMoney(minor, { currency, locale: shop.locale });
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <VStack gap={3} as="section" id={id} aria-labelledby={`${id}-title`}>
      <Heading level={2} id={`${id}-title`}>
        {title}
      </Heading>
      {children}
    </VStack>
  );
}

function InlineError({ error }: { error: unknown }) {
  if (!error) return null;
  // A declined charge-now change (annual switch, more users) changed nothing: say so and link to the card.
  if (errorCode(error) === 'BILLING_PAYMENT_FAILED')
    return <Banner status="error" title={billingErrorCopy(error)} endContent={<PortalButton label="Manage billing" />} />;
  return <Banner status="error" title={billingErrorCopy(error)} />;
}

/** Opens the Stripe portal; its own errors go to a toast (it sits inside a banner). */
function PortalButton({ label }: { label: string }) {
  const showToast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      label={busy ? 'Opening Stripe…' : label}
      variant="secondary"
      size="sm"
      isLoading={busy}
      onClick={() => {
        setBusy(true);
        openPortal()
          .then((r) => goTo(r.url))
          .catch((e: unknown) => {
            setBusy(false);
            showToast({ body: billingErrorCopy(e), type: 'error' });
          });
      }}
    />
  );
}

function useAction<T>(fn: () => Promise<T>, onDone?: (r: T) => void | Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    fn()
      .then(async (r) => {
        await onDone?.(r);
        setBusy(false);
      })
      .catch((e) => {
        setBusy(false);
        setError(e);
      });
  };
  return { busy, error, run, setError };
}

// ---------- Portal ----------

function ManageBillingButton({ variant = 'secondary', label = 'Manage billing' }: { variant?: 'primary' | 'secondary'; label?: string }) {
  const a = useAction(openPortal, (r) => goTo(r.url));
  return (
    <VStack gap={2}>
      <Button
        label={a.busy ? 'Opening Stripe…' : label}
        variant={variant}
        isLoading={a.busy}
        icon={label === 'Manage billing' ? <Icon icon={ArrowTopRightOnSquareIcon} size="sm" /> : undefined}
        onClick={a.run}
      />
      <InlineError error={a.error} />
    </VStack>
  );
}

// ---------- Plan ----------

function IntervalChoice({ d, interval, onChange }: { d: BillingDetails; interval: BillingInterval; onChange: (i: BillingInterval) => void }) {
  const m = useMoneyIn(d.prices.currency);
  const p = d.prices.standard;
  return (
    <HStack gap={2} vAlign="center" wrap="wrap">
      <SegmentedControl label="Billing interval" value={interval} onChange={(v) => onChange(v as BillingInterval)} layout="fill">
        <SegmentedControlItem value="month" label={`Monthly · ${m(p.month)}/month`} />
        <SegmentedControlItem value="year" label={`Annual · ${m(p.year)}/year`} />
      </SegmentedControl>
      <Badge variant="success" label="Save 20 %" />
    </HStack>
  );
}

/** §9.10: warning banner inside the Plan card while the owner's email isn't verified. */
function VerifyEmailBanner({ title }: { title: string }) {
  return <Banner status="warning" title={title} description="Check your inbox for the link from RepairOS." endContent={<ResendEmailButton />} />;
}

function isEmailNotVerified(err: unknown): boolean {
  return isApiRequestError(err) && err.body.code === 'EMAIL_NOT_VERIFIED';
}

function SubscribeBlock({ d, note }: { d: BillingDetails; note?: ReactNode }) {
  const { shop } = useSession();
  const [interval, setInterval] = useState<BillingInterval>('month');
  const m = useMoneyIn(d.prices.currency);
  const amount = m(interval === 'month' ? d.prices.standard.month : d.prices.standard.year);
  const a = useAction(
    () => startCheckout(interval),
    (r) => {
      rememberReadOnlyBeforeCheckout(shop.id, d.mode === 'READ_ONLY');
      goTo(r.url);
    },
  );
  const verify = useEmailVerified();
  return (
    <VStack gap={3}>
      <IntervalChoice d={d} interval={interval} onChange={setInterval} />
      <Text type="supporting" color="secondary">
        {chargeNote(d, amount, shop.locale)}
      </Text>
      {note}
      {/* Spec sprint7 §9.10 (G5): Subscribe waits for a verified email; a 403 from another tab shows the same banner. */}
      {!verify.verified || isEmailNotVerified(a.error) ? <VerifyEmailBanner title="Verify your email to subscribe" /> : null}
      <HStack>
        <Button
          label={a.busy ? 'Opening checkout…' : 'Subscribe'}
          variant="primary"
          isLoading={a.busy}
          isDisabled={!d.actions.subscribe || !verify.verified}
          tooltip={verify.gateTooltip}
          onClick={a.run}
        />
      </HStack>
      {isEmailNotVerified(a.error) ? null : <InlineError error={a.error} />}
    </VStack>
  );
}

function SwitchToAnnualDialog({ d, onClose }: { d: BillingDetails; onClose: () => void }) {
  const m = useMoneyIn(d.prices.currency);
  const showToast = useToast();
  const refresh = useRefreshBilling();
  const extra = d.seats.extra;
  const yearTotal = d.prices.standard.year + extra * d.prices.extraUser.year;
  // G11: the exact amount today from the preview; while it loads or if it fails, the copy without the credit.
  const preview = usePlanPreview(true);
  const p = preview.data;
  const chargeText = p
    ? `You'll be charged ${m(p.amountDueNowMinor)} today${p.creditMinor ? ` (${m(p.nextAmountMinor)} minus a ${m(p.creditMinor)} credit for the unused part of this month)` : ''}.`
    : `You'll be charged ${m(yearTotal)} today, minus a credit for the unused part of this month.`;
  const a = useAction(
    () =>
      switchToAnnual().catch((err: unknown) => {
        // Declined: nothing changed; refresh so the page shows the plan as it still is.
        if (errorCode(err) === 'BILLING_PAYMENT_FAILED') void refresh();
        throw err;
      }),
    async () => {
      await refresh();
      showToast({ body: 'Switched to annual billing.' });
      onClose();
    },
  );
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Switch to annual billing?" />
      <VStack gap={4} padding={5}>
        <MetadataList label={{ position: 'start', width: 120 }}>
          <MetadataListItem label="Now">{`${m(d.prices.standard.month)} a month${extra ? ` (+ ${m(extra * d.prices.extraUser.month)} for ${extra} extra users)` : ''}`}</MetadataListItem>
          <MetadataListItem label="Annual">{`${m(d.prices.standard.year)} a year${extra ? ` (+ ${m(extra * d.prices.extraUser.year)} for ${extra} extra users)` : ''}`}</MetadataListItem>
        </MetadataList>
        <Text aria-live="polite">{chargeText}</Text>
        <Text type="supporting" color="secondary">
          Switching back to monthly needs support.
        </Text>
        <InlineError error={a.error} />
        <HStack gap={2} hAlign="end">
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <Button label="Switch to annual" variant="primary" isLoading={a.busy} onClick={a.run} />
        </HStack>
      </VStack>
    </Dialog>
  );
}

function PlanSection({ d }: { d: BillingDetails }) {
  const { shop, me } = useSession();
  const m = useMoneyIn(d.prices.currency);
  const showToast = useToast();
  const refresh = useRefreshBilling();
  const [annual, setAnnual] = useState(false);
  const verify = useEmailVerified();
  const date = (iso: string | null, y = true) => (iso ? billingDate(iso, shop.locale, y) : '');
  const resume = useAction(resumeSubscription, async () => {
    await refresh();
    showToast({ body: `Subscription resumed.${d.nextPayment ? ` Next payment ${m(d.nextPayment.amountMinor)} on ${date(d.nextPayment.date)}.` : ''}` });
  });
  const isPK = d.priceRegion === 'PK';
  const included = (
    <List density="compact">
      <ListItem label="1 location" />
      <ListItem label={`${INCLUDED_SEATS} users included`} />
      <ListItem label={isPK ? "WhatsApp updates; SMS isn't available in Pakistan yet" : '300 SMS a month'} />
      <ListItem label="Free updates and support" />
    </List>
  );
  const extraNote = d.seats.extra ? ` (incl. ${d.seats.extra} extra user${d.seats.extra === 1 ? '' : 's'})` : '';
  const live = (
    <MetadataList label={{ position: 'start', width: 160 }}>
      <MetadataListItem label="Status">
        <BillingStatusText status={{ ...d, status: d.effectiveStatus, nextPaymentDate: d.nextPayment?.date ?? null }} />
      </MetadataListItem>
      <MetadataListItem label="Billing">{d.interval === 'year' ? 'Annual' : 'Monthly'}</MetadataListItem>
      {d.nextPayment ? <MetadataListItem label="Next payment">{`${m(d.nextPayment.amountMinor)} on ${date(d.nextPayment.date)}${extraNote}`}</MetadataListItem> : null}
      <MetadataListItem label="Billing email">{me.user.email}</MetadataListItem>
    </MetadataList>
  );
  // BUG-S6-02: driven by the API's flags, not the status name: any live subscription set to cancel at period end
  // (ACTIVE, TRIALING with a subscription, PAST_DUE in grace) gets "ends on" + Resume.
  const cancelScheduled = d.mode === 'FULL' && d.cancelAtPeriodEnd && (d.hasSubscription || d.actions.resume);
  const endsOn = cancelScheduled ? (
    <VStack gap={3}>
      <Banner status="warning" title={`Your subscription ends on ${date(d.cancelAt ?? d.currentPeriodEnd)}. Everything works until then.`} />
      <HStack gap={2} wrap="wrap">
        <Button label="Resume subscription" variant="primary" isLoading={resume.busy} onClick={resume.run} isDisabled={!d.actions.resume} />
        <ManageBillingButton />
      </HStack>
      <InlineError error={resume.error} />
    </VStack>
  ) : null;
  let block: ReactNode;
  const s = d.effectiveStatus;
  if (d.provider === 'none') {
    block = <Banner status="info" title="Billing is switched off on this server. Every shop has full access." />;
  } else if (s === 'COMPLIMENTARY') {
    block = (
      <VStack gap={1}>
        <Text>{`Complimentary · ${d.complimentaryUntil ? `until ${date(d.complimentaryUntil)}` : 'no end date'}`}</Text>
        <Text type="supporting" color="secondary">
          Set up by RepairOS support. Nothing to pay.
        </Text>
        {d.actions.subscribe ? <SubscribeBlock d={d} /> : null}
      </VStack>
    );
  } else if (s === 'COMPLIMENTARY_ENDED') {
    // G10: read-only, nothing self-serve beyond subscribing.
    block = (
      <VStack gap={3}>
        <Banner status="warning" title={`Read-only since ${date(d.readOnlySince)}. The complimentary period has ended.`} />
        {d.actions.subscribe ? <SubscribeBlock d={d} /> : null}
      </VStack>
    );
  } else if (s === 'TRIALING' && !d.hasSubscription) {
    const t = d.trial;
    block = (
      <VStack gap={3}>
        {t ? (
          <>
            <ProgressBar label="Trial" value={t.daysUsed} max={t.daysUsed + t.daysLeft} hasValueLabel formatValueLabel={() => `${t.daysLeft} day${t.daysLeft === 1 ? '' : 's'} left`} />
            <Text>{`Your trial ends on ${date(t.endsAt)} at midnight.`}</Text>
          </>
        ) : null}
        <SubscribeBlock d={d} />
      </VStack>
    );
  } else if (s === 'TRIALING') {
    block = (
      <VStack gap={3}>
        <Text>{`Subscribed · ${d.interval === 'year' ? 'Annual' : 'Monthly'}.${d.nextPayment ? ` Your first payment of ${m(d.nextPayment.amountMinor)} is on ${date(d.nextPayment.date, false)}, when your trial ends.` : ''}`}</Text>
        {endsOn ?? (
          <HStack gap={2} wrap="wrap">
            <ManageBillingButton />
            {d.actions.switchToAnnual ? <Button label="Switch to annual" variant="ghost" isDisabled={!verify.verified} tooltip={verify.gateTooltip} onClick={() => setAnnual(true)} /> : null}
          </HStack>
        )}
      </VStack>
    );
  } else if (s === 'ACTIVE' && endsOn) {
    block = (
      <VStack gap={3}>
        {live}
        {endsOn}
      </VStack>
    );
  } else if (s === 'ACTIVE') {
    block = (
      <VStack gap={3}>
        {live}
        {d.interval === 'year' ? (
          <Text type="supporting" color="secondary">
            To switch back to monthly, contact support.
          </Text>
        ) : null}
        <HStack gap={2} wrap="wrap">
          <ManageBillingButton />
          {d.actions.switchToAnnual ? <Button label="Switch to annual" variant="ghost" isDisabled={!verify.verified} tooltip={verify.gateTooltip} onClick={() => setAnnual(true)} /> : null}
        </HStack>
      </VStack>
    );
  } else if (s === 'UNPAID' || (d.reason === 'PAYMENT_FAILED' && d.mode === 'READ_ONLY')) {
    // BUG-S6-03: before the PAST_DUE branch, so a PAST_DUE shop past its grace (read-only) gets this copy.
    block = (
      <VStack gap={3}>
        <Banner status="warning" title={`Read-only since ${date(d.readOnlySince)}. The last payment failed.`} />
        <HStack>
          <ManageBillingButton variant="primary" label="Update card" />
        </HStack>
      </VStack>
    );
  } else if (s === 'PAST_DUE') {
    block = (
      <VStack gap={3}>
        <Banner status="warning" title={`Payment failed · update your card by ${date(d.graceEndsAt, false)} to avoid read-only mode.`} />
        <Text type="supporting" color="secondary">
          Stripe retries the payment automatically and emails you.
        </Text>
        <HStack>
          <ManageBillingButton variant="primary" label="Update card" />
        </HStack>
        {endsOn}
      </VStack>
    );
  } else if (s === 'TRIAL_ENDED') {
    block = (
      <VStack gap={3}>
        <Banner status="warning" title={`Read-only since ${date(d.readOnlySince)}. Your trial has ended.`} />
        <SubscribeBlock d={d} />
      </VStack>
    );
  } else {
    // CANCELED
    block = (
      <VStack gap={3}>
        <Banner status="warning" title={`Read-only since ${date(d.readOnlySince)}. Your subscription ended.`} />
        <SubscribeBlock
          d={d}
          note={
            <Text type="supporting" color="secondary">
              Resubscribing starts a new subscription today. The free trial isn&apos;t repeated.
            </Text>
          }
        />
      </VStack>
    );
  }
  return (
    <Section id="plan" title="Plan">
      <Card padding={5}>
        <VStack gap={4}>
          <VStack gap={1}>
            <Heading level={3}>Standard</Heading>
            <Text>{`${m(d.prices.standard.month)} a month, or ${m(d.prices.standard.year)} a year`}</Text>
            <Text type="supporting" color="secondary">
              + tax where applicable
            </Text>
          </VStack>
          {included}
          {block}
        </VStack>
      </Card>
      {annual ? <SwitchToAnnualDialog d={d} onClose={() => setAnnual(false)} /> : null}
    </Section>
  );
}

// ---------- Users ----------

function UsersSection({ status, d }: { status: BillingStatusResponse; d: BillingDetails | null }) {
  const { shop } = useSession();
  const showToast = useToast();
  const refresh = useRefreshBilling();
  const { seats } = status;
  const [extra, setExtra] = useState<number>(seats.extra);
  const [confirm, setConfirm] = useState(false);
  const [stale, setStale] = useState(false);
  const atLimit = seats.used >= seats.limit;
  const a = useAction(
    () =>
      updateSeats(extra, d!.version).catch((err: unknown) => {
        // STALE_RECORD: another tab changed the seats; show the server value and say so.
        if (errorCode(err) === 'STALE_RECORD') {
          setStale(true);
          setExtra(seats.extra);
          setConfirm(false);
          void refresh();
        }
        // Declined charge for more users: nothing changed, so go back to the current number.
        if (errorCode(err) === 'BILLING_PAYMENT_FAILED') {
          setExtra(seats.extra);
          setConfirm(false);
          void refresh();
        }
        throw err;
      }),
    async () => {
      setConfirm(false);
      await refresh();
      showToast({ body: `You now have ${INCLUDED_SEATS + extra} users` });
    },
  );
  const m = d ? (n: number) => formatMoney(n, { currency: d.prices.currency, locale: shop.locale }) : null;
  const perUser = d ? (d.interval === 'year' ? d.prices.extraUser.year : d.prices.extraUser.month) : 0;
  const base = d ? (d.interval === 'year' ? d.prices.standard.year : d.prices.standard.month) : 0;
  const per = d?.interval === 'year' ? 'a year' : 'a month';
  const diff = extra - seats.extra;
  const seatsInUse = errorCode(a.error) === 'SEATS_IN_USE';
  // G12: the prorated amount today, asked for when the confirm opens; without it the copy has no amount.
  const preview = useSeatsPreview(extra, confirm && diff > 0 && !!d?.actions.changeSeats);
  const dueNow = preview.data && m ? preview.data.amountDueNowMinor : null;
  return (
    <Section id="users" title="Users">
      <ProgressBar
        label="Users"
        value={seats.used}
        max={seats.limit}
        hasValueLabel
        formatValueLabel={() => `${seats.used} of ${seats.limit} used`}
        variant={atLimit ? 'warning' : undefined}
      />
      <Text type="supporting" color="secondary">{`Active staff and pending invites count. ${INCLUDED_SEATS} users are included.`}</Text>
      <HStack>
        <Link href="/settings/staff">Manage staff</Link>
      </HStack>
      {!d ? null : d.mode === 'READ_ONLY' ? (
        <Text type="supporting" color="secondary">
          Users don&apos;t matter while the shop is read-only.
        </Text>
      ) : !d.actions.changeSeats ? (
        <Text type="supporting" color="secondary">
          Extra users are available after you subscribe.
        </Text>
      ) : (
        <VStack gap={3}>
          {stale ? <Banner status="info" title="Users were changed in another tab. Check the new number." isDismissable onDismiss={() => setStale(false)} /> : null}
          <HStack gap={3} vAlign="end" wrap="wrap">
            <NumberInput
              label="Extra users"
              description={`+ ${m!(perUser)} ${per} each`}
              isIntegerOnly
              min={0}
              max={d.maxExtraSeats}
              width={120}
              value={extra}
              onChange={(v) => setExtra(Math.max(0, Math.min(d.maxExtraSeats, v ?? 0)))}
              status={seatsInUse ? { type: 'error', message: errorMessage(a.error) } : undefined}
            />
            <Button label="Update users" variant="secondary" isDisabled={diff === 0} onClick={() => setConfirm(true)} />
          </HStack>
          <Text>{`Your plan: ${INCLUDED_SEATS + extra} users · ${m!(base + extra * perUser)} ${per}`}</Text>
          {seatsInUse ? (
            <HStack>
              <Link href="/settings/staff">Manage staff</Link>
            </HStack>
          ) : (
            <InlineError error={errorCode(a.error) === 'STALE_RECORD' ? null : a.error} />
          )}
          <AlertDialog
            isOpen={confirm}
            onOpenChange={setConfirm}
            title={diff > 0 ? `Add ${diff} user${diff === 1 ? '' : 's'}?` : `Remove ${-diff} extra user${diff === -1 ? '' : 's'}?`}
            description={
              diff > 0
                ? `${m!(diff * perUser)} ${per} more. ${dueNow !== null ? `You'll be charged ${m!(dueNow)} now` : "You'll be charged now"} for the rest of this billing period.`
                : "You'll get a credit on your next invoice."
            }
            actionLabel={diff > 0 ? `Add ${diff} user${diff === 1 ? '' : 's'}` : diff === -1 ? 'Remove user' : 'Remove users'}
            cancelLabel="Cancel"
            onAction={a.run}
            isActionLoading={a.busy}
          />
        </VStack>
      )}
    </Section>
  );
}

// ---------- SMS ----------

/*
 * The bundle return compares credits with the count before checkout. The fake provider (and a fast webhook) grants the
 * credits before the browser is back, so "before" is remembered when the owner leaves, not read on return.
 */
const CREDITS_BEFORE_KEY = (shopId: string) => `repairos.smsCreditsBefore:${shopId}`;

function rememberCreditsBefore(shopId: string, credits: number) {
  try {
    window.sessionStorage.setItem(CREDITS_BEFORE_KEY(shopId), String(credits));
  } catch {
    // storage off: the return falls back to the credits on arrival
  }
}

const READ_ONLY_BEFORE_KEY = (shopId: string) => `repairos.readOnlyBeforeCheckout:${shopId}`;

function rememberReadOnlyBeforeCheckout(shopId: string, readOnly: boolean) {
  try {
    window.sessionStorage.setItem(READ_ONLY_BEFORE_KEY(shopId), readOnly ? '1' : '0');
  } catch {
    // storage off
  }
}

function takeWasReadOnly(shopId: string): boolean | null {
  try {
    const raw = window.sessionStorage.getItem(READ_ONLY_BEFORE_KEY(shopId));
    window.sessionStorage.removeItem(READ_ONLY_BEFORE_KEY(shopId));
    return raw === null ? null : raw === '1';
  } catch {
    return null;
  }
}

function takeCreditsBefore(shopId: string): number | null {
  try {
    const raw = window.sessionStorage.getItem(CREDITS_BEFORE_KEY(shopId));
    window.sessionStorage.removeItem(CREDITS_BEFORE_KEY(shopId));
    return raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

function SmsSection({ status, d, returnBanner }: { status: BillingStatusResponse; d: BillingDetails | null; returnBanner: ReactNode }) {
  const verify = useEmailVerified();
  const { sms } = status;
  const { shop } = useSession();
  const pct = sms.allowance ? sms.used / sms.allowance : 0;
  const a = useAction(startSmsBundleCheckout, (r) => {
    rememberCreditsBefore(shop.id, sms.credits);
    goTo(r.url);
  });
  const isPK = (d?.priceRegion ?? shop.country) === 'PK';
  const reset = new Date();
  const next = new Date(Date.UTC(reset.getUTCFullYear(), reset.getUTCMonth() + 1, 1)).toISOString();
  const bundle = d?.smsBundle;
  return (
    <Section id="sms" title="SMS">
      {returnBanner}
      <ProgressBar
        label="SMS this month"
        value={Math.min(sms.used, sms.allowance)}
        max={Math.max(1, sms.allowance)}
        hasValueLabel
        formatValueLabel={() => `${sms.used.toLocaleString()} of ${sms.allowance.toLocaleString()}`}
        variant={pct >= 1 ? 'error' : pct >= 0.8 ? 'warning' : undefined}
      />
      {sms.credits > 0 ? <Text>{`Bundle credits: ${sms.credits.toLocaleString()} left`}</Text> : null}
      <Text type="supporting" color="secondary">{`The allowance resets on ${billingDate(next, shop.locale)}. Credits are used after the allowance and don't expire.`}</Text>
      {!d ? null : isPK ? (
        <Text>SMS bundles aren&apos;t available in Pakistan yet. WhatsApp messages don&apos;t use SMS.</Text>
      ) : d.mode === 'READ_ONLY' ? (
        <Text type="supporting" color="secondary">
          SMS sending is paused while the shop is read-only. Your credits are kept.
        </Text>
      ) : bundle && bundle.amountMinor !== null ? (
        <HStack>
          <Button
            label={`Buy ${bundle.segments.toLocaleString()} SMS · ${formatMoney(bundle.amountMinor, { currency: d.prices.currency, locale: shop.locale })}`}
            variant="secondary"
            isLoading={a.busy}
            isDisabled={!d.actions.buySmsBundle || !verify.verified}
            tooltip={!verify.verified ? verify.gateTooltip : !d.actions.buySmsBundle ? 'Subscribe to buy SMS bundles.' : undefined}
            onClick={a.run}
          />
        </HStack>
      ) : null}
      <InlineError error={a.error} />
      <HStack>
        <Link href="/settings/notifications">Message log</Link>
      </HStack>
    </Section>
  );
}

// ---------- Return handling (§10.2, §10.4) ----------

type CheckoutState = 'syncing' | 'subscribed' | 'processing' | 'slow' | 'failed' | 'sync-error' | 'cancelled' | null;

function CheckoutReturn({ state, wasReadOnly, d, onRetrySync, onDone }: { state: CheckoutState; wasReadOnly: boolean; d: BillingDetails | null; onRetrySync: () => void; onDone: () => void }) {
  const ref = useRef<HTMLElement>(null);
  const { shop } = useSession();
  useEffect(() => {
    ref.current?.focus();
  }, [state]);
  if (!state) return null;
  const m = d ? (n: number) => formatMoney(n, { currency: d.prices.currency, locale: shop.locale }) : null;
  const tryAgain = <SubscribeAgainButton />;
  let body: ReactNode;
  switch (state) {
    case 'syncing':
      body = (
        <HStack gap={3} vAlign="center">
          <Spinner size="md" label="Confirming" />
          <VStack gap={1}>
            <Heading level={2}>Confirming your subscription…</Heading>
            <Text type="supporting" color="secondary">
              This takes a few seconds.
            </Text>
          </VStack>
        </HStack>
      );
      break;
    case 'subscribed': {
      const first =
        d?.nextPayment && m
          ? d.effectiveStatus === 'TRIALING'
            ? `Standard plan · ${d.interval === 'year' ? 'Annual' : 'Monthly'}. Your first payment of ${m(d.nextPayment.amountMinor)} is on ${billingDate(d.nextPayment.date, shop.locale)}, when your trial ends.`
            : `Standard plan · ${d.interval === 'year' ? 'Annual' : 'Monthly'}. Next payment ${billingDate(d.nextPayment.date, shop.locale, true)}.`
          : 'Standard plan.';
      body = (
        <EmptyState
          headingLevel={2}
          icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />}
          title="You're subscribed. Thank you!"
          description={`${first}${wasReadOnly ? ' Everything is unlocked.' : ''}`}
          actions={
            <HStack gap={2}>
              <Button label="Back to dashboard" variant="primary" href="/" />
              <Button label="Done" variant="ghost" onClick={onDone} />
            </HStack>
          }
        />
      );
      break;
    }
    case 'processing':
      body = (
        <HStack gap={3} vAlign="center">
          <Spinner size="md" label="Processing" />
          <VStack gap={1}>
            <Heading level={2}>Payment processing…</Heading>
            <Text type="supporting" color="secondary" aria-live="polite">
              We&apos;ll update this page as soon as Stripe confirms. You can keep working.
            </Text>
          </VStack>
        </HStack>
      );
      break;
    case 'slow':
      body = (
        <Banner
          status="info"
          title="Your payment is still processing"
          description="Stripe will email you when it's done, and RepairOS unlocks automatically. You can close this page."
          endContent={<Button label="Check again" variant="ghost" size="sm" onClick={onRetrySync} />}
        />
      );
      break;
    case 'failed':
      body = <Banner status="warning" title="The payment didn't go through" description="Nothing was charged. Try another card." endContent={tryAgain} />;
      break;
    case 'sync-error':
      body = (
        <Banner
          status="warning"
          title="We couldn't confirm the payment yet"
          description="If you paid, it will show here within a few minutes."
          endContent={<Button label="Try again" size="sm" variant="secondary" onClick={onRetrySync} />}
        />
      );
      break;
    case 'cancelled':
      body = <Banner status="info" title="No change. You can subscribe any time." isDismissable onDismiss={onDone} />;
      break;
  }
  return (
    <Card padding={6} ref={ref as never} tabIndex={-1} data-checkout-return={state}>
      {body}
    </Card>
  );
}

function SubscribeAgainButton() {
  const a = useAction(() => startCheckout('month'), (r) => goTo(r.url));
  return <Button label="Try again" size="sm" variant="primary" isLoading={a.busy} onClick={a.run} />;
}

const POLL_MS = 3000;
const POLL_MAX_MS = 60_000;

function useCheckoutReturn(isOwner: boolean, d: BillingDetails | null) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const refresh = useRefreshBilling();
  const { shop } = useSession();
  const checkout = params.get('checkout');
  const bundle = params.get('bundle');
  const sessionId = params.get('session_id');
  // Initial state straight from the return URL (no setState in the effect).
  const [state, setState] = useState<CheckoutState>(() => (!isOwner ? null : checkout === 'cancelled' ? 'cancelled' : checkout === 'success' ? 'syncing' : null));
  const [bundleState, setBundleState] = useState<'adding' | 'added' | 'late' | 'cancelled' | null>(() => (!isOwner ? null : bundle === 'cancelled' ? 'cancelled' : bundle === 'success' ? 'adding' : null));
  // "Everything is unlocked": the fake provider (and a fast webhook) applies the subscription before the browser is
  // back, so read-only is remembered when the owner leaves for checkout; arrival state is the fallback.
  const [wasReadOnly] = useState(() => takeWasReadOnly(shop.id) ?? d?.mode === 'READ_ONLY');
  const started = useRef(false);
  const poll = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pollStatus = (startedAt: number, done: (s: BillingStatusResponse) => boolean, onTimeout: () => void, onOk: () => void) => {
    poll.current = setTimeout(() => {
      fetchBillingStatus()
        .then((s) => {
          if (done(s)) {
            void refresh();
            onOk();
          } else if (Date.now() - startedAt > POLL_MAX_MS) onTimeout();
          else pollStatus(startedAt, done, onTimeout, onOk);
        })
        .catch(() => (Date.now() - startedAt > POLL_MAX_MS ? onTimeout() : pollStatus(startedAt, done, onTimeout, onOk)));
    }, POLL_MS);
  };

  const runSync = () =>
    (sessionId ? syncCheckout(sessionId) : Promise.reject(new Error('No session')))
      .then(async (s) => {
        await refresh();
        if (s.mode === 'FULL' && s.effectiveStatus !== 'TRIAL_ENDED' && s.effectiveStatus !== 'PAST_DUE' && s.effectiveStatus !== 'UNPAID') setState('subscribed');
        else if (s.effectiveStatus === 'PAST_DUE' || s.effectiveStatus === 'UNPAID') setState('failed');
        else {
          setState('processing');
          pollStatus(Date.now(), (x) => x.mode === 'FULL', () => setState('slow'), () => setState('subscribed'));
        }
      })
      .catch(() => setState('sync-error'));
  const sync = () => {
    setState('syncing');
    void runSync();
  };

  useEffect(() => {
    if (!isOwner || started.current) return;
    if (!checkout && !bundle) return;
    started.current = true;
    router.replace(pathname, { scroll: false });
    if (checkout === 'success') void runSync();
    if (bundle === 'success') {
      const before = takeCreditsBefore(shop.id) ?? d?.sms.credits ?? 0;
      // B2.3: sync grants a paid bundle at once when the webhook hasn't yet (idempotent); then poll for the credits.
      if (sessionId) void syncCheckout(sessionId).catch(() => undefined);
      pollStatus(
        Date.now() - POLL_MS,
        (s) => s.sms.credits > before,
        () => setBundleState('late'),
        () => setBundleState('added'),
      );
    }
    // No cleanup here: router.replace above clears `checkout`/`bundle`, which re-runs this effect, and a cleanup
    // would cancel the poll that just started. The unmount effect below stops it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner, checkout, bundle]);
  useEffect(
    () => () => {
      if (poll.current) clearTimeout(poll.current);
    },
    [],
  );

  const bundleBanner =
    bundleState === 'adding' ? (
      <Banner status="info" title="Adding your SMS credits…" endContent={<Spinner size="sm" label="Adding" />} />
    ) : bundleState === 'added' ? (
      <Banner status="success" title={`${(d?.smsBundle.segments ?? 1000).toLocaleString()} SMS credits added`} isDismissable onDismiss={() => setBundleState(null)} />
    ) : bundleState === 'late' ? (
      <Banner status="info" title="Payment received. Your credits appear within a few minutes." isDismissable onDismiss={() => setBundleState(null)} />
    ) : bundleState === 'cancelled' ? (
      <Banner status="info" title="No change. Nothing was charged." isDismissable onDismiss={() => setBundleState(null)} />
    ) : null;

  return { state, setState, sync, wasReadOnly, bundleBanner };
}

// ---------- Test controls (§11.3) ----------

function TestControls({ d }: { d: BillingDetails }) {
  const showToast = useToast();
  const refresh = useRefreshBilling();
  const [confirm, setConfirm] = useState(false);
  const end = useAction(
    () => runTestAction('end_trial_now'),
    async () => {
      setConfirm(false);
      await refresh();
      showToast({ body: 'Test: the trial has ended' });
    },
  );
  const skip = useAction(
    () => runTestAction('skip_past_due_14_days'),
    async () => {
      await refresh();
      showToast({ body: 'Test: 14 days of past due skipped' });
    },
  );
  const endComp = useAction(
    () => runTestAction('end_complimentary'),
    async () => {
      await refresh();
      showToast({ body: 'Test: the complimentary period has ended' });
    },
  );
  const credits = useAction(
    () => runTestAction('grant_credits', { segments: 1000 }),
    async () => {
      await refresh();
      showToast({ body: 'Test: 1,000 SMS credits added' });
    },
  );
  const t = d.test ?? ({} as Record<string, boolean>);
  return (
    <Card variant="muted" padding={5}>
      <VStack gap={3} as="section" aria-labelledby="test-title">
        <HStack gap={2} vAlign="center">
          <Heading level={2} id="test-title">
            Test controls
          </Heading>
          <Badge variant="warning" label="Staging only" />
        </HStack>
        <Text type="supporting" color="secondary">
          For testing billing states. Hidden in production.
        </Text>
        <HStack gap={2} wrap="wrap">
          <Button label="End trial now" variant="secondary" isDisabled={t.end_trial_now === false} onClick={() => setConfirm(true)} />
          <Button
            label="Skip 14 days of past due"
            variant="secondary"
            isDisabled={!t.skip_past_due_14_days}
            tooltip={!t.skip_past_due_14_days ? 'Only while a payment has failed' : undefined}
            isLoading={skip.busy}
            onClick={skip.run}
          />
          {t.end_complimentary ? (
            <Button label="End complimentary now" variant="secondary" isLoading={endComp.busy} onClick={endComp.run} />
          ) : null}
          {t.grant_credits ? <Button label="Add 1,000 SMS credits" variant="secondary" isLoading={credits.busy} onClick={credits.run} /> : null}
          <Button label="Open test portal" variant="ghost" href="/settings/billing/test-portal" />
        </HStack>
        <InlineError error={end.error ?? skip.error ?? endComp.error ?? credits.error} />
        <AlertDialog
          isOpen={confirm}
          onOpenChange={setConfirm}
          title="End the trial now?"
          description="The shop becomes read-only at once. Subscribe through the test checkout to unlock it."
          actionLabel="End trial"
          cancelLabel="Cancel"
          onAction={end.run}
          isActionLoading={end.busy}
        />
      </VStack>
    </Card>
  );
}

// ---------- Page ----------

function Header({ status, d }: { status: BillingStatusResponse; d: BillingDetails | null }) {
  const { shop } = useSession();
  const input = d
    ? { ...d, status: d.effectiveStatus, nextPaymentDate: d.nextPayment?.date ?? null }
    : { status: status.effectiveStatus, trialDaysLeft: status.trialDaysLeft, trialEndsAt: status.trialEndsAt };
  return (
    <VStack gap={2}>
      <Heading level={1}>Billing</Heading>
      <BillingStatusText status={input} size="lg" />
      <Text type="supporting" color="secondary">{`Standard plan for ${shop.name}. Each shop has its own subscription.`}</Text>
    </VStack>
  );
}

function PageSkeleton() {
  return (
    <VStack gap={6} maxWidth={640} aria-busy="true" aria-label="Loading billing">
      <Skeleton height={72} />
      <Skeleton height={240} index={1} />
      <Skeleton height={120} index={2} />
      <Skeleton height={120} index={3} />
    </VStack>
  );
}

function OwnerBilling() {
  const q = useBillingDetails(true);
  if (q.isPending) return <PageSkeleton />;
  if (q.isError) return <PageLoadError error={q.error} onRetry={() => void q.refetch()} />;
  return <OwnerBillingLoaded data={q.data} />;
}

function OwnerBillingLoaded({ data }: { data: BillingDetails }) {
  const { me } = useSession();
  const ret = useCheckoutReturn(true, data);
  const showTest = data.provider === 'fake' && !!me.deployment?.staging;
  return (
    <VStack gap={6} maxWidth={640}>
      <Header status={data} d={data} />
      <CheckoutReturn state={ret.state} wasReadOnly={ret.wasReadOnly} d={data} onRetrySync={ret.sync} onDone={() => ret.setState(null)} />
      <PlanSection d={data} />
      <UsersSection status={data} d={data} />
      <SmsSection status={data} d={data} returnBanner={ret.bundleBanner} />
      {data.hasStripeCustomer && data.provider !== 'none' ? (
        <Section id="details" title="Card, invoices and billing details">
          <Text>Your card, invoices, billing address and tax ID are managed securely by Stripe.</Text>
          <HStack>
            <ManageBillingButton />
          </HStack>
        </Section>
      ) : null}
      {showTest ? <TestControls d={data} /> : null}
    </VStack>
  );
}

function ManagerBilling() {
  const q = useBillingStatus(true);
  if (q.isPending) return <PageSkeleton />;
  if (q.isError) return <PageLoadError error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <VStack gap={6} maxWidth={640}>
      <Header status={q.data} d={null} />
      <Banner status="info" title="Only the shop owner can change billing." />
      <UsersSection status={q.data} d={null} />
      <SmsSection status={q.data} d={null} returnBanner={null} />
    </VStack>
  );
}

export function BillingPage() {
  const { me } = useSession();
  const owner = can(me.permissions, 'billing.manage');
  if (!owner && !can(me.permissions, 'settings.view')) return <NoAccess />;
  return (
    <>
      <title>Billing · RepairOS</title>
      <Suspense>{owner ? <OwnerBilling /> : <ManagerBilling />}</Suspense>
    </>
  );
}
