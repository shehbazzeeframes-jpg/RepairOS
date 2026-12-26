import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { PriceBand } from '@/components/site/Pricing';
import { SiteFrame } from '@/components/site/SiteFrame';
import { CheckList, GalleryBand, SiteImage } from '@/components/site/SiteParts';
import { pageMetadata, regionVariantParams } from '@/lib/site/metadata';

export const dynamicParams = false;
export const generateStaticParams = regionVariantParams;
export const metadata = pageMetadata({
  path: '/features',
  title: 'Features',
  description:
    'Tickets and check-in, customer updates by email, SMS and WhatsApp, point of sale, inventory, reports and staff: everything a repair counter needs.',
});

const SECTIONS = [
  {
    id: 'tickets',
    title: 'Tickets and check-in',
    bullets: [
      "Check in with the customer's phone number or a new customer in seconds",
      'IMEI and serial by scanner, device passcodes stored encrypted',
      'Statuses, due dates and a queue for each technician',
    ],
    image: '/marketing/check-in.webp',
    alt: 'New ticket screen with a returning customer and their saved devices',
  },
  {
    id: 'customer-updates',
    title: 'Customer updates',
    bullets: [
      'Email, SMS and WhatsApp messages from templates when the status changes',
      'A status page and quote approval link for each repair',
      'Opt-outs handled for you',
    ],
    note: 'In Pakistan, updates go by WhatsApp.',
    image: '/marketing/status-page.webp',
    alt: 'Customer status page on a phone with a quote waiting for approval',
    ratio: 390 / 844,
  },
  {
    id: 'point-of-sale',
    title: 'Point of sale',
    bullets: [
      'Invoices from tickets or retail sales, split payments, refunds',
      'Deposits and balances due',
      'Register open, close and Z-report',
    ],
    note: 'UK prices can include VAT; invoices show the VAT breakdown.',
    image: '/marketing/pos.webp',
    alt: 'Sales screen with a USB-C cable and an iPhone 13 screen in the cart, VAT included in the total, and Take payment',
  },
  {
    id: 'inventory',
    title: 'Inventory',
    bullets: [
      'Parts and accessories with stock, reorder points and barcodes',
      'Purchase orders and receiving',
      'Stock takes',
    ],
    image: '/marketing/inventory.webp',
    alt: 'Products list with stock levels, prices and low-stock badges',
  },
  {
    id: 'reports',
    title: 'Reports',
    bullets: [
      'Sales, tax, payments and money owed',
      'Turnaround and technician performance',
      'CSV export for your accountant',
    ],
    image: '/marketing/reports.webp',
    alt: 'Sales summary report with a daily bar chart and totals',
  },
  {
    id: 'staff',
    title: 'Staff',
    bullets: [
      'Each person has their own login and role',
      'Clock in and out, timesheets',
      'An audit log of every change',
    ],
    image: '/marketing/staff.webp',
    alt: 'Staff settings: four of five seats used, with owner, manager, technician and front desk roles and their last clock-in',
  },
] as const;

/** Features `/features` (MK1.2, spec §2.3). */
export default function FeaturesPage() {
  return (
    <SiteFrame section="features">
      <Section variant="transparent" padding={10}>
        <VStack gap={2} hAlign="center">
          <Heading level={1} justify="center">
            Everything a repair counter needs
          </Heading>
          <Text color="secondary" justify="center">
            Built for phone and computer repair shops in the US, UK and Pakistan.
          </Text>
        </VStack>
      </Section>
      {SECTIONS.map((s, i) => (
        <GalleryBand
          key={s.id}
          id={s.id}
          title={s.title}
          imageFirst={i % 2 === 1}
          image={
            'ratio' in s ? (
              <VStack hAlign="center">
                <VStack width="100%" maxWidth={300}>
                  <SiteImage src={s.image} alt={s.alt} ratio={s.ratio} />
                </VStack>
              </VStack>
            ) : (
              <SiteImage src={s.image} alt={s.alt} />
            )
          }
        >
          <CheckList items={s.bullets} />
          {'note' in s ? (
            <Text type="supporting" color="secondary">
              {s.note}
            </Text>
          ) : null}
        </GalleryBand>
      ))}
      <Section variant="transparent" padding={6}>
        <VStack hAlign="center">
          <VStack maxWidth={960} width="100%">
            <PriceBand basePath="/features" />
          </VStack>
        </VStack>
      </Section>
    </SiteFrame>
  );
}
