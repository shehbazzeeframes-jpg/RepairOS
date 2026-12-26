import type { MetadataRoute } from 'next';
import { loadLegalPages } from '@/lib/content/load';
import { assertSitePublicAllowed, isIndexable, siteConfig } from '@/lib/site/config';

/**
 * robots.txt (MK4.2, G24). App routes, public token pages, invites and password reset are always disallowed;
 * everything is disallowed until the site is public. Prerendered once at build, which is also where the
 * SITE_PUBLIC guard runs: the build fails while a legal page is a draft or prices aren't confirmed.
 */
export const dynamic = 'force-static';

const ALWAYS_DISALLOWED = [
  '/tickets',
  '/customers',
  '/inventory',
  '/pos',
  '/sales',
  '/reports',
  '/settings',
  '/profile',
  '/onboarding',
  '/print',
  '/dev',
  '/s/',
  '/u/',
  '/invite/',
  '/reset-password',
  '/forgot-password',
  '/access-removed',
  '/site/',
  '/api/',
  '/help-data/',
];

export default function robots(): MetadataRoute.Robots {
  assertSitePublicAllowed(loadLegalPages());
  if (!isIndexable()) return { rules: [{ userAgent: '*', disallow: '/' }] };
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: ALWAYS_DISALLOWED }],
    sitemap: `${siteConfig().appUrl}/sitemap.xml`,
  };
}
