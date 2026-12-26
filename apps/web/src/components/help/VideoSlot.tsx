'use client';

import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { Icon } from '@astryxdesign/core/Icon';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { ArrowTopRightOnSquareIcon, PlayCircleIcon, PlayIcon } from '@heroicons/react/24/outline';
import type { HelpVideo } from '@repairos/contracts';
import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { countLabel } from '@/lib/plural';

/**
 * VideoSlot (VD1, G27, spec §4.6; U10 ruling): `provider: none` shows a calm "Video coming soon" placeholder.
 * With an id, a self-hosted poster (or the placeholder) and a Play button; the youtube-nocookie or Vimeo iframe is
 * created only after the click, so nothing is requested from the video provider before it.
 *
 * The CSP allows the video frames on `/help/*` only (S8.2, QA OBS-2). So inside the app (help panel, welcome dialog)
 * the slot gets `watchHref`: the button reads "Watch video" and opens `/help/{slug}?play=1#video` in a new tab, which
 * starts the player there (spec §4.6). Without `watchHref` (the /help article page) it plays inline.
 */
export function videoEmbedUrl(video: HelpVideo): string | null {
  if (!video.id) return null;
  if (video.provider === 'youtube')
    return `https://www.youtube-nocookie.com/embed/${video.id}?cc_load_policy=1&autoplay=1&rel=0`;
  if (video.provider === 'vimeo')
    return `https://player.vimeo.com/video/${video.id}?autoplay=1&dnt=1&texttrack=en`;
  return null;
}

function durationLabel(sec: number | undefined): string {
  if (!sec) return '';
  const m = Math.round(sec / 60);
  return `, ${countLabel(Math.max(m, 1), 'minute')}`;
}

export function VideoSlot({
  video,
  isEnabled = true,
  onPlay,
  watchHref,
}: {
  video: HelpVideo | undefined;
  isEnabled?: boolean;
  /** In-app slots: the help article that plays this video (`helpHref(slug, market, '&play=1') + '#video'`). */
  watchHref?: string;
  /** Called when the user presses Play (the app records "watched the tour"). */
  onPlay?: () => void;
}) {
  const [playing, setPlaying] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const src = video && isEnabled ? videoEmbedUrl(video) : null;
  useEffect(() => {
    if (playing) frameRef.current?.focus();
  }, [playing]);
  // `/help/{slug}?play=1#video` (U10): the in-app "Watch video" link opens the article and starts the player, which
  // is still a click (on the app's button) before anything loads from the provider.
  useEffect(() => {
    if (!src || watchHref || new URLSearchParams(window.location.search).get('play') !== '1') return;
    const id = window.setTimeout(() => setPlaying(true), 0);
    return () => window.clearTimeout(id);
  }, [src, watchHref]);

  if (!video) return null;
  if (!src) {
    return (
      <Card variant="muted" padding={0}>
        <AspectRatio ratio={16 / 9}>
          <Center axis="both">
            <VStack gap={1} hAlign="center">
              <Icon icon={PlayCircleIcon} size="lg" color="secondary" />
              <Text weight="semibold">Video coming soon</Text>
              <Text type="supporting" color="secondary">
                The steps below cover the same thing.
              </Text>
            </VStack>
          </Center>
        </AspectRatio>
      </Card>
    );
  }
  const provider = video.provider === 'vimeo' ? 'Vimeo' : 'YouTube';
  return (
    <VStack gap={2} id="video">
      <Card variant="muted" padding={0}>
        <AspectRatio ratio={16 / 9} fit="cover">
          {playing ? (
            <iframe
              ref={frameRef}
              src={src}
              title={video.title}
              allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
              allowFullScreen
              data-video-frame
            />
          ) : (
            <>
              {video.poster ? <Image src={video.poster} alt="" fill unoptimized /> : null}
              <Center axis="both">
                <VStack gap={2} hAlign="center">
                  {video.poster ? null : <Text weight="semibold">{video.title}</Text>}
                  {watchHref ? (
                    <Button
                      label="Watch video"
                      aria-label={`Watch video: ${video.title}${durationLabel(video.durationSec)} (opens in a new tab)`}
                      variant="primary"
                      size="lg"
                      icon={<Icon icon={ArrowTopRightOnSquareIcon} />}
                      href={watchHref}
                      target="_blank"
                      onClick={() => onPlay?.()}
                    />
                  ) : (
                    <Button
                      label="Play video"
                      aria-label={`Play video: ${video.title}${durationLabel(video.durationSec)}`}
                      variant="primary"
                      size="lg"
                      icon={<Icon icon={PlayIcon} />}
                      onClick={() => {
                        setPlaying(true);
                        onPlay?.();
                      }}
                    />
                  )}
                </VStack>
              </Center>
            </>
          )}
        </AspectRatio>
      </Card>
      <Text type="supporting" color="secondary">
        {video.provider === 'youtube'
          ? 'Plays from YouTube in privacy-enhanced mode. YouTube may set cookies after you press play.'
          : `Plays from ${provider} after you press play. ${provider} may set cookies then.`}
      </Text>
    </VStack>
  );
}
