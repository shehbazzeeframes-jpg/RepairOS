'use client';

import { Link } from '@astryxdesign/core/Link';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { HELP_MARKET_LABELS, CountryCode } from '@repairos/contracts';
import { useCallback, useEffect, useState } from 'react';

export type MarketChoice = CountryCode | 'all';

const NAMES: Record<CountryCode, string> = { US: 'the US', GB: 'the UK', PK: 'Pakistan' };

function parseMarket(raw: string | null): MarketChoice {
  const r = CountryCode.safeParse((raw ?? '').toUpperCase());
  return r.success ? r.data : 'all';
}

/** `?market=` on help pages (U11): in-app links carry the shop's market; changes use replace. 'all' until mounted. */
export function useHelpMarket(): [MarketChoice, boolean, (m: MarketChoice) => void] {
  const [market, setMarketState] = useState<MarketChoice>('all');
  const [fromLink, setFromLink] = useState(false);
  useEffect(() => {
    const m = parseMarket(new URL(window.location.href).searchParams.get('market'));
    if (m === 'all') return;
    const id = window.setTimeout(() => {
      setMarketState(m);
      setFromLink(true);
    }, 0);
    return () => window.clearTimeout(id);
  }, []);
  const setMarket = useCallback((m: MarketChoice) => {
    setMarketState(m);
    const url = new URL(window.location.href);
    if (m === 'all') url.searchParams.delete('market');
    else url.searchParams.set('market', m);
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, []);
  return [market, fromLink, setMarket];
}

/** MarketFilter (spec §0.1, §4.1): "Show steps for" All · US · UK · Pakistan, or the in-app "Showing steps for…" line. */
export function MarketFilter({
  value,
  fromLink,
  onChange,
}: {
  value: MarketChoice;
  fromLink: boolean;
  onChange: (m: MarketChoice) => void;
}) {
  if (fromLink && value !== 'all') {
    return (
      <Text type="supporting" color="secondary">
        Showing steps for {NAMES[value]}.{' '}
        <Link
          href="?"
          onClick={(e) => {
            e.preventDefault();
            onChange('all');
          }}
        >
          Show all countries
        </Link>
      </Text>
    );
  }
  return (
    <SegmentedControl
      size="sm"
      label="Show steps for"
      value={value}
      onChange={(v) => onChange(v as MarketChoice)}
    >
      <SegmentedControlItem value="all" label="All" />
      {CountryCode.options.map((c) => (
        <SegmentedControlItem key={c} value={c} label={HELP_MARKET_LABELS[c]} />
      ))}
    </SegmentedControl>
  );
}
