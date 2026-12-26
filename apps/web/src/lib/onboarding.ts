'use client';

/* Sprint 7 onboarding (spec sprint7 §7): welcome dialog, Getting started items, skips and "How?" articles. */

import { GETTING_STARTED_ORDER, ONBOARDING_PATHS, SKIPPABLE_ITEMS, type AnyGettingStartedItemKey, type GettingStarted } from '@repairos/contracts';
import { z } from 'zod';
import { apiFetch } from './api';
import { apiPath } from './sprint3-queries';

/**
 * Help slugs for the launch articles (story HC1.6). Slugs are the kebab-case of the article titles; reconcile with
 * the help-center content (feat/s7-site) at merge.
 */
export const HELP_SLUGS = {
  gettingStarted: 'getting-started-in-15-minutes',
  tax: 'set-up-tax',
  priceList: 'build-your-price-list',
  invite: 'invite-your-team-and-roles',
  checkIn: 'check-in-a-device',
  printing: 'printing-receipts-and-labels',
  products: 'products-stock-and-stock-takes',
  register: 'opening-and-closing-the-register',
  billing: 'trial-subscription-and-read-only-mode',
  importCustomers: 'import-customers-and-devices',
  importTickets: 'import-open-repairs',
  twoFactor: 'two-step-verification-and-sessions',
  importSources: 'import-customers-and-devices',
} as const;

export const ITEM_COPY: Record<AnyGettingStartedItemKey, { label: string; href: string; help: string }> = {
  watch_tour: { label: 'Watch the 3-minute tour', href: '/', help: HELP_SLUGS.gettingStarted },
  shop_details: { label: 'Shop details and logo', href: '/settings/general', help: HELP_SLUGS.gettingStarted },
  tax_rates: { label: 'Tax rates checked', href: '/settings/tax', help: HELP_SLUGS.tax },
  price_list: { label: 'Price list', href: '/settings/price-list', help: HELP_SLUGS.priceList },
  import_customers: { label: 'Import your customers', href: '/customers/import', help: HELP_SLUGS.importCustomers },
  import_tickets: { label: 'Import open repairs', href: '/tickets/import', help: HELP_SLUGS.importTickets },
  products: { label: 'Add products', href: '/inventory/products', help: HELP_SLUGS.products },
  invite_team: { label: 'Invite your team', href: '/settings/staff', help: HELP_SLUGS.invite },
  print_test: { label: 'Print a test receipt and label', href: '/settings/printing', help: HELP_SLUGS.printing },
  open_register: { label: 'Open the register', href: '/sales/register', help: HELP_SLUGS.register },
  first_ticket: { label: 'Check in your first device', href: '/tickets/new', help: HELP_SLUGS.checkIn },
  two_factor: { label: 'Turn on two-step verification', href: '/profile/security?enable=1', help: HELP_SLUGS.twoFactor },
  subscribe: { label: 'Subscribe', href: '/settings/billing', help: HELP_SLUGS.billing },
};

export const isSkippable = (key: string) => SKIPPABLE_ITEMS.includes(key);

export type GettingStartedItem = GettingStarted['items'][number];

/** U24 order; unknown keys keep their API order at the end. */
export function orderItems(items: readonly GettingStartedItem[]): GettingStartedItem[] {
  const rank = (k: string) => {
    const i = (GETTING_STARTED_ORDER as readonly string[]).indexOf(k);
    return i === -1 ? GETTING_STARTED_ORDER.length : i;
  };
  return [...items].sort((a, b) => rank(a.key) - rank(b.key));
}

/** Done or skipped (skipped counts as done for progress, OB1.2). */
export const isSettled = (i: GettingStartedItem) => i.done || i.skipped === true;

export const skipItem = (itemKey: string) => apiFetch(ONBOARDING_PATHS.skips, z.unknown(), { method: 'POST', json: { itemKey } });
export const unskipItem = (itemKey: string) => apiFetch(apiPath(ONBOARDING_PATHS.skip, { itemKey }), z.unknown(), { method: 'DELETE' });
export const markTourOpened = () => apiFetch(ONBOARDING_PATHS.tourOpened, z.unknown(), { method: 'POST' });
export const markWelcomeSeen = () => apiFetch(ONBOARDING_PATHS.welcomeSeen, z.unknown(), { method: 'POST' });
