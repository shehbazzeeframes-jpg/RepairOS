import { Section } from '@astryxdesign/core/Section';
import { VStack } from '@astryxdesign/core/VStack';
import {
  PLAN_DISPLAY_PRICES,
  PRICES_CONFIRMED,
  PRODUCT_NAME,
  PriceRegion,
} from '@repairos/contracts';
import { PricingView } from '@/components/site/Pricing';
import { SiteFrame } from '@/components/site/SiteFrame';
import { PreviewRibbon } from '@/components/site/SiteParts';
import { isIndexable } from '@/lib/site/config';
import { pageMetadata, regionVariantParams } from '@/lib/site/metadata';

export const dynamicParams = false;
export const generateStaticParams = regionVariantParams;
export const metadata = pageMetadata({
  path: '/pricing',
  title: 'Pricing',
  description:
    'One plan with everything included: from $50 a store a month, 14-day free trial, no card required.',
});

/** MK4.3: JSON-LD with an Offer per region, only once the site is public. */
function jsonLd(): string {
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: PRODUCT_NAME,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    offers: PriceRegion.options.map((r) => ({
      '@type': 'Offer',
      price: (PLAN_DISPLAY_PRICES[r].standard.month / 100).toFixed(2),
      priceCurrency: PLAN_DISPLAY_PRICES[r].currency,
      eligibleRegion: r,
    })),
  }).replace(/</g, '\\u003c');
}

/** Pricing `/pricing` (MK2, spec §2.4). */
export default function PricingPage() {
  return (
    <SiteFrame section="pricing" banner={PRICES_CONFIRMED ? undefined : <PreviewRibbon />}>
      {isIndexable() ? (
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd() }} />
      ) : null}
      <Section variant="transparent" padding={8}>
        <VStack hAlign="center">
          <VStack maxWidth={960} width="100%">
            <PricingView />
          </VStack>
        </VStack>
      </Section>
    </SiteFrame>
  );
}
