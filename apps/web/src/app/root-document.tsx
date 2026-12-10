import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import { Providers } from './providers';

/*
 * The <html> document shared by the app's root layouts: the staff app ((main)/layout.tsx) and the public
 * pages (s/[token], u/[token]), which are separate root layouts so the status page can set
 * <html lang> from the shop's locale.
 */

export const rootMetadata: Metadata = {
  title: { default: 'RepairOS', template: '%s · RepairOS' },
  description: 'Repair shop management: tickets, customers, inventory and POS.',
};

export const rootViewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

/** A BCP 47 tag ("en-GB") for <html lang>; anything unexpected falls back to "en". */
export function htmlLang(locale: string | null | undefined): string {
  return locale && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale) ? locale : 'en';
}

export function RootDocument({ lang, children }: { lang: string; children: ReactNode }) {
  return (
    <html lang={htmlLang(lang)}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
