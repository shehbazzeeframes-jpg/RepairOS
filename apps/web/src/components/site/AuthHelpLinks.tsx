'use client';

import { Text } from '@astryxdesign/core/Text';
import { Link } from '@astryxdesign/core/Link';
import { VStack } from '@astryxdesign/core/VStack';
import { supportEmail } from '@/components/help/ContactSupport';

/** Sign-in footer (spec §3.3, PB5.3): "Can't sign in? Help center · Status" and the support address when set. */
export function AuthHelpLinks() {
  const status = process.env.NEXT_PUBLIC_STATUS_PAGE_URL;
  const statusUrl = status && status.startsWith('https://') ? status : null;
  const email = supportEmail();
  return (
    <VStack gap={1} hAlign="center">
      <Text type="supporting">
        Can&apos;t sign in? <Link href="/help">Help center</Link>
        {statusUrl ? (
          <>
            {' · '}
            <Link href={statusUrl} isExternalLink>
              Status
            </Link>
          </>
        ) : null}
      </Text>
      {email ? (
        <Text type="supporting">
          Or email <Link href={`mailto:${email}`}>{email}</Link>
        </Text>
      ) : null}
    </VStack>
  );
}
