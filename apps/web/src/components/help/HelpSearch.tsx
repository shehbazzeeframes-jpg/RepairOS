'use client';

import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { HELP_SEARCH_MIN_LENGTH, searchHelp, type HelpSearchEntry } from '@/lib/help/search';
import { useDebounced } from '@/lib/use-debounced';
import { useSiteSession } from '@/lib/site-session';
import { countLabel } from '@/lib/plural';

function replaceQuery(q: string) {
  const url = new URL(window.location.href);
  if (q) url.searchParams.set('q', q);
  else url.searchParams.delete('q');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

/**
 * Help search (spec §4.2, `library` narrow-in-place): typing replaces the bands below with results. `/` focuses the
 * field, Esc clears it, `?q=` keeps the query linkable (replace, no history entries).
 */
export function HelpSearch({
  entries,
  children,
}: {
  entries: HelpSearchEntry[];
  children: ReactNode;
}) {
  const { signedIn, config } = useSiteSession();
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query, 150);

  useEffect(() => {
    // Read after hydration (the page is static); deferred so it isn't a synchronous setState in the effect.
    const q = new URL(window.location.href).searchParams.get('q');
    if (!q) return;
    const id = window.setTimeout(() => setQuery(q), 0);
    return () => window.clearTimeout(id);
  }, []);
  useEffect(() => {
    replaceQuery(debounced.trim());
  }, [debounced]);
  useHotkeys([
    {
      keys: '/',
      onPress: () =>
        document
          .querySelector<HTMLInputElement>(
            'input[type="search"][data-help-search], [data-help-search] input',
          )
          ?.focus(),
    },
  ]);

  const active = debounced.trim().length >= HELP_SEARCH_MIN_LENGTH;
  const results = useMemo(
    () => (active ? searchHelp(entries, debounced) : []),
    [active, entries, debounced],
  );
  const market =
    typeof window === 'undefined' ? null : new URL(window.location.href).searchParams.get('market');
  const suffix = market ? `?market=${encodeURIComponent(market)}` : '';

  return (
    <VStack gap={8} hAlign="stretch">
      <VStack hAlign="center">
        <VStack width="100%" maxWidth={560}>
          <TextInput
            type="search"
            size="lg"
            width="100%"
            label="Search help"
            isLabelHidden
            placeholder="Search help, for example: printer, VAT, import"
            value={query}
            onChange={setQuery}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
            }}
            startIcon="search"
            data-help-search
          />
        </VStack>
      </VStack>
      {active ? (
        <VStack gap={3}>
          <Text aria-live="polite" color="secondary">
            {countLabel(results.length, 'article')} for “
            {debounced.trim()}”
          </Text>
          {results.length > 0 ? (
            <List hasDividers>
              {results.map((r) => (
                <ListItem
                  key={r.slug}
                  href={`/help/${r.slug}${suffix}`}
                  label={r.title}
                  description={
                    <Text type="supporting" color="secondary">
                      {r.summary}
                    </Text>
                  }
                  endContent={<Badge label={r.areaLabel} />}
                />
              ))}
            </List>
          ) : (
            <EmptyState
              isCompact
              headingLevel={2}
              title={`No articles match “${debounced.trim()}”`}
              description="Try another word, or contact support."
              actions={
                <>
                  <Button label="Clear search" variant="ghost" onClick={() => setQuery('')} />
                  {signedIn ? (
                    <Button label="Contact support" variant="secondary" href="/?support=1" />
                  ) : config.supportEmail ? (
                    <Button
                      label="Email support"
                      variant="secondary"
                      href={`mailto:${config.supportEmail}`}
                    />
                  ) : null}
                </>
              }
            />
          )}
        </VStack>
      ) : (
        children
      )}
    </VStack>
  );
}
