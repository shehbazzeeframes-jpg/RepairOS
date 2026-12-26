import { Grid } from '@astryxdesign/core/Grid';
import { Link } from '@astryxdesign/core/Link';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { PRODUCT_NAME } from '@repairos/contracts';
import { HeroActions } from '@/components/site/HeroActions';
import { PriceBand } from '@/components/site/Pricing';
import { SiteFrame } from '@/components/site/SiteFrame';
import { Faq, GalleryBand, SiteIcon, SiteImage } from '@/components/site/SiteParts';
import { pageMetadata, regionVariantParams } from '@/lib/site/metadata';

export const dynamicParams = false;
export const generateStaticParams = regionVariantParams;
export const metadata = pageMetadata({
  path: '/',
  absoluteTitle: true,
  title: `${PRODUCT_NAME} · Repair shop software`,
  // U7: region-neutral, always the US figure.
  description:
    'Repair shop software for phone and computer repair: fast check-in, automatic customer updates, POS and inventory. From $50 a store a month.',
});

const BENEFITS = [
  {
    icon: 'bolt' as const,
    title: 'Check in fast',
    text: 'Find a returning customer by phone, scan the IMEI, print the label. Under a minute.',
  },
  {
    icon: 'chat' as const,
    title: 'Customers stay updated',
    text: "Status messages go out by email, SMS or WhatsApp when the repair moves on. Fewer 'is it ready?' calls.",
  },
  {
    icon: 'money' as const,
    title: 'Get paid at the counter',
    text: 'Turn a ticket into an invoice, take cash and card, close the register.',
  },
];

const HOME_FAQ = [
  [
    'Do I need to install anything?',
    'No. RepairOS runs in the browser on a computer or tablet. Receipt printers and barcode scanners plug in as usual.',
  ],
  [
    'Can I bring my customers from my old system?',
    'Yes. Import a spreadsheet of customers and devices, and the repairs that are in your shop now. You check every row before anything is saved.',
  ],
  [
    'What happens after the free trial?',
    "Subscribe to keep working. If you don't, your data stays and RepairOS becomes read-only: you can still see, print and export everything.",
  ],
  [
    'Does it work in the UK and Pakistan?',
    'Yes. Prices, tax (sales tax, VAT, GST) and phone numbers follow your country.',
  ],
  ['Can I cancel any time?', 'Yes. You can export your data first.'],
] as const;

/** Home `/` for signed-out visitors (MK1.1, spec §2.2). */
export default function HomePage() {
  return (
    <SiteFrame section="home">
      <Section variant="transparent" padding={10}>
        <VStack gap={6} hAlign="center" maxWidth={1200} width="100%">
          <VStack gap={3} hAlign="center" maxWidth={760}>
            <Heading level={1} type="display-2" justify="center" textWrap="balance">
              Run your repair shop from one screen
            </Heading>
            <Text size="lg" color="secondary" justify="center">
              Check in a device in under a minute, keep customers updated automatically, and get
              paid at the counter.
            </Text>
          </VStack>
          <HeroActions />
          <VStack width="100%" maxWidth={1200}>
            <SiteImage
              isPriority
              src="/marketing/tickets.webp"
              alt="Ticket list with four open repairs: statuses In repair, Awaiting parts, Ready for pickup and Received, with due dates and priorities"
            />
          </VStack>
        </VStack>
      </Section>
      <Section variant="transparent" padding={6}>
        <Grid columns={{ minWidth: 280, max: 3 }} gap={6}>
          {BENEFITS.map((b) => (
            <VStack key={b.title} gap={2}>
              <SiteIcon name={b.icon} />
              <Heading level={2}>{b.title}</Heading>
              <Text>{b.text}</Text>
            </VStack>
          ))}
        </Grid>
      </Section>
      <GalleryBand
        title="Every repair, one list"
        image={
          <SiteImage
            src="/marketing/check-in.webp"
            alt="New ticket screen: a returning customer found, their iPhone 15 Pro chosen from saved devices, and a warning that another ticket is still open for it"
          />
        }
      >
        <Text>
          Check-in finds the customer and their devices as you type. Every repair gets a ticket
          number, a status, a due date and a technician, and the ticket list shows what is overdue
          and what is ready.
        </Text>
        <Link href="/features">See all features</Link>
      </GalleryBand>
      <GalleryBand
        imageFirst
        title="Your customers see progress too"
        image={
          <VStack hAlign="center">
            <VStack width="100%" maxWidth={320}>
              <SiteImage
                ratio={390 / 844}
                src="/marketing/status-page.webp"
                alt="Customer status page on a phone: the repair is awaiting approval, with the quote, Approve quote and Decline buttons"
              />
            </VStack>
          </VStack>
        }
      >
        <Text>
          Each repair has a private status page. Customers see where their device is, approve or
          decline a quote, and read the updates you choose to share.
        </Text>
        <Link href="/features#customer-updates">How customer updates work</Link>
      </GalleryBand>
      <Section variant="transparent" padding={6}>
        <VStack hAlign="center">
          <VStack gap={10} maxWidth={960} width="100%">
            <PriceBand basePath="/" />
            <Faq items={HOME_FAQ} />
          </VStack>
        </VStack>
      </Section>
    </SiteFrame>
  );
}
