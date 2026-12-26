import { Breadcrumbs, BreadcrumbItem } from '@astryxdesign/core/Breadcrumbs';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { ChangelogList } from '@/components/help/ChangelogList';
import { SiteFrame } from '@/components/site/SiteFrame';
import { loadChangelog } from '@/lib/content/load';
import { contentDate, pageMetadata, sessionVariantParams } from '@/lib/site/metadata';

export const dynamicParams = false;
export const generateStaticParams = sessionVariantParams;
export const metadata = pageMetadata({
  path: '/help/whats-new',
  title: "What's new",
  description: 'Changes to RepairOS, newest first.',
});

/** Public changelog `/help/whats-new` (U13): every entry, no role filtering. */
export default function WhatsNewPage() {
  const entries = loadChangelog().map((e) => ({
    id: e.id,
    title: e.title,
    dateLabel: contentDate(e.date),
    date: e.date,
    body: e.body || e.summary,
    help: e.help ?? null,
  }));
  return (
    <SiteFrame section="help">
      <Section variant="transparent" padding={6}>
        <VStack gap={4} maxWidth={720}>
          <Breadcrumbs>
            <BreadcrumbItem href="/help">Help center</BreadcrumbItem>
            <BreadcrumbItem isCurrent>What&apos;s new</BreadcrumbItem>
          </Breadcrumbs>
          <Heading level={1}>What&apos;s new</Heading>
          <Text color="secondary">Changes to RepairOS, newest first.</Text>
          {entries.length === 0 ? (
            <EmptyState
              isCompact
              title="No updates yet"
              description="Changes to RepairOS show here."
            />
          ) : (
            <ChangelogList entries={entries} />
          )}
        </VStack>
      </Section>
    </SiteFrame>
  );
}
