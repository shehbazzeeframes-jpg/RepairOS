'use client';

import { Layout, LayoutContent, LayoutFooter, LayoutHeader } from '@astryxdesign/core/Layout';
import { Link } from '@astryxdesign/core/Link';
import type { ReactNode } from 'react';
import { SiteFooter } from './SiteFooter';
import { SiteHeader, type SiteSectionKey } from './SiteHeader';

/**
 * SiteFrame (spec sprint7 §2.1): the public site's page frame for `(site)` pages, help and legal. No AppShell, no
 * SideNav: sticky header, full-width main, footer. "Skip to content" is the first tab stop.
 */
export function SiteFrame({
  section,
  banner,
  children,
}: {
  section: SiteSectionKey;
  banner?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Layout
      height="auto"
      header={
        <LayoutHeader hasDivider label="Site header">
          <Link href="#main" data-skip-link>
            Skip to content
          </Link>
          <SiteHeader section={section} />
        </LayoutHeader>
      }
      content={
        <LayoutContent role="main" isScrollable={false} id="main" tabIndex={-1}>
          {banner}
          {children}
        </LayoutContent>
      }
      footer={
        <LayoutFooter label="Site footer" padding={0}>
          <SiteFooter />
        </LayoutFooter>
      }
    />
  );
}
