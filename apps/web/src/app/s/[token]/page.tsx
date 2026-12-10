import { PublicToken } from '@repairos/contracts';
import type { Metadata } from 'next';
import { PublicDeadEnd, PublicStatusPageClient } from '@/components/public/PublicStatusView';
import { loadPublicOnServer } from '@/lib/public-load';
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
 * otherwise, or on a 429, the browser loads it. Invalid, revoked and expired links all get the same
 * page (SEC1.2). Headers (no-store, no-referrer, noindex) are set in next.config.ts; CSP in proxy.ts.
 */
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
  const initial = await loadPublicOnServer(token, publicQuery({ v, q }));
  return <PublicStatusPageClient token={token} v={v} q={q} initial={initial} />;
}
