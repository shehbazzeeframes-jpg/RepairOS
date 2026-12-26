import { includeDrafts, readContentDir } from '@/lib/content-files';

/**
 * `/help-data/index.json` (spec sprint7 §0.2): the route map and summaries for the in-app "?" and help panel, compiled
 * from `content/help/*.md`. Stand-in until the help-center loader (feat/s7-site) merges.
 */
export const dynamic = 'force-static';

export async function GET() {
  const drafts = includeDrafts();
  const articles = (await readContentDir('help'))
    .map((f): Record<string, unknown> => ({ ...f.front, slug: typeof f.front.slug === 'string' ? f.front.slug : f.id }))
    .filter((a) => drafts || a.status !== 'draft')
    .map((a) => ({ ...a, routes: Array.isArray(a.routes) ? a.routes : [], roles: Array.isArray(a.roles) ? a.roles : [], markets: Array.isArray(a.markets) ? a.markets : [] }));
  return Response.json({ articles });
}
