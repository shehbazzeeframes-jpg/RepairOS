'use client';

/*
 * Fake provider pages (spec sprint6 §11, R2, BL11), only when `me.deployment.billingProvider === 'fake'`; otherwise
 * NotFoundView. Never styled like Stripe (D16).
 *
 * Contract (apps/api/src/billing: fake.provider.ts, billing.controller.ts, billing.service.ts):
 *   the API's checkout URL is /settings/billing/test-checkout?session=<signed id>
 *   GET  /api/billing/test/checkout?session=… → FakeCheckoutSession (kind, interval, amount, firstChargeAt, expired,
 *        successUrl, cancelUrl); 404 when the session is not this shop's
 *   Pay   → POST /api/billing/test/checkout_pay {sessionId} (bundle: sms_bundle_pay) → { redirectUrl } → go there
 *   Fails → POST /api/billing/test/checkout_fail {sessionId} → { declined: true }: G8, an immediate decline, the page stays
 *   Expired → `expired: true` from the GET, or 409 from the POST → "This test checkout has expired"
 *   Portal actions → POST /api/billing/test/<action> {} → FakeBillingActionResult; then billing + me are refetched.
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { type FakeBillingAction } from '@repairos/contracts';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { NotFoundView } from '@/components/NotFoundView';
import { PageLoadError } from '@/components/PageStates';
import { isApiRequestError } from '@/lib/api';
import { billingDate } from '@/lib/billing';
import { goTo, runTestAction, useBillingDetails, useFakeCheckoutSession, useRefreshBilling } from '@/lib/billing-api';
import { errorMessage } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import { useSession } from '@/lib/shop-context';
import { BillingStatusText } from './BillingBanner';

function useIsFake() {
  const { me } = useSession();
  return me.deployment?.billingProvider === 'fake';
}

/** 404 (not this shop's session) and 409 (expired or replaced) both mean: start again from Billing. */
function isExpired(err: unknown) {
  return isApiRequestError(err) && [404, 409, 410].includes(err.status);
}

export function FakeCheckoutPage() {
  const fake = useIsFake();
  const params = useSearchParams();
  const { shop } = useSession();
  const session = params.get('session');
  const q = useFakeCheckoutSession(session, fake);
  const [busy, setBusy] = useState<'pay' | 'fail' | null>(null);
  const [declined, setDeclined] = useState(false);
  const [expiredNow, setExpiredNow] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!fake) return <NotFoundView />;

  const frame = (children: React.ReactNode) => (
    <HStack hAlign="center" padding={8}>
      <Card padding={6} maxWidth={480} width="100%">
        {children}
      </Card>
    </HStack>
  );
  const expired = !session || expiredNow || (q.isError && isExpired(q.error)) || q.data?.expired === true;
  if (expired)
    return frame(
      <EmptyState
        headingLevel={1}
        title="This test checkout has expired"
        description="Test checkouts last 30 minutes. Start again from the Billing page."
        actions={<Button label="Back to billing" variant="primary" href="/settings/billing" />}
      />,
    );
  if (q.isPending) return frame(<Skeleton height={240} />);
  if (q.isError) return frame(<PageLoadError error={q.error} onRetry={() => void q.refetch()} headingLevel={1} />);
  const c = q.data;
  const isBundle = c.kind === 'sms_bundle';
  const price = formatMoney(c.amountMinor, { currency: c.currency, locale: shop.locale });
  const firstCharge = c.firstChargeAt ? `${billingDate(c.firstChargeAt, shop.locale, true)} (end of trial)` : 'Today';

  const act = (kind: 'pay' | 'fail') => {
    setBusy(kind);
    setError(null);
    setDeclined(false);
    const action: FakeBillingAction = kind === 'fail' ? 'checkout_fail' : isBundle ? 'sms_bundle_pay' : 'checkout_pay';
    runTestAction(action, { sessionId: c.sessionId })
      .then((r) => {
        if (r.declined || kind === 'fail') {
          setBusy(null);
          setDeclined(true);
        } else goTo(r.redirectUrl ?? c.successUrl);
      })
      .catch((err) => {
        setBusy(null);
        if (isExpired(err)) setExpiredNow(true);
        else setError(err);
      });
  };

  return frame(
    <VStack gap={5}>
      <VStack gap={2}>
        <HStack>
          <Badge variant="warning" label="Test mode" />
        </HStack>
        <Heading level={1}>Test payment: no money moves</Heading>
      </VStack>
      <MetadataList label={{ position: 'start', width: 120 }}>
        <MetadataListItem label="For">{c.shopName}</MetadataListItem>
        {isBundle ? (
          <>
            <MetadataListItem label="Item">{`${(c.segments ?? 0).toLocaleString()} SMS segments`}</MetadataListItem>
            <MetadataListItem label="Price">{price}</MetadataListItem>
          </>
        ) : (
          <>
            <MetadataListItem label="Plan">{`Standard · ${c.interval === 'year' ? 'Annual' : 'Monthly'}`}</MetadataListItem>
            <MetadataListItem label="Price">{c.interval === 'year' ? `${price} a year` : `${price} a month`}</MetadataListItem>
            <MetadataListItem label="First charge">{firstCharge}</MetadataListItem>
          </>
        )}
      </MetadataList>
      {declined ? <Banner status="error" title="Test card declined. Nothing changed." /> : null}
      {error ? <Banner status="error" title={errorMessage(error)} /> : null}
      <VStack gap={2}>
        <Button label="Pay" variant="primary" width="100%" isLoading={busy === 'pay'} isDisabled={busy !== null} onClick={() => act('pay')} />
        <Button label="Payment fails" variant="secondary" width="100%" isLoading={busy === 'fail'} isDisabled={busy !== null} onClick={() => act('fail')} />
        <Button label="Cancel and go back" variant="ghost" width="100%" isDisabled={busy !== null} onClick={() => goTo(c.cancelUrl)} />
      </VStack>
    </VStack>,
  );
}

const PORTAL_ACTIONS: { action: FakeBillingAction; label: string; description: string; why: string; toast: string }[] = [
  {
    action: 'cancel_at_period_end',
    label: 'Cancel at period end',
    description: "Like cancelling in Stripe's portal. The shop keeps working until the period ends.",
    why: 'Only when the subscription is active',
    toast: 'Test: subscription cancels at the end of the period',
  },
  { action: 'resume', label: 'Resume', description: 'Undo the cancellation.', why: 'Only when the subscription is set to cancel', toast: 'Test: subscription resumed' },
  {
    action: 'make_next_payment_fail',
    label: 'Make the next payment fail',
    description: 'The subscription becomes past due. Owners see the payment-failed banner.',
    why: 'Only when the subscription is active',
    toast: 'Test: subscription is now past due',
  },
  { action: 'pay_failed_payment', label: 'Pay the failed payment', description: 'Back to active.', why: 'Only while a payment has failed', toast: 'Test: subscription is active again' },
  {
    action: 'end_period_now',
    label: 'End the period now',
    description: 'Jumps to the end of the billing period: a cancelled subscription ends and the shop becomes read-only.',
    why: 'Only with a subscription',
    toast: 'Test: the billing period has ended',
  },
];

export function FakePortalPage() {
  const fake = useIsFake();
  const { shop } = useSession();
  const showToast = useToast();
  const refresh = useRefreshBilling();
  const details = useBillingDetails(fake);
  const [busy, setBusy] = useState<FakeBillingAction | null>(null);
  if (!fake) return <NotFoundView />;
  const run = (a: (typeof PORTAL_ACTIONS)[number]) => {
    setBusy(a.action);
    runTestAction(a.action)
      .then(async () => {
        await refresh();
        showToast({ body: a.toast });
      })
      .catch((err) => showToast({ body: errorMessage(err), type: 'error' }))
      .finally(() => setBusy(null));
  };
  const d = details.data;
  const date = (iso: string | null) => (iso ? billingDate(iso, shop.locale, true) : '—');
  return (
    <VStack gap={6} maxWidth={640}>
      <title>Test billing portal · RepairOS</title>
      <VStack gap={1}>
        <HStack gap={2} vAlign="center">
          <Heading level={1}>Test billing portal</Heading>
          <Badge variant="warning" label="Test mode" />
        </HStack>
        <Text color="secondary">Change this shop&apos;s test subscription. No money moves.</Text>
      </VStack>
      {details.isPending ? (
        <Skeleton height={200} />
      ) : details.isError ? (
        <PageLoadError error={details.error} onRetry={() => void details.refetch()} />
      ) : d ? (
        <>
          <VStack gap={3} as="section" aria-labelledby="tp-state">
            <Heading level={2} id="tp-state">
              Current state
            </Heading>
            <MetadataList label={{ position: 'start', width: 180 }}>
              <MetadataListItem label="Status">
                <BillingStatusText status={{ ...d, status: d.effectiveStatus, nextPaymentDate: d.nextPayment?.date ?? null }} />
              </MetadataListItem>
              <MetadataListItem label="Interval">{d.interval === 'year' ? 'Annual' : d.interval === 'month' ? 'Monthly' : '—'}</MetadataListItem>
              <MetadataListItem label="Period ends">{date(d.currentPeriodEnd)}</MetadataListItem>
              <MetadataListItem label="Cancel at period end">{d.cancelAtPeriodEnd ? 'Yes' : 'No'}</MetadataListItem>
              <MetadataListItem label="Past due since">{date(d.pastDueSince)}</MetadataListItem>
              <MetadataListItem label="Extra users">{String(d.seats.extra)}</MetadataListItem>
              <MetadataListItem label="Credits">{d.sms.credits.toLocaleString()}</MetadataListItem>
            </MetadataList>
          </VStack>
          <VStack gap={3} as="section" aria-labelledby="tp-actions">
            <Heading level={2} id="tp-actions">
              Actions
            </Heading>
            <List hasDividers>
              {PORTAL_ACTIONS.map((a) => {
                const ok = d.test ? d.test[a.action] !== false : true;
                return (
                  <ListItem
                    key={a.action}
                    label={a.label}
                    description={a.description}
                    endContent={
                      <Button
                        label={a.label}
                        size="sm"
                        variant="secondary"
                        isLoading={busy === a.action}
                        isDisabled={!ok || (busy !== null && busy !== a.action)}
                        tooltip={!ok ? a.why : undefined}
                        onClick={() => run(a)}
                      />
                    }
                  />
                );
              })}
            </List>
          </VStack>
        </>
      ) : null}
      <HStack>
        <Button label="Back to billing" variant="ghost" href="/settings/billing" />
      </HStack>
    </VStack>
  );
}
