'use client';

import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Banner } from '@astryxdesign/core/Banner';
import { Card } from '@astryxdesign/core/Card';
import { Collapsible, CollapsibleGroup } from '@astryxdesign/core/Collapsible';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  BanknotesIcon,
  BoltIcon,
  ChatBubbleLeftRightIcon,
  CheckIcon,
} from '@heroicons/react/24/outline';
import Image from 'next/image';
import type { ReactNode } from 'react';

/** PreviewRibbon (G24, MK2.4): not dismissable; the only banner on the pricing page (U6). */
export function PreviewRibbon() {
  return (
    <Banner
      container="section"
      status="warning"
      title="Pricing preview: prices may change before launch."
    />
  );
}

/** DraftLegalBanner (MK3, G25): red, on every legal page while it is a draft. */
export function DraftLegalBanner() {
  return (
    <Banner
      container="section"
      status="error"
      title="Draft – under legal review – not in force"
      description="This page shows the structure of our terms. The final text will replace it before RepairOS is publicly available."
    />
  );
}

/** A screenshot in a fixed ratio box (no layout shift). `alt` says what the screen shows. */
export function SiteImage({
  src,
  alt,
  ratio = 16 / 10,
  isPriority = false,
}: {
  src: string;
  alt: string;
  ratio?: number;
  isPriority?: boolean;
}) {
  return (
    <Card padding={0} elevation="low">
      <AspectRatio ratio={ratio} fit="cover">
        <Image
          src={src}
          alt={alt}
          fill
          unoptimized
          priority={isPriority}
          sizes="(max-width: 768px) 100vw, 600px"
        />
      </AspectRatio>
    </Card>
  );
}

export function CheckList({ items }: { items: readonly string[] }) {
  return (
    <List density="compact" edge="flush">
      {items.map((item) => (
        <ListItem
          key={item}
          align="first-line"
          startContent={<Icon icon={CheckIcon} color="success" size="sm" />}
          label={<Text>{item}</Text>}
        />
      ))}
    </List>
  );
}

/** One `side-gallery` band: copy beside one screenshot, side by side from 768 px, stacked below (image after). */
export function GalleryBand({
  id,
  title,
  children,
  image,
  imageFirst = false,
}: {
  id?: string;
  title: string;
  children: ReactNode;
  image: ReactNode;
  imageFirst?: boolean;
}) {
  const copy = (
    <VStack gap={3} key="copy">
      <Heading level={2}>{title}</Heading>
      {children}
    </VStack>
  );
  return (
    <Section variant="transparent" padding={6} id={id}>
      <Grid columns={{ minWidth: 300, max: 2 }} gap={8} align="center">
        {imageFirst
          ? [<VStack key="img">{image}</VStack>, copy]
          : [copy, <VStack key="img">{image}</VStack>]}
      </Grid>
    </Section>
  );
}

/** FAQ: closed collapsibles whose triggers are h3s, under an h2 section. */
export function Faq({
  title = 'Questions',
  items,
}: {
  title?: string;
  items: readonly (readonly [string, string])[];
}) {
  return (
    <VStack gap={3}>
      <Heading level={2}>{title}</Heading>
      <CollapsibleGroup type="multiple" hasDividers>
        {items.map(([q, a]) => (
          <Collapsible
            key={q}
            value={q}
            defaultIsOpen={false}
            trigger={<Heading level={3}>{q}</Heading>}
          >
            <Text>{a}</Text>
          </Collapsible>
        ))}
      </CollapsibleGroup>
    </VStack>
  );
}

export function SupportLine({
  email,
  signedOutPrefix = 'Email us at',
}: {
  email: string | null;
  signedOutPrefix?: string;
}) {
  return email ? (
    <Text>
      {signedOutPrefix} <Link href={`mailto:${email}`}>{email}</Link>
    </Text>
  ) : (
    <Text>Contact us from inside the app.</Text>
  );
}

const SITE_ICONS = { bolt: BoltIcon, chat: ChatBubbleLeftRightIcon, money: BanknotesIcon } as const;
export type SiteIconName = keyof typeof SITE_ICONS;

/** Icons for server-rendered site pages (a component can't cross the server/client boundary, a name can). */
export function SiteIcon({ name }: { name: SiteIconName }) {
  return <Icon icon={SITE_ICONS[name]} size="lg" color="accent" />;
}
