import { Breadcrumbs, BreadcrumbItem } from '@astryxdesign/core/Breadcrumbs';
import { List, ListItem } from '@astryxdesign/core/List';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { HELP_AREAS, HelpArea } from '@repairos/contracts';
import { notFound } from 'next/navigation';
import { SiteFrame } from '@/components/site/SiteFrame';
import { articlesInArea, helpAreas } from '@/lib/content/load';
import { forRolesLine, pageMetadata } from '@/lib/site/metadata';
import { SITE_SESSION_VARIANT_KEYS } from '@/lib/site/variant';

export const dynamicParams = false;
export function generateStaticParams() {
  return SITE_SESSION_VARIANT_KEYS.flatMap((v) => helpAreas().map((a) => ({ v, area: a.area })));
}

export async function generateMetadata({ params }: { params: Promise<{ area: string }> }) {
  const area = HelpArea.safeParse((await params).area);
  if (!area.success) return {};
  const { label, purpose } = HELP_AREAS[area.data];
  return pageMetadata({
    path: `/help/c/${area.data}`,
    title: `${label} · Help`,
    description: purpose,
  });
}

/** Help category `/help/c/[area]` (spec §4.3). */
export default async function HelpCategoryPage({ params }: { params: Promise<{ area: string }> }) {
  const area = HelpArea.safeParse((await params).area);
  if (!area.success) notFound();
  const articles = articlesInArea(area.data);
  if (articles.length === 0) notFound();
  const { label, purpose } = HELP_AREAS[area.data];
  return (
    <SiteFrame section="help">
      <Section variant="transparent" padding={6}>
        <VStack gap={4} maxWidth={960}>
          <Breadcrumbs>
            <BreadcrumbItem href="/help">Help center</BreadcrumbItem>
            <BreadcrumbItem isCurrent>{label}</BreadcrumbItem>
          </Breadcrumbs>
          <Heading level={1}>{label}</Heading>
          <Text color="secondary">{purpose}</Text>
          <List hasDividers>
            {articles.map((a) => (
              <ListItem
                key={a.slug}
                href={`/help/${a.slug}`}
                label={a.title}
                description={
                  <Text type="supporting" color="secondary">
                    {a.summary}
                  </Text>
                }
                endContent={
                  forRolesLine(a.roles) ? (
                    <Text type="supporting" color="secondary">
                      {forRolesLine(a.roles)}
                    </Text>
                  ) : undefined
                }
              />
            ))}
          </List>
        </VStack>
      </Section>
    </SiteFrame>
  );
}
