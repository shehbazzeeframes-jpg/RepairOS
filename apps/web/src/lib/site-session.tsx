'use client';

import type { SiteRegion } from '@repairos/contracts';
import { createContext, useContext, type ReactNode } from 'react';
import type { SiteConfig } from './site/config';

/**
 * useSiteSession() (spec sprint7 §0.1, U4): what a static site page knows about the request. `signedIn` and
 * `region` come from the variant `proxy.ts` rewrote to; `config` from the build. Never an API call, never a cookie
 * read in the browser (the session cookie is HttpOnly).
 */
export interface SiteSession {
  signedIn: boolean;
  region: SiteRegion;
  config: SiteConfig;
}

const SiteSessionContext = createContext<SiteSession | null>(null);

export function SiteSessionProvider({
  value,
  children,
}: {
  value: SiteSession;
  children: ReactNode;
}) {
  return <SiteSessionContext.Provider value={value}>{children}</SiteSessionContext.Provider>;
}

export function useSiteSession(): SiteSession {
  const ctx = useContext(SiteSessionContext);
  if (!ctx) throw new Error('useSiteSession must be used inside a site page');
  return ctx;
}

export interface SiteCta {
  label: string;
  href: string;
}

/** Header/hero CTAs by mode (§2.1): Go to app · Start free trial · Request early access + I have a pilot code. */
export function siteCtas(s: Pick<SiteSession, 'signedIn' | 'config'>): {
  primary: SiteCta;
  secondary: SiteCta | null;
} {
  if (s.signedIn) return { primary: { label: 'Go to app', href: '/' }, secondary: null };
  if (s.config.signupMode === 'open')
    return { primary: { label: 'Start free trial', href: '/sign-up' }, secondary: null };
  const code = { label: 'I have a pilot code', href: '/sign-up' };
  return s.config.earlyAccess
    ? { primary: { label: 'Request early access', href: '/early-access' }, secondary: code }
    : { primary: code, secondary: null };
}
