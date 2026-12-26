'use client';

import type { FeatureFlagKey, MeResponse } from '@repairos/contracts';
import { useSession } from './shop-context';

/** PB6.4: resolved on the server and sent in `me.flags`; a missing key (or no flags yet) is off. */
export function flagOn(me: Pick<MeResponse, 'flags'> | null | undefined, key: FeatureFlagKey): boolean {
  return me?.flags?.[key] === true;
}

export function useFlag(key: FeatureFlagKey): boolean {
  const { me } = useSession();
  return flagOn(me, key);
}

type MembershipSource = Pick<MeResponse, 'memberships' | 'activeShop'>;

/** The active shop's membership (`memberships[]` carries `isOwner` and `welcomeSeenAt`, contract asks 1 and 12). */
export function activeMembership(me: MembershipSource): MeResponse['memberships'][number] | null {
  return me.activeShop ? (me.memberships.find((m) => m.shopId === me.activeShop!.id) ?? null) : null;
}

/** `isOwner` of the active membership, falling back to `billing.manage` for responses without it. */
export function isOwner(me: MembershipSource & Pick<MeResponse, 'permissions'>): boolean {
  const m = activeMembership(me);
  return typeof m?.isOwner === 'boolean' ? m.isOwner : me.permissions.includes('billing.manage');
}
