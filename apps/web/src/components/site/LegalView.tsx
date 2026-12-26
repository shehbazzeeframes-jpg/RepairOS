'use client';

import { Breadcrumbs, BreadcrumbItem } from '@astryxdesign/core/Breadcrumbs';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { DocumentLayout } from '../help/DocumentLayout';
import { HelpArticleBody } from '../help/HelpArticleBody';

/** Legal page body (spec §2.5): the same markdown composite and outline as help articles (U15). */
export function LegalView({
  title,
  updatedLabel,
  body,
}: {
  title: string;
  updatedLabel: string;
  body: string;
}) {
  const header = (
    <VStack gap={3}>
      <Breadcrumbs>
        <BreadcrumbItem href="/legal/terms">Legal</BreadcrumbItem>
        <BreadcrumbItem isCurrent>{title}</BreadcrumbItem>
      </Breadcrumbs>
      <Heading level={1}>{title}</Heading>
      <Text type="supporting" color="secondary">
        Last updated {updatedLabel}
      </Text>
    </VStack>
  );
  return (
    <DocumentLayout source={body} header={header}>
      <HelpArticleBody source={body} />
    </DocumentLayout>
  );
}
