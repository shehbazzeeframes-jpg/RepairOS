import { Card } from '@astryxdesign/core/Card';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { Grid } from '@astryxdesign/core/Grid';
import { Link } from '@astryxdesign/core/Link';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { HELP_AREAS } from '@repairos/contracts';
import { HelpSearch } from '@/components/help/HelpSearch';
import { StillStuck } from '@/components/help/HelpArticleView';
import { SiteFrame } from '@/components/site/SiteFrame';
import { helpAreas, loadHelpArticles, searchTextOf } from '@/lib/content/load';
import type { HelpSearchEntry } from '@/lib/help/search';
import { pageMetadata, sessionVariantParams } from '@/lib/site/metadata';
import { countLabel } from '@/lib/plural';

export const dynamicParams = false;
export const generateStaticParams = sessionVariantParams;
export const metadata = pageMetadata({
  path: '/help',
  title: 'Help center',
  description:
    'Guides for setting up and running RepairOS: check-in, statuses, printing, inventory, checkout, reports and billing.',
});

const START_HERE = [
  'getting-started-in-15-minutes',
  'import-customers-and-devices',
  'check-in-a-device',
];

/** Help center index `/help` (HC1.1, spec §4.2): banner with search, Start here, area cards, Still stuck. */
export default function HelpIndexPage() {
  const articles = loadHelpArticles();
  const bySlug = new Map(articles.map((a) => [a.slug, a]));
  const entries: HelpSearchEntry[] = articles.map((a) => ({
    slug: a.slug,
    title: a.title,
    summary: a.summary,
    area: a.area,
    areaLabel: HELP_AREAS[a.area].label,
    terms: [...a.headings, ...a.keywords].join(' '),
    text: searchTextOf(a),
  }));
  const start = START_HERE.map((s) => bySlug.get(s)).filter((a) => a !== undefined);
  return (
    <SiteFrame section="help">
      <Section variant="muted" padding={10}>
        <VStack gap={2} hAlign="center">
          <Heading level={1} justify="center">
            Help center
          </Heading>
          <Text color="secondary" justify="center">
            Guides for setting up and running RepairOS.
          </Text>
        </VStack>
      </Section>
      <Section variant="transparent" padding={6}>
        <HelpSearch entries={entries}>
          <VStack gap={8}>
            {start.length > 0 ? (
              <Card padding={5}>
                <VStack gap={2}>
                  <Heading level={2}>New to RepairOS?</Heading>
                  {start.map((a) => (
                    <Link key={a.slug} href={`/help/${a.slug}`}>
                      {a.title}
                    </Link>
                  ))}
                </VStack>
              </Card>
            ) : null}
            <Grid columns={{ minWidth: 260, max: 3 }} gap={4}>
              {helpAreas(articles).map((area) => (
                <ClickableCard
                  key={area.area}
                  label={area.label}
                  href={`/help/c/${area.area}`}
                  padding={5}
                >
                  <VStack gap={1}>
                    <Heading level={2}>{area.label}</Heading>
                    <Text type="supporting" color="secondary">
                      {countLabel(area.count, 'article')}
                    </Text>
                    <Text>{area.purpose}</Text>
                  </VStack>
                </ClickableCard>
              ))}
            </Grid>
            <StillStuck variant="section" />
          </VStack>
        </HelpSearch>
      </Section>
    </SiteFrame>
  );
}
