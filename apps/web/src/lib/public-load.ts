/**
 * Server-side loader of the public status page (server components only). `cache()` makes the root layout (which
 * needs the shop locale for `<html lang>`) and the page share one API request per render, so the page never costs
 * the customer two hits of the per-token rate limit.
 */
import { PUBLIC_PATHS, PublicStatusPage } from '@repairos/contracts';
import { headers } from 'next/headers';
import { cache } from 'react';
import type { PublicLoad } from '@/components/public/PublicStatusView';
import { ssrApiHeaders, ssrOutcome } from './public-ssr';

export const loadPublicOnServer = cache(async (token: string, search: string): Promise<PublicLoad> => {
  const api = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
  try {
    const res = await fetch(`${api}${PUBLIC_PATHS.page.replace(':token', encodeURIComponent(token))}${search}`, {
      cache: 'no-store',
      headers: ssrApiHeaders(await headers()),
      signal: AbortSignal.timeout(3000),
    });
    const outcome = ssrOutcome(res.status);
    if (outcome === 'invalid') return { kind: 'invalid' };
    // 429 / 5xx: the browser loads the page itself instead of showing a dead end (H1).
    if (outcome === 'retry') return { kind: 'unknown' };
    const parsed = PublicStatusPage.safeParse(await res.json());
    return parsed.success ? { kind: 'ok', page: parsed.data } : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
});
