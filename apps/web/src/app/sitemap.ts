import type { MetadataRoute } from 'next';
import { helpAreas, loadHelpArticles, loadLegalPages } from '@/lib/content/load';
import { isIndexable, siteConfig } from '@/lib/site/config';

/** sitemap.xml (MK4.2): site and help pages only, and empty until the site is public (G24). */
export const dynamic = 'force-static';

export default function sitemap(): MetadataRoute.Sitemap {
  if (!isIndexable()) return [];
  const base = siteConfig().appUrl;
  const articles = loadHelpArticles({ includeDrafts: false });
  const paths = [
    '/',
    '/features',
    '/pricing',
    '/help',
    '/help/whats-new',
    ...loadLegalPages().map((p) => `/legal/${p.slug}`),
    ...helpAreas(articles).map((a) => `/help/c/${a.area}`),
    ...articles.map((a) => `/help/${a.slug}`),
  ];
  return paths.map((p) => ({ url: `${base}${p === '/' ? '' : p}` }));
}
