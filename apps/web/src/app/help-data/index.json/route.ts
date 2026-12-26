import { NextResponse } from 'next/server';
import { helpIndex, helpRouteMap, loadHelpArticles } from '@/lib/content/load';

/**
 * Build-time help index (spec §0.2) for the in-app side: every article's metadata (no body) for search, plus the
 * route-template → slugs map for the "?" button (published articles only, HC2.3).
 */
export const dynamic = 'force-static';

export function GET() {
  const articles = loadHelpArticles();
  return NextResponse.json({ articles: helpIndex(articles), routes: helpRouteMap(articles) });
}
