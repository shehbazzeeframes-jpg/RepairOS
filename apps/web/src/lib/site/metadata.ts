import { PRODUCT_NAME, type Role } from '@repairos/contracts';
import type { Metadata } from 'next';
import { SITE_SESSION_VARIANT_KEYS, SITE_VARIANT_KEYS } from './variant';

/** MK4.1: title "{Page} · RepairOS" (root template), description, canonical public URL, OG/Twitter with one image. */
export function pageMetadata(o: {
  path: string;
  title: string;
  description: string;
  absoluteTitle?: boolean;
}): Metadata {
  const fullTitle = o.absoluteTitle ? o.title : `${o.title} · ${PRODUCT_NAME}`;
  return {
    title: o.absoluteTitle ? { absolute: o.title } : o.title,
    description: o.description,
    alternates: { canonical: o.path },
    openGraph: {
      title: fullTitle,
      description: o.description,
      url: o.path,
      siteName: PRODUCT_NAME,
      type: 'website',
      images: [
        { url: '/marketing/og.png', width: 1200, height: 630, alt: `${PRODUCT_NAME} ticket list` },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title: fullTitle,
      description: o.description,
      images: ['/marketing/og.png'],
    },
  };
}

/** `generateStaticParams` for region pages (6 variants) and region-free pages (signed in/out only). */
export const regionVariantParams = () => SITE_VARIANT_KEYS.map((v) => ({ v }));
export const sessionVariantParams = () => SITE_SESSION_VARIANT_KEYS.map((v) => ({ v }));

/** "20 Dec 2026" for a YYYY-MM-DD date. */
export function contentDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${iso}T00:00:00Z`));
}

const ROLE_WORDS: Record<Role, string> = {
  OWNER: 'owners',
  MANAGER: 'managers',
  FRONT_DESK: 'front desk',
  TECHNICIAN: 'technicians',
};

/** "For owners and managers"; null when an article is for everyone. */
export function forRolesLine(roles: readonly Role[]): string | null {
  if (roles.length === 0 || roles.length === 4) return null;
  const words = roles.map((r) => ROLE_WORDS[r]);
  const list =
    words.length === 1
      ? words[0]
      : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
  return `For ${list}`;
}
