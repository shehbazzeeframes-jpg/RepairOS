import { connection } from 'next/server';
import type { ReactNode } from 'react';
import { RootDocument, rootMetadata, rootViewport } from '../root-document';

export const metadata = rootMetadata;
export const viewport = rootViewport;

/**
 * Sprint 7 S8: the staff app's CSP is a per-request nonce (proxy.ts), which Next can only put on scripts of pages
 * rendered per request, so every page under this layout is dynamic. Prebuilt (site, help, legal) pages must live under
 * their own root layout and be listed in `STATIC_PAGE_PREFIXES` (lib/csp.ts).
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
  await connection();
  return <RootDocument lang="en">{children}</RootDocument>;
}
