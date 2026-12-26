'use client';

import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { VStack } from '@astryxdesign/core/VStack';
import {
  PRICES_CONFIRMED,
  SITE_REGION_LABELS,
  SITE_REGION_NAMES,
  SiteRegion,
  parseSiteRegion,
  type BillingInterval,
} from '@repairos/contracts';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { siteCtas, useSiteSession } from '@/lib/site-session';
import {
  TAX_LINE,
  annualPerMonth,
  annualSavingPct,
  extraUserLine,
  fromPriceTail,
  planPrice,
  smsBundle,
  spokenPlanPrice,
} from '@/lib/site/prices';
import { CheckList, Faq } from './SiteParts';

const noopSubscribe = () => () => {};
/** False during the server render and hydration, true after: the region switch is enhanced from links (U8). */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
}

/**
 * The region shown: starts from the variant the proxy rewrote to (which already honours `?region=`), then follows the
 * switch. Changing it rewrites `?region=` with history.replaceState (no history entry, no cookie, U8); an unknown
 * `?region=` is removed the same way.
 */
export function useSiteRegion(): [SiteRegion, (r: SiteRegion) => void] {
  const { region: initial } = useSiteSession();
  const [region, setRegionState] = useState<SiteRegion>(initial);
  useEffect(() => {
    const url = new URL(window.location.href);
    const raw = url.searchParams.get('region');
    if (raw !== null && parseSiteRegion(raw) === null) {
      url.searchParams.delete('region');
      window.history.replaceState(
        window.history.state,
        '',
        `${url.pathname}${url.search}${url.hash}`,
      );
    }
  }, []);
  const setRegion = useCallback((r: SiteRegion) => {
    setRegionState(r);
    const url = new URL(window.location.href);
    url.searchParams.set('region', r);
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, []);
  return [region, setRegion];
}

/** RegionSwitch (§0.1): US / UK / Pakistan. Three links without JavaScript, a radio group with it. */
export function RegionSwitch({
  value,
  onChange,
  basePath,
}: {
  value: SiteRegion;
  onChange: (r: SiteRegion) => void;
  basePath: string;
}) {
  const hydrated = useHydrated();
  if (!hydrated) {
    return (
      <HStack gap={1} role="group" aria-label="Region">
        {SiteRegion.options.map((r) => (
          <Button
            key={r}
            label={SITE_REGION_LABELS[r]}
            href={`${basePath}?region=${r}`}
            variant={r === value ? 'secondary' : 'ghost'}
            size="sm"
            aria-current={r === value ? 'true' : undefined}
          />
        ))}
      </HStack>
    );
  }
  return (
    <SegmentedControl label="Region" value={value} onChange={(v) => onChange(v as SiteRegion)}>
      {SiteRegion.options.map((r) => (
        <SegmentedControlItem key={r} value={r} label={SITE_REGION_LABELS[r]} />
      ))}
    </SegmentedControl>
  );
}

function PriceCard({ region, interval }: { region: SiteRegion; interval: BillingInterval }) {
  const session = useSiteSession();
  const { primary } = siteCtas(session);
  const perMonth = interval === 'year' ? annualPerMonth(region) : null;
  return (
    <Card padding={6} maxWidth={480} width="100%">
      <VStack gap={4}>
        <Heading level={2}>Standard</Heading>
        <VStack gap={1}>
          <HStack gap={2} vAlign="end" aria-hidden="true">
            <Heading level={3} type="display-3">
              {planPrice(region, interval)}
            </Heading>
            <Text>{interval === 'month' ? 'a store a month' : 'a store a year'}</Text>
          </HStack>
          <VisuallyHidden>{spokenPlanPrice(region, interval)}</VisuallyHidden>
          {perMonth ? (
            <Text type="supporting" color="secondary">
              Same as {perMonth} a month
            </Text>
          ) : null}
          <Text type="supporting" color="secondary" aria-hidden="true">
            {TAX_LINE[region]}
          </Text>
        </VStack>
        <Button
          label={primary.label}
          href={primary.href}
          variant="primary"
          size="lg"
          width="100%"
        />
        {session.signedIn ? null : (
          <Text type="supporting" color="secondary">
            14-day free trial, no card required
          </Text>
        )}
      </VStack>
    </Card>
  );
}

const INCLUDED = (region: SiteRegion) => [
  '1 location',
  '5 users',
  'Unlimited tickets, customers and inventory',
  'Point of sale and register',
  region === 'pk' ? 'WhatsApp customer updates' : '300 SMS a month',
  'Email notifications',
  'Reports and CSV export',
  'Free updates and support',
];

const TAX_FAQ: Record<SiteRegion, string> = {
  us: 'Prices exclude sales tax. Tax is added where it applies.',
  uk: 'Prices exclude VAT. VAT is added at checkout.',
  pk: 'Prices exclude tax and are billed in US dollars.',
};

export function pricingFaq(region: SiteRegion): [string, string][] {
  return [
    [
      'How does the free trial work?',
      "You get 14 days with everything included. No card needed. Subscribe any time during the trial; you're charged when it ends.",
    ],
    [
      "What happens if I don't subscribe?",
      'RepairOS becomes read-only. Nothing is deleted. You can still see, print and export everything, and subscribe to unlock it.',
    ],
    ['Can I cancel any time?', 'Yes. You keep access until the end of the period you paid for.'],
    ['Can I get my data out?', 'Yes. Export reports and customer data as CSV whenever you want.'],
    ['Is tax included?', TAX_FAQ[region]],
  ];
}

/** Pricing page body (MK2, §2.4): region and interval switches, the plan card, what's included, extras. */
export function PricingView() {
  const session = useSiteSession();
  const [region, setRegion] = useSiteRegion();
  const [interval, setInterval] = useState<BillingInterval>('month');
  const sms = smsBundle(region);
  return (
    <VStack gap={8} hAlign="stretch">
      <VStack gap={2} hAlign="center">
        <Heading level={1} justify="center">
          One plan. Everything included.
        </Heading>
        <Text color="secondary" justify="center">
          Each shop has its own subscription. No setup fee.
        </Text>
      </VStack>
      <VStack gap={3} hAlign="center">
        <RegionSwitch value={region} onChange={setRegion} basePath="/pricing" />
        <Text type="supporting" color="secondary" justify="center" aria-live="polite">
          Showing prices for {SITE_REGION_NAMES[region]}. You&apos;re billed by your shop&apos;s
          country.
        </Text>
        {session.signedIn ? (
          <Text type="supporting" color="secondary" justify="center">
            Your subscription uses your shop&apos;s country. See Settings → Billing.
          </Text>
        ) : null}
        <HStack gap={2} vAlign="center">
          <SegmentedControl
            label="Billing interval"
            value={interval}
            onChange={(v) => setInterval(v as BillingInterval)}
          >
            <SegmentedControlItem value="month" label="Monthly" />
            <SegmentedControlItem
              value="year"
              label={`Annual, save ${annualSavingPct(region)} %`}
            />
          </SegmentedControl>
          <Badge label={`Save ${annualSavingPct(region)} %`} variant="success" aria-hidden="true" />
        </HStack>
      </VStack>
      <Grid columns={{ minWidth: 320, max: 2 }} gap={8} align="start">
        <PriceCard region={region} interval={interval} />
        <VStack gap={3}>
          <Heading level={2}>What&apos;s included</Heading>
          <CheckList items={INCLUDED(region)} />
        </VStack>
      </Grid>
      <VStack gap={3}>
        <Heading level={2}>Extras</Heading>
        <Table aria-label="Extras" density="compact">
          <TableHeader>
            <TableRow>
              <TableHeaderCell scope="col">Extra</TableHeaderCell>
              <TableHeaderCell scope="col">Price</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>Extra user</TableCell>
              <TableCell>{extraUserLine(region)}</TableCell>
            </TableRow>
            {sms ? (
              <TableRow>
                <TableCell>{sms.segments.toLocaleString('en-US')} SMS</TableCell>
                <TableCell>{sms.price}, one-off, credits don&apos;t expire</TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
        {sms ? null : (
          <Text>
            SMS bundles aren&apos;t available in Pakistan yet. WhatsApp updates are included.
          </Text>
        )}
      </VStack>
      <Faq items={pricingFaq(region)} />
    </VStack>
  );
}

/** Home and features price band (§2.2): "From $50 a store a month" by region, "Preview price" until confirmed. */
export function PriceBand({ basePath = '/' }: { basePath?: string }) {
  const [region, setRegion] = useSiteRegion();
  return (
    <Card variant="muted" padding={6}>
      <VStack gap={3} hAlign="start">
        <Heading level={2}>Simple pricing</Heading>
        <RegionSwitch value={region} onChange={setRegion} basePath={basePath} />
        <Text size="lg" aria-live="polite">
          From <Text weight="bold">{planPrice(region, 'month')}</Text> {fromPriceTail(region)}
        </Text>
        {PRICES_CONFIRMED ? null : (
          <Text type="supporting" color="secondary">
            Preview price
          </Text>
        )}
        <Button
          label="See what's included"
          variant="secondary"
          href={`/pricing?region=${region}`}
        />
      </VStack>
    </Card>
  );
}
