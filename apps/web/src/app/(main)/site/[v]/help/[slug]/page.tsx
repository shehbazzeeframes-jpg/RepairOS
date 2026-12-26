import { HELP_AREAS } from '@repairos/contracts';
import { notFound } from 'next/navigation';
import { HelpArticleView } from '@/components/help/HelpArticleView';
import { SiteFrame } from '@/components/site/SiteFrame';
import { marketsIn } from '@/lib/content/directives';
import { getHelpArticle, loadHelpArticles, relatedArticles } from '@/lib/content/load';
import { contentDate, forRolesLine, pageMetadata } from '@/lib/site/metadata';
import { SITE_SESSION_VARIANT_KEYS } from '@/lib/site/variant';

export const dynamicParams = false;
export function generateStaticParams() {
  return SITE_SESSION_VARIANT_KEYS.flatMap((v) =>
    loadHelpArticles().map((a) => ({ v, slug: a.slug })),
  );
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const a = getHelpArticle((await params).slug);
  return a ? pageMetadata({ path: `/help/${a.slug}`, title: a.title, description: a.summary }) : {};
}

/** Help article `/help/[slug]` (HC1.2, spec §4.4). */
export default async function HelpArticlePage({ params }: { params: Promise<{ slug: string }> }) {
  const article = getHelpArticle((await params).slug);
  if (!article) notFound();
  return (
    <SiteFrame section="help">
      <HelpArticleView
        slug={article.slug}
        title={article.title}
        summary={article.summary}
        area={article.area}
        areaLabel={HELP_AREAS[article.area].label}
        forLine={forRolesLine(article.roles)}
        updatedLabel={contentDate(article.updated)}
        isDraft={article.status === 'draft'}
        hasMarkets={marketsIn(article.body).length > 0}
        video={article.video}
        body={article.body}
        related={relatedArticles(article).map((r) => ({
          slug: r.slug,
          title: r.title,
          summary: r.summary,
        }))}
      />
    </SiteFrame>
  );
}
