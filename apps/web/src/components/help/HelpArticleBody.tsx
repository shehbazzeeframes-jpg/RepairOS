'use client';

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Markdown } from '@astryxdesign/core/Markdown';
import {
  createMarkdownPlugin,
  type MarkdownExtensionNode,
  type MarkdownTokenizerInput,
} from '@astryxdesign/core/Markdown/plugins';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { HELP_MARKET_HEADINGS, LEGAL_MARKER_PATTERN, type CountryCode } from '@repairos/contracts';
import { createContext, useContext, type ReactNode } from 'react';
import { matchDirective, type DirectiveKind } from '@/lib/content/directives';

/**
 * HelpArticleBody (spec sprint7 §0.1, U15): the one markdown composite for help articles, the in-app help panel,
 * legal pages and changelog bodies. `:::market`, `:::note`, `:::warning` and `:::details` blocks are an Astryx
 * Markdown block-syntax plugin; `[LEGAL: …]` markers render as a "Legal text needed" badge (U16).
 *
 * Exported for the in-app side (help panel, What's new): pass the article's markdown body and, inside the app, the
 * shop's market so only its steps show.
 */

type DirectiveNode = MarkdownExtensionNode<
  'repairos-directives',
  'directive',
  { readonly kind: DirectiveKind; readonly arg: string; readonly body: string },
  'block'
>;

/** Which market's blocks show: 'all' (each under its heading) or one market. */
const MarketContext = createContext<CountryCode | 'all'>('all');

const legalMarker = {
  pattern: new RegExp(LEGAL_MARKER_PATTERN.source, 'g'),
  render: (match: RegExpMatchArray, key: string) => <LegalMarker key={key} text={match[1] ?? ''} />,
};
const INLINE_PLUGINS = [legalMarker];

function LegalMarker({ text }: { text: string }) {
  return (
    <>
      <Badge label="Legal text needed" variant="warning" />{' '}
      <Text color="secondary">{text.trim()}</Text>
    </>
  );
}

function Body({ source }: { source: string }) {
  return (
    <Markdown headingLevelStart={3} contentWidth="100%" inlinePlugins={INLINE_PLUGINS}>
      {source}
    </Markdown>
  );
}

function DirectiveBlock({ node }: { node: DirectiveNode }) {
  const market = useContext(MarketContext);
  const { kind, arg, body } = node.data;
  if (kind === 'market') {
    if (market !== 'all' && market !== arg) return null;
    return (
      // A plain stack: Section breaks out of the markdown column (negative inline margins).
      <VStack as="section" gap={2} data-market={arg}>
        <Heading level={3}>{HELP_MARKET_HEADINGS[arg as CountryCode]}</Heading>
        <Body source={body} />
      </VStack>
    );
  }
  if (kind === 'details') {
    return (
      <Collapsible defaultIsOpen={false} trigger={<Text weight="semibold">{arg}</Text>}>
        <Body source={body} />
      </Collapsible>
    );
  }
  return (
    <Banner
      status={kind === 'warning' ? 'warning' : 'info'}
      title={kind === 'warning' ? 'Watch out' : 'Note'}
      collapsible={false}
    >
      <Body source={body} />
    </Banner>
  );
}

const directives = createMarkdownPlugin<'repairos-directives', DirectiveNode>({
  name: 'repairos-directives',
  apiVersion: 1,
  parseKey: 'repairos-directives/v1',
  syntax: {
    block: [
      {
        startsWith: [':::'],
        maxSpan: 50_000,
        tokenize(input: MarkdownTokenizerInput) {
          const d = matchDirective(input.source, input.offset, input.end);
          if (!d) return input.isFinal ? { status: 'no-match' } : { status: 'defer' };
          return {
            status: 'match',
            end: d.end,
            node: {
              type: 'extension',
              plugin: 'repairos-directives',
              name: 'directive',
              display: 'block',
              data: { kind: d.kind, arg: d.arg, body: d.body },
            },
          };
        },
      },
    ],
  },
  renderers: {
    directive: {
      render: ({ node }) => <DirectiveBlock node={node} />,
      toText: (node) => node.data.body,
    },
  },
});

/** The plugin list, shared with `parseOutlineFromMarkdown` so heading ids match. */
export const HELP_MARKDOWN_PLUGINS = [directives] as const;

export interface HelpArticleBodyProps {
  /** Markdown body (no frontmatter). `#` renders as h2. */
  source: string;
  /** Show only this market's `:::market` blocks; 'all' shows every block under its heading. */
  market?: CountryCode | 'all';
  density?: 'default' | 'compact';
  /** Heading level `#` maps to (2 on pages under an h1; 3 or 4 inside panels). */
  headingLevelStart?: 2 | 3 | 4;
  children?: ReactNode;
}

export function HelpArticleBody({
  source,
  market = 'all',
  density = 'default',
  headingLevelStart = 2,
}: HelpArticleBodyProps) {
  return (
    <MarketContext.Provider value={market}>
      <Markdown
        headingLevelStart={headingLevelStart}
        contentWidth={680}
        density={density}
        plugins={HELP_MARKDOWN_PLUGINS}
        inlinePlugins={INLINE_PLUGINS}
      >
        {source}
      </Markdown>
    </MarketContext.Provider>
  );
}
