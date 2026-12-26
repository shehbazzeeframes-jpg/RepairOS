'use client';

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Breadcrumbs, BreadcrumbItem } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { HelpVideo } from '@repairos/contracts';
import { useState } from 'react';
import { useSiteSession } from '@/lib/site-session';
import { SupportLine } from '../site/SiteParts';
import { DocumentLayout } from './DocumentLayout';
import { HelpArticleBody } from './HelpArticleBody';
import { MarketFilter, useHelpMarket } from './MarketFilter';
import { VideoSlot } from './VideoSlot';

export interface HelpArticleViewProps {
  slug: string;
  title: string;
  summary: string;
  area: string;
  areaLabel: string;
  forLine: string | null;
  updatedLabel: string;
  isDraft: boolean;
  hasMarkets: boolean;
  video?: HelpVideo;
  body: string;
  related: { slug: string; title: string; summary: string }[];
}

/** "Still stuck?" (spec §4.2/§4.4): signed in → Contact support in the app (`/?support=1`, U13); else email. */
export function StillStuck({ variant = 'card' }: { variant?: 'card' | 'section' }) {
  const { signedIn, config } = useSiteSession();
  const content = (
    <VStack gap={2} hAlign="start">
      <Heading level={2}>Still stuck?</Heading>
      {signedIn ? (
        <>
          <Text>
            Send us a message from the app. We&apos;ll include the details that help us answer.
          </Text>
          <Button label="Contact support" variant="primary" href="/?support=1" />
        </>
      ) : (
        <SupportLine email={config.supportEmail} signedOutPrefix="Email support:" />
      )}
    </VStack>
  );
  return variant === 'card' ? (
    <Card variant="muted" padding={5}>
      {content}
    </Card>
  ) : (
    // A plain stack: a padding-0 Section breaks out of its column.
    <VStack as="section">{content}</VStack>
  );
}

/**
 * "Was this helpful? Yes / No" (HC1.2). No free text. The answer would be a PostHog event when analytics is on;
 * analytics isn't wired in the web app yet, so this only thanks the reader (reported to the tech lead).
 */
function WasHelpful() {
  const [answer, setAnswer] = useState<'yes' | 'no' | null>(null);
  return (
    <HStack gap={3} vAlign="center" wrap="wrap" role="group" aria-label="Was this article helpful?">
      {answer ? (
        <Text role="status">
          {answer === 'yes'
            ? 'Thanks for telling us.'
            : "Thanks. We'll use this to improve the article."}
        </Text>
      ) : (
        <>
          <Text weight="semibold">Was this helpful?</Text>
          <Button label="Yes" variant="secondary" size="sm" onClick={() => setAnswer('yes')} />
          <Button label="No" variant="secondary" size="sm" onClick={() => setAnswer('no')} />
        </>
      )}
    </HStack>
  );
}

export function HelpArticleView(props: HelpArticleViewProps) {
  const [market, fromLink, setMarket] = useHelpMarket();
  const suffix = market === 'all' ? '' : `?market=${market}`;
  const header = (
    <VStack gap={3}>
      <Breadcrumbs>
        <BreadcrumbItem href="/help">Help center</BreadcrumbItem>
        <BreadcrumbItem href={`/help/c/${props.area}`}>{props.areaLabel}</BreadcrumbItem>
        <BreadcrumbItem isCurrent>{props.title}</BreadcrumbItem>
      </Breadcrumbs>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Heading level={1}>{props.title}</Heading>
        {props.isDraft ? <Badge label="Draft" /> : null}
      </HStack>
      <Text color="secondary">{props.summary}</Text>
      <HStack gap={3} wrap="wrap">
        {props.forLine ? (
          <Text type="supporting" color="secondary">
            {props.forLine}
          </Text>
        ) : null}
        <Text type="supporting" color="secondary">
          Updated {props.updatedLabel}
        </Text>
      </HStack>
      {props.isDraft ? <Banner status="warning" title="Draft: not visible in production." /> : null}
      {props.hasMarkets ? (
        <MarketFilter value={market} fromLink={fromLink} onChange={setMarket} />
      ) : null}
    </VStack>
  );
  return (
    <DocumentLayout source={props.body} header={header}>
      <VideoSlot video={props.video} />
      <HelpArticleBody source={props.body} market={market} />
      <WasHelpful />
      {props.related.length > 0 ? (
        <VStack gap={2}>
          <Heading level={2}>Related articles</Heading>
          <List hasDividers>
            {props.related.map((r) => (
              <ListItem
                key={r.slug}
                href={`/help/${r.slug}${suffix}`}
                label={r.title}
                description={
                  <Text type="supporting" color="secondary">
                    {r.summary}
                  </Text>
                }
              />
            ))}
          </List>
        </VStack>
      ) : null}
      <StillStuck />
    </DocumentLayout>
  );
}
