'use client';

/* Spec sprint7 §0.1, §4.6, §5.2: VideoSlot (click-to-load, U10 ruling), HelpfulPrompt (panel only, U14), HelpArticleBody. */

import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Markdown } from '@astryxdesign/core/Markdown';
import { Text } from '@astryxdesign/core/Text';
import { ToggleButton, ToggleButtonGroup } from '@astryxdesign/core/ToggleButton';
import { VStack } from '@astryxdesign/core/VStack';
import { PlayCircleIcon, PlayIcon } from '@heroicons/react/24/outline';
import { useState } from 'react';
import { marketMarkdown, type HelpVideo } from '@/lib/help';

function minutes(sec?: number): string {
  if (!sec) return '';
  const m = Math.max(1, Math.round(sec / 60));
  return `, ${m} minute${m === 1 ? '' : 's'}`;
}

/** Player URL: privacy-enhanced YouTube or Vimeo with captions on; only built after the click (G27). */
export function videoEmbedUrl(v: HelpVideo): string | null {
  if (!v.id) return null;
  if (v.provider === 'youtube') return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(v.id)}?cc_load_policy=1&autoplay=1&rel=0`;
  if (v.provider === 'vimeo') return `https://player.vimeo.com/video/${encodeURIComponent(v.id)}?autoplay=1&texttrack=en&dnt=1`;
  return null;
}

/**
 * Video slot (VD1). `none` (or flag `help.videos` off): a placeholder that never looks broken. With an id: poster +
 * Play; the iframe loads only after the click (tech lead ruling on U10: frame-src allows the two players in-app too).
 */
export function VideoSlot({ video, isEnabled, onPlay }: { video: HelpVideo | null | undefined; isEnabled: boolean; onPlay?: () => void }) {
  const [playing, setPlaying] = useState(false);
  const url = video && isEnabled ? videoEmbedUrl(video) : null;
  return (
    <VStack gap={1}>
      <Card variant="muted" padding={0}>
        <AspectRatio ratio={16 / 9}>
          {url && playing ? (
            <iframe src={url} title={video!.title} allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen width="100%" height="100%" />
          ) : url ? (
            <Center axis="both" height="100%">
              <Button
                label="Play video"
                aria-label={`Play video: ${video!.title}${minutes(video!.durationSec)}`}
                variant="primary"
                size="lg"
                icon={<Icon icon={PlayIcon} />}
                onClick={() => {
                  setPlaying(true);
                  onPlay?.();
                }}
              />
            </Center>
          ) : (
            <Center axis="both" height="100%">
              <VStack gap={1} hAlign="center">
                <Icon icon={PlayCircleIcon} size="lg" color="secondary" />
                <Text weight="semibold">Video coming soon</Text>
                <Text type="supporting" color="secondary">
                  The steps below cover the same thing.
                </Text>
              </VStack>
            </Center>
          )}
        </AspectRatio>
      </Card>
      {url && !playing && video?.provider === 'youtube' ? (
        <Text type="supporting" color="secondary">
          Plays from YouTube in privacy-enhanced mode. YouTube may set cookies after you press play.
        </Text>
      ) : null}
    </VStack>
  );
}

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

/** Article markdown with only the shop's market blocks (§5.2; the full `HelpArticleBody` with Outline lives on /help). */
export function HelpArticleBody({ body, market }: { body: string; market: string }) {
  return (
    <Markdown headingLevelStart={2} density="compact" contentWidth="100%">
      {marketMarkdown(body, market)}
    </Markdown>
  );
}
