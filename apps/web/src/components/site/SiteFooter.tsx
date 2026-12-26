'use client';

import { Grid } from '@astryxdesign/core/Grid';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { PRODUCT_NAME } from '@repairos/contracts';
import { siteCtas, useSiteSession } from '@/lib/site-session';

interface FooterLink {
  label: string;
  href: string;
  external?: boolean;
}

/** Site footer (spec sprint7 §2.1): four columns, each titled by an h2, inside a "Footer" nav landmark. */
export function SiteFooter() {
  const session = useSiteSession();
  const { supportEmail, statusPageUrl, sitePublic } = session.config;
  const { primary } = siteCtas(session);
  const columns: { title: string; links: FooterLink[] }[] = [
    {
      title: 'Product',
      links: [
        { label: 'Features', href: '/features' },
        { label: 'Pricing', href: '/pricing' },
        { label: "What's new", href: '/help/whats-new' },
      ],
    },
    {
      title: 'Help',
      links: [
        { label: 'Help center', href: '/help' },
        ...(statusPageUrl ? [{ label: 'Status', href: statusPageUrl, external: true }] : []),
        ...(supportEmail ? [{ label: 'Contact', href: `mailto:${supportEmail}` }] : []),
      ],
    },
    {
      title: 'Legal',
      links: [
        { label: 'Terms', href: '/legal/terms' },
        { label: 'Privacy', href: '/legal/privacy' },
        { label: 'DPA', href: '/legal/dpa' },
        { label: 'Subprocessors', href: '/legal/subprocessors' },
        { label: 'Cookies', href: '/legal/cookies' },
      ],
    },
    {
      title: 'Account',
      links: session.signedIn ? [primary] : [{ label: 'Sign in', href: '/sign-in' }, primary],
    },
  ];
  return (
    <Section variant="muted" dividers={['top']} padding={8} data-print-hide>
      <VStack gap={6} as="nav" aria-label="Footer">
        <Grid columns={{ minWidth: 160, max: 4 }} gap={6}>
          {columns.map((c) => (
            <VStack key={c.title} gap={2}>
              <Heading level={2}>
                <Text type="label">{c.title}</Text>
              </Heading>
              <List density="compact" edge="flush">
                {c.links.map((l) => (
                  <ListItem
                    key={l.label}
                    label={
                      <Link href={l.href} isExternalLink={l.external} color="primary">
                        {l.label}
                      </Link>
                    }
                  />
                ))}
              </List>
            </VStack>
          ))}
        </Grid>
        <VStack gap={1}>
          <Text type="supporting" color="secondary">
            © 2026 {PRODUCT_NAME}. Prices exclude tax.
          </Text>
          {sitePublic ? null : (
            <Text type="supporting" color="secondary">
              Preview site: not yet public.
            </Text>
          )}
        </VStack>
      </VStack>
    </Section>
  );
}
