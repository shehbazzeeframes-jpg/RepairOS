'use client';

/* Spec sprint7 §5.2: HelpfulPrompt (panel only, U14). VideoSlot and HelpArticleBody are shared with /help. */

import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { ToggleButton, ToggleButtonGroup } from '@astryxdesign/core/ToggleButton';
import { useState } from 'react';

/** "Was this helpful?" (U14: in-app panel only, where analytics may run). */
export function HelpfulPrompt({ slug, onVote }: { slug: string; onVote?: (slug: string, helpful: boolean) => void }) {
  const [vote, setVote] = useState<string | null>(null);
  return (
    <HStack gap={3} vAlign="center" wrap="wrap">
      {vote ? (
        <Text aria-live="polite">Thanks for telling us.</Text>
      ) : (
        <>
          <Text>Was this helpful?</Text>
          <ToggleButtonGroup
            label="Was this helpful?"
            size="sm"
            value={vote}
            onChange={(v) => {
              const next = typeof v === 'string' ? v : null;
              setVote(next);
              if (next) onVote?.(slug, next === 'yes');
            }}
          >
            <ToggleButton value="yes" label="Yes" />
            <ToggleButton value="no" label="No" />
          </ToggleButtonGroup>
        </>
      )}
    </HStack>
  );
}
