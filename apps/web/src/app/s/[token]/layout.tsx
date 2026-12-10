import { PublicToken } from '@repairos/contracts';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { loadPublicOnServer } from '@/lib/public-load';
import { PUBLIC_SEARCH_HEADER } from '@/lib/public-ssr';
import { RootDocument, rootMetadata, rootViewport } from '../../root-document';

export const metadata = rootMetadata;
export const viewport = rootViewport;

/**
 * Root layout of the public status page: <html lang> is the shop's locale ("en-GB", "en-PK"). The page's own
 * server load is shared (React cache), so this costs no extra API request; when the server couldn't load the page
 * the browser does, and the lang stays "en".
 */
export default async function PublicStatusLayout({ children, params }: { children: ReactNode; params: Promise<{ token: string }> }) {
  const { token } = await params;
  let lang = 'en';
  if (PublicToken.safeParse(token).success) {
    const load = await loadPublicOnServer(token, (await headers()).get(PUBLIC_SEARCH_HEADER) ?? '');
    if (load.kind === 'ok') lang = load.page.shop.locale;
  }
  return <RootDocument lang={lang}>{children}</RootDocument>;
}
