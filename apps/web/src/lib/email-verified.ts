'use client';

import { emailVerified } from './account-security';
import { useSession } from './shop-context';

export const VERIFY_EMAIL_TOOLTIP = 'Verify your email first';

/** §9.10: Subscribe and Invite staff wait for a verified email (G5); the rest of the trial works. */
export function useEmailVerified(): { verified: boolean; gateTooltip: string | undefined } {
  const { me } = useSession();
  const verified = emailVerified(me);
  return { verified, gateTooltip: verified ? undefined : VERIFY_EMAIL_TOOLTIP };
}
