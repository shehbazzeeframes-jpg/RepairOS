import { includeDrafts, readContentDir } from '@/lib/content-files';

/** `/help-data/articles/{slug}.json`: one help article for the in-app panel (stand-in for the feat/s7-site loader). */
export const dynamic = 'force-static';
export const dynamicParams = false;

async function published() {
  const drafts = includeDrafts();
  return (await readContentDir('help'))
    .map((f): Record<string, unknown> & { slug: string } => ({ ...f.front, slug: typeof f.front.slug === 'string' ? f.front.slug : f.id, body: f.body }))
    .filter((a) => drafts || a.status !== 'draft');
}

export async function generateStaticParams() {
  const all = await published();
  // Next needs at least one param to prerender; a placeholder 404s.
  return all.length ? all.map((a) => ({ slug: `${a.slug}.json` })) : [{ slug: '__none__.json' }];
}

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const all = await published();
  const byTitle = new Map(all.map((a) => [a.slug, typeof a.title === 'string' ? a.title : a.slug]));
  const article = all.find((a) => `${a.slug}.json` === slug);
  if (!article) return Response.json({ message: 'Not found' }, { status: 404 });
  const related = (Array.isArray(article.related) ? article.related : [])
    .map((s: unknown) => String(s))
    .filter((s: string) => byTitle.has(s))
    .map((s: string) => ({ slug: s, title: byTitle.get(s)! }));
  return Response.json({
    ...article,
    routes: Array.isArray(article.routes) ? article.routes : [],
    roles: Array.isArray(article.roles) ? article.roles : [],
    markets: Array.isArray(article.markets) ? article.markets : [],
    related,
  });
}
