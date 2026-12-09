import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { StatusPagePrototype } from '@/components/prototype/StatusPagePrototype';
import {
  parsePublicMarket,
  parsePublicState,
  publicPageData,
} from '@/components/prototype/status-page-model';
import { isPrototypeEnabled } from '@/lib/prototypes';

export const metadata: Metadata = {
  title: 'Repair status',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

/**
 * Sprint 3 design prototype of the public status page `/s/[token]` (no app shell, no session).
 * `?state=pending|approved|declined|expired|superseded|in-repair|ready|collected|link-expired|invalid|rate-limited`
 * and `&market=GB|US|PK`. Dev-only: a 404 in production builds.
 */
export default async function StatusPrototypePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (
    !isPrototypeEnabled({
      NODE_ENV: process.env.NODE_ENV,
      NEXT_PUBLIC_PROTOTYPES: process.env.NEXT_PUBLIC_PROTOTYPES,
    })
  ) {
    notFound();
  }
  const sp = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const data = publicPageData(parsePublicState(one(sp.state)), parsePublicMarket(one(sp.market)));
  return <StatusPagePrototype data={data} />;
}
