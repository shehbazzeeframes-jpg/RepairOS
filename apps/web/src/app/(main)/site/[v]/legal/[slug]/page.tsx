import { notFound } from 'next/navigation';
import { LegalView } from '@/components/site/LegalView';
import { SiteFrame } from '@/components/site/SiteFrame';
import { DraftLegalBanner } from '@/components/site/SiteParts';
import { getLegalPage, loadLegalPages } from '@/lib/content/load';
import { contentDate, pageMetadata } from '@/lib/site/metadata';
import { SITE_SESSION_VARIANT_KEYS } from '@/lib/site/variant';

export const dynamicParams = false;
export function generateStaticParams() {
  return SITE_SESSION_VARIANT_KEYS.flatMap((v) =>
    loadLegalPages().map((p) => ({ v, slug: p.slug })),
  );
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const page = getLegalPage((await params).slug);
  return page
    ? pageMetadata({ path: `/legal/${page.slug}`, title: page.title, description: page.summary })
    : {};
}

/** Legal pages (MK3, G25, spec §2.5): markdown placeholders with the red draft banner while `status: draft`. */
export default async function LegalPage({ params }: { params: Promise<{ slug: string }> }) {
  const page = getLegalPage((await params).slug);
  if (!page) notFound();
  return (
    <SiteFrame section="legal" banner={page.status === 'draft' ? <DraftLegalBanner /> : undefined}>
      <LegalView title={page.title} updatedLabel={contentDate(page.updated)} body={page.body} />
    </SiteFrame>
  );
}
