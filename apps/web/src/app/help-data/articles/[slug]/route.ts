import { NextResponse } from 'next/server';
import { getHelpArticle, loadHelpArticles, relatedArticles } from '@/lib/content/load';

/** One article as JSON (spec §0.2) for the in-app help panel: frontmatter, markdown body, related articles. */
export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return loadHelpArticles().map((a) => ({ slug: a.slug }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const article = getHelpArticle((await params).slug);
  if (!article) return NextResponse.json({ code: 'NOT_FOUND' }, { status: 404 });
  return NextResponse.json({
    ...article,
    related: relatedArticles(article).map((r) => ({
      slug: r.slug,
      title: r.title,
      summary: r.summary,
    })),
  });
}
