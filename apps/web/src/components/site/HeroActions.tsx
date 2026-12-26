'use client';

import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { siteCtas, useSiteSession } from '@/lib/site-session';

/** Hero buttons (§2.2): primary CTA by mode + See pricing; full width at 375. */
export function HeroActions() {
  const session = useSiteSession();
  const { primary } = siteCtas(session);
  const isPhone = useMediaQuery('(max-width: 600px)');
  const width = isPhone ? '100%' : undefined;
  return (
    <VStack gap={2} hAlign="center" width="100%">
      <HStack gap={3} hAlign="center" wrap="wrap" width="100%">
        <Button
          label={primary.label}
          href={primary.href}
          variant="primary"
          size="lg"
          width={width}
        />
        <Button label="See pricing" href="/pricing" variant="secondary" size="lg" width={width} />
      </HStack>
      {session.signedIn ? null : (
        <Text type="supporting" color="secondary" justify="center">
          {session.config.signupMode === 'open'
            ? '14-day free trial. No card needed.'
            : "We're onboarding a small group of shops first."}
        </Text>
      )}
    </VStack>
  );
}
