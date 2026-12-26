'use client';

import { MeResponse } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { apiFetch } from './api';
import { authClient } from './auth-client';
import { noteMe } from './access-removed';
import { meQueryKey } from './me';
import { clearRecentForUser } from './recent-items';
import { noteDeliberateSignOut } from './redirects';

/**
 * Sprint 6 F28: a person may own up to 10 shops (the safety-net cap, an API env value), and a new shop needs every
 * owned shop paid or complimentary. The web never pre-disables "Create a new shop" on a count: `me.shopCreation`
 * says why it can't run (UNPAID_SHOP / CAP / RATE) and the API's 403 SHOP_LIMIT_REACHED is the rule. Kept for copy.
 */
export const MAX_OWNED_SHOPS = 10;

export function ownedShopCount(me: MeResponse): number {
  return me.memberships.filter((m) => m.role === 'OWNER' && m.status === 'ACTIVE').length;
}

/** POST /api/me/active-shop, then drop every shop-scoped cache and land on the dashboard. */
export function useSwitchShop() {
  const queryClient = useQueryClient();
  const router = useRouter();
  return useMutation({
    mutationFn: (shopId: string) =>
      apiFetch('/api/me/active-shop', MeResponse, { method: 'POST', json: { shopId } }),
    onSuccess: (me) => {
      queryClient.removeQueries({ queryKey: ['shop'] });
      queryClient.setQueryData(meQueryKey, me);
      router.push('/');
    },
  });
}

/**
 * §12.2 "Go to {shop} billing": switch to the blocking shop when it isn't the active one, then open its Billing page.
 */
export function useGoToShopBilling() {
  const queryClient = useQueryClient();
  const router = useRouter();
  return useMutation({
    mutationFn: async ({ shopId, activeShopId }: { shopId: string; activeShopId: string | null }) => {
      if (shopId === activeShopId) return null;
      return apiFetch('/api/me/active-shop', MeResponse, { method: 'POST', json: { shopId } });
    },
    onSuccess: (me) => {
      if (me) {
        queryClient.removeQueries({ queryKey: ['shop'] });
        queryClient.setQueryData(meQueryKey, me);
      }
      router.push('/settings/billing');
    },
  });
}

export function useSignOut(redirectTo: string | null = '/sign-in') {
  const queryClient = useQueryClient();
  const router = useRouter();
  return async () => {
    const userId = (queryClient.getQueryData(meQueryKey) as MeResponse | null | undefined)?.user.id;
    noteDeliberateSignOut();
    await authClient.signOut();
    // A19: recent items are per user + shop in this browser and go with the session.
    if (userId) clearRecentForUser(userId);
    // Update /me in place (observers re-render as signed out), drop shop data, refresh the rest.
    queryClient.setQueryData(meQueryKey, null);
    noteMe(null);
    queryClient.removeQueries({ queryKey: ['shop'] });
    void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== meQueryKey[0] });
    if (redirectTo) router.replace(redirectTo);
  };
}
