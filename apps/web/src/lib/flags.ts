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

/** `me.membership.isOwner`, falling back to `billing.manage` for API builds that don't send `membership` yet. */
export function isOwner(me: Pick<MeResponse, 'membership' | 'permissions'>): boolean {
  return me.membership ? me.membership.isOwner : me.permissions.includes('billing.manage');
}
