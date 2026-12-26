import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { SiteSessionProvider } from '@/lib/site-session';
import { isIndexable, siteConfig } from '@/lib/site/config';
import { parseVariantKey } from '@/lib/site/variant';

/**
 * Prebuilt variants of the public site (U4). `proxy.ts` rewrites `/pricing` to `/site/out-uk/pricing` and so on;
 * the URL in the browser never shows `/site`. Static: no API call at render time (MK4.4).
 */
export const metadata: Metadata = {
  metadataBase: new URL(siteConfig().appUrl),
  robots: isIndexable() ? { index: true, follow: true } : { index: false, follow: false },
};

export default async function SiteVariantLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ v: string }>;
}) {
  const { v } = await params;
  const variant = parseVariantKey(v);
  if (!variant) notFound();
  return (
    <SiteSessionProvider value={{ ...variant, config: siteConfig() }}>
      {children}
    </SiteSessionProvider>
  );
}
