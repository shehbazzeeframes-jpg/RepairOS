'use client';

import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { HelpArticleBody } from './HelpArticleBody';

export interface ChangelogListEntry {
  id: string;
  title: string;
  date: string;
  dateLabel: string;
  body: string;
  help: string | null;
}

/** Changelog entries (PB2.1), newest first: date, title, body, optional help link. Shared with What's new in the app. */
export function ChangelogList({ entries }: { entries: ChangelogListEntry[] }) {
  return (
    <List hasDividers edge="flush">
      {entries.map((e) => (
        <ListItem
          key={e.id}
          align="start"
          label={
            <VStack gap={2}>
              <Text type="supporting" color="secondary">
                <time dateTime={e.date}>{e.dateLabel}</time>
              </Text>
              <Heading level={2}>{e.title}</Heading>
              <HelpArticleBody source={e.body} density="compact" headingLevelStart={3} />
              {e.help ? <Link href={`/help/${e.help}`}>Read the help article</Link> : null}
            </VStack>
          }
        />
      ))}
    </List>
  );
}
