import { PUBLIC_PATHS, PublicStatusPage, PublicToken } from '@repairos/contracts';
import type { Metadata } from 'next';
import { PublicDeadEnd, PublicStatusPageClient, type PublicLoad } from '@/components/public/PublicStatusView';
import { publicQuery } from '@/lib/public-status';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Repair status',
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? null;

/**
 * Server-rendered when the API is reachable from the web server (readable without JavaScript);
 * otherwise the browser loads it. Invalid, revoked and expired links all get the same page (SEC1.2).
 * Headers (no-store, no-referrer, noindex) are set in next.config.ts.
 */
async function loadOnServer(token: string, search: string): Promise<PublicLoad> {
  const api = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
  try {
    const res = await fetch(`${api}${PUBLIC_PATHS.page.replace(':token', encodeURIComponent(token))}${search}`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (res.status === 404) return { kind: 'invalid' };
    if (res.status === 429) return { kind: 'rate-limited' };
    if (!res.ok) return { kind: 'unknown' };
    const parsed = PublicStatusPage.safeParse(await res.json());
    return parsed.success ? { kind: 'ok', page: parsed.data } : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

export default async function PublicStatusRoute({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { token } = await params;
  const sp = await searchParams;
  if (!PublicToken.safeParse(token).success) return <PublicDeadEnd kind="invalid" />;
  const v = one(sp.v);
  const q = one(sp.q);
  const initial = await loadOnServer(token, publicQuery({ v, q }));
  return <PublicStatusPageClient token={token} v={v} q={q} initial={initial} />;
}
