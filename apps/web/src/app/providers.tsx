'use client';

import { LinkProvider } from '@astryxdesign/core/Link';
import { Theme } from '@astryxdesign/core/theme';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import NextLink from 'next/link';
import { useState, type ReactNode } from 'react';
import { defaultThemeSlug, themes } from '../../astryx-themes';
import { ServiceBusyNotice } from '@/components/ServiceBusyNotice';
import { getRequestShopId, isApiRequestError } from '@/lib/api';
import { meQueryKey } from '@/lib/me';
import { watchActiveShop } from '@/lib/shop-cache';
import { noteServiceBusy } from '@/lib/service-busy';
import { noteShopChanged } from '@/lib/shop-changed';

function makeQueryClient() {
  // A 403 may mean the user's role or membership changed, and ACTIVE_SHOP_CHANGED that another tab
  // switched shop: re-read /api/me so the UI catches up (the shop-keyed frame then remounts).
  const onError = (error: unknown) => {
    // PERF-02: a 503 SERVICE_UNAVAILABLE shows the server's message as one calm notice (never an auto-retry of a write).
    if (noteServiceBusy(error)) return;
    if (
      isApiRequestError(error) &&
      (error.status === 403 ||
        // Sprint 7 (AS2.4): a 401 mid-session (revoked elsewhere, expired): re-read /me, and the session gate sends
        // the user to "You were signed out." (the /me 401 itself resolves to null, so this can't loop).
        error.status === 401 ||
        error.body.code === 'ACTIVE_SHOP_CHANGED' ||
        // Sprint 6 §8.3: the shop became read-only between requests; me.billing turns the banner and every
        // WriteButton on at once.
        error.status === 402 ||
        error.body.code === 'SHOP_READ_ONLY')
    ) {
      // The banner "You're now working in {shop}" (A13) survives the shell remount via this latch.
      if (error.body.code === 'ACTIVE_SHOP_CHANGED') noteShopChanged(getRequestShopId());
      // cancelRefetch: false joins a /me fetch already in flight instead of cancelling it, so a burst
      // of 403s makes one request (the API's one-shot `accessRemoved` arrives in that one).
      void client.invalidateQueries({ queryKey: meQueryKey }, { cancelRefetch: false });
    }
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        // Never retry auth/permission/validation failures; retry transient ones (reads only) once.
        retry: (failureCount, error) =>
          !(isApiRequestError(error) && error.status >= 400 && error.status < 500) &&
          failureCount < 1,
      },
      // Writes are never retried for the user (PERF-02: a 503 "may not have finished"; money writes replay only
      // when the user presses again, with the same Idempotency-Key).
      mutations: { retry: false },
    },
  });
  // Drop other shops' cached data whenever /me's active shop changes (review M3).
  watchActiveShop(client);
  return client;
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(makeQueryClient);
  return (
    <Theme theme={themes[defaultThemeSlug]}>
      <LinkProvider component={NextLink}>
        <QueryClientProvider client={queryClient}>
          <ServiceBusyNotice />
          {children}
        </QueryClientProvider>
      </LinkProvider>
    </Theme>
  );
}
