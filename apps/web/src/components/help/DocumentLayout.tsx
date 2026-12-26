'use client';

import { Collapsible } from '@astryxdesign/core/Collapsible';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { HStack } from '@astryxdesign/core/HStack';
import { Outline, parseOutlineFromMarkdown } from '@astryxdesign/core/Outline';
import { Section } from '@astryxdesign/core/Section';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { useMemo, type ReactNode } from 'react';
import { HELP_MARKDOWN_PLUGINS } from './HelpArticleBody';

/**
 * `documentation-technical` shape (spec §2.5, §4.4): the body column (680) with "On this page" built from the
 * body's top-level headings: a sticky-ish rail from 1200 px, a closed collapsible above the body below that.
 */
export function DocumentLayout({
  source,
  header,
  children,
}: {
  source: string;
  header: ReactNode;
  children: ReactNode;
}) {
  const isWide = useMediaQuery('(min-width: 1200px)');
  const items = useMemo(() => {
    const all = parseOutlineFromMarkdown(source, { plugins: HELP_MARKDOWN_PLUGINS });
    const top = Math.min(...all.map((i) => i.level));
    return all.filter((i) => i.level === top);
  }, [source]);
  const outline =
    items.length > 1 ? <Outline label="On this page" items={items} density="compact" /> : null;
  return (
    <Section variant="transparent" padding={6}>
      <HStack gap={10} vAlign="start" hAlign="center">
        <VStack gap={6} width="100%" maxWidth={720}>
          {header}
          {outline && !isWide ? (
            <VStack data-site-outline>
              <Collapsible
                defaultIsOpen={false}
                trigger={<Text weight="semibold">On this page</Text>}
              >
                {outline}
              </Collapsible>
            </VStack>
          ) : null}
          {children}
        </VStack>
        {outline && isWide ? (
          <VStack width={240} data-site-outline>
            {outline}
          </VStack>
        ) : null}
      </HStack>
    </Section>
  );
}
