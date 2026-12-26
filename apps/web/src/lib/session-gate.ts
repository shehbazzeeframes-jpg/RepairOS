'use client';

import type { MeResponse } from '@repairos/contracts';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useMe } from './me';
import { type GateMode, type GateOptions, redirectFor, clearDeliberateSignOut, hadSessionInTab, noteHadSession, signedOutTarget, wasDeliberateSignOut } from './redirects';

export type { GateMode };

export type GateState =
  | { status: 'loading' }
  | { status: 'error'; error: Error; retry: () => void }
  | { status: 'ready'; me: MeResponse | null };

/** Loads GET /api/me and redirects when the user does not belong on this screen. */
export function useSessionGate(mode: GateMode, options: GateOptions = {}): GateState {
  const router = useRouter();
  const query = useMe();
  const pathname = usePathname();
  // Sprint 7 (AS2.4): a session that ends while the app is open (revoked elsewhere, expired) lands on
  // "You were signed out." with the page to come back to; a deliberate Sign out does not.
  useEffect(() => {
    if (query.data) {
      noteHadSession();
      clearDeliberateSignOut();
    }
  }, [query.data]);
  const base = query.isSuccess ? redirectFor(mode, query.data, options) : null;
  const target = base === '/sign-in' && mode === 'app' && hadSessionInTab() && !query.data && !wasDeliberateSignOut() ? signedOutTarget(pathname) : base;

  useEffect(() => {
    if (target) router.replace(target);
  }, [target, router]);

  if (query.isPending) return { status: 'loading' };
  if (query.isError)
    return { status: 'error', error: query.error, retry: () => void query.refetch() };
  if (target) return { status: 'loading' };
  return { status: 'ready', me: query.data };
}
