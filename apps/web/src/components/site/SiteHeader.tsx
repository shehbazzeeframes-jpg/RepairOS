'use client';

import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { MobileNav } from '@astryxdesign/core/MobileNav';
import { NavIcon } from '@astryxdesign/core/NavIcon';
import { SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav';
import { TopNav, TopNavHeading, TopNavItem } from '@astryxdesign/core/TopNav';
import { VStack } from '@astryxdesign/core/VStack';
import { Bars3Icon, WrenchScrewdriverIcon } from '@heroicons/react/24/outline';
import { PRODUCT_NAME } from '@repairos/contracts';
import { useState } from 'react';
import { siteCtas, useSiteSession } from '@/lib/site-session';

export type SiteSectionKey = 'home' | 'features' | 'pricing' | 'help' | 'legal' | 'early-access';

const ITEMS: { key: SiteSectionKey; label: string; href: string }[] = [
  { key: 'features', label: 'Features', href: '/features' },
  { key: 'pricing', label: 'Pricing', href: '/pricing' },
  { key: 'help', label: 'Help', href: '/help' },
];

/** Site header (spec sprint7 §2.1): TopNav ≥ 768 px, MobileNav below; "Go to app" when signed in. */
export function SiteHeader({ section }: { section: SiteSectionKey }) {
  const session = useSiteSession();
  const { primary, secondary } = siteCtas(session);
  const isMobile = useMediaQuery('(max-width: 767px)');
  const isTablet = useMediaQuery('(max-width: 1023px)');
  const [menuOpen, setMenuOpen] = useState(false);

  const heading = (
    <TopNavHeading
      heading={PRODUCT_NAME}
      headingHref="/"
      logo={<NavIcon icon={<Icon icon={WrenchScrewdriverIcon} size="sm" />} />}
    />
  );

  return (
    <>
      <TopNav
        label="Site"
        heading={heading}
        startContent={
          isMobile ? undefined : (
            <>
              {ITEMS.map((i) => (
                <TopNavItem
                  key={i.key}
                  label={i.label}
                  href={i.href}
                  isSelected={section === i.key}
                />
              ))}
            </>
          )
        }
        endContent={
          <HStack gap={2} vAlign="center">
            {isMobile || session.signedIn ? null : (
              <Button label="Sign in" variant="ghost" href="/sign-in" />
            )}
            {secondary && !isTablet ? (
              <Button label={secondary.label} variant="secondary" href={secondary.href} />
            ) : null}
            <Button label={primary.label} variant="primary" href={primary.href} />
            {isMobile ? (
              <IconButton
                label="Open menu"
                variant="ghost"
                icon={<Icon icon={Bars3Icon} />}
                onClick={() => setMenuOpen(true)}
              />
            ) : null}
          </HStack>
        }
      />
      {isMobile ? (
        <MobileNav
          isOpen={menuOpen}
          onOpenChange={setMenuOpen}
          header={PRODUCT_NAME}
          label="Site menu"
        >
          <VStack gap={4}>
            <SideNavSection title="Pages" isHeaderHidden>
              {ITEMS.map((i) => (
                <SideNavItem
                  key={i.key}
                  label={i.label}
                  href={i.href}
                  isSelected={section === i.key}
                />
              ))}
              {session.signedIn ? null : <SideNavItem label="Sign in" href="/sign-in" />}
              {secondary ? <SideNavItem label={secondary.label} href={secondary.href} /> : null}
            </SideNavSection>
            <Button label={primary.label} variant="primary" href={primary.href} width="100%" />
          </VStack>
        </MobileNav>
      ) : null}
    </>
  );
}
