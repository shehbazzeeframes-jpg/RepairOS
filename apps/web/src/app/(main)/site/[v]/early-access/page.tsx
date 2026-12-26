import { notFound } from 'next/navigation';
import { EarlyAccessForm } from '@/components/site/EarlyAccessForm';
import { siteConfig } from '@/lib/site/config';
import { pageMetadata, regionVariantParams } from '@/lib/site/metadata';

export const dynamicParams = false;
export const generateStaticParams = regionVariantParams;
export const metadata = pageMetadata({
  path: '/early-access',
  title: 'Request early access',
  description: "We're onboarding a small group of repair shops first. Tell us about yours.",
});

/** `/early-access` (PB1.6): NotFound when the site's early-access flag is off. */
export default function EarlyAccessPage() {
  if (!siteConfig().earlyAccess) notFound();
  return <EarlyAccessForm />;
}
