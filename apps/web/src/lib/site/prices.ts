import {
  MARKET_DEFAULTS,
  PLAN_DISPLAY_PRICES,
  SITE_REGION_TO_PRICE_REGION,
  type BillingInterval,
  type SiteRegion,
} from '@repairos/contracts';
import { formatMoney } from '@/lib/format';

/**
 * Site prices (MK2.3, G26): every figure comes from `PLAN_DISPLAY_PRICES`, the same table the Billing page uses, so
 * the site and the app can't disagree. Whole amounts drop their decimals ("$50", "£40").
 */

function localeFor(region: SiteRegion): string {
  return MARKET_DEFAULTS[SITE_REGION_TO_PRICE_REGION[region]].locale;
}

/** "$50", "£384", "$19.20". */
export function sitePrice(region: SiteRegion, amountMinor: number): string {
  const p = PLAN_DISPLAY_PRICES[SITE_REGION_TO_PRICE_REGION[region]];
  const text = formatMoney(amountMinor, { currency: p.currency, locale: localeFor(region) });
  return amountMinor % 100 === 0 ? text.replace(/[.,]00(?=\D*$)/, '') : text;
}

export function planPrice(region: SiteRegion, interval: BillingInterval): string {
  return sitePrice(
    region,
    PLAN_DISPLAY_PRICES[SITE_REGION_TO_PRICE_REGION[region]].standard[interval],
  );
}

/** U9: "Same as $40 a month" only when the annual price divides into whole units. */
export function annualPerMonth(
  region: SiteRegion,
  kind: 'standard' | 'extraUser' = 'standard',
): string | null {
  const year = PLAN_DISPLAY_PRICES[SITE_REGION_TO_PRICE_REGION[region]][kind].year;
  const perMonth = year / 12;
  return Number.isInteger(perMonth) && perMonth % 100 === 0 ? sitePrice(region, perMonth) : null;
}

/** Annual saving against 12 monthly payments, in whole percent ("20"). */
export function annualSavingPct(region: SiteRegion): number {
  const p = PLAN_DISPLAY_PRICES[SITE_REGION_TO_PRICE_REGION[region]].standard;
  return Math.round((1 - p.year / (p.month * 12)) * 100);
}

export const TAX_LINE: Record<SiteRegion, string> = {
  us: '+ sales tax where applicable',
  uk: '+ VAT',
  pk: '+ tax where applicable. Billed in US dollars.',
};

const CURRENCY_WORDS: Record<string, [string, string]> = {
  USD: ['US dollar', 'US dollars'],
  GBP: ['pound', 'pounds'],
};
const TAX_SPOKEN: Record<SiteRegion, string> = {
  us: 'plus sales tax where applicable',
  uk: 'plus VAT',
  pk: 'plus tax where applicable, billed in US dollars',
};

/** §2.4 accessibility: the price as one sentence, "50 US dollars a store a month, plus sales tax where applicable". */
export function spokenPlanPrice(region: SiteRegion, interval: BillingInterval): string {
  const p = PLAN_DISPLAY_PRICES[SITE_REGION_TO_PRICE_REGION[region]];
  const amount = p.standard[interval] / 100;
  const [one, many] = CURRENCY_WORDS[p.currency] ?? [p.currency, p.currency];
  return `${amount} ${amount === 1 ? one : many} a store a ${interval}, ${TAX_SPOKEN[region]}`;
}

/** Home price band: "From $50 a store a month" + the region's tail. */
export function fromPriceTail(region: SiteRegion): string {
  return region === 'uk'
    ? 'a store a month + VAT'
    : region === 'pk'
      ? 'a store a month, billed in US dollars'
      : 'a store a month';
}

export function smsBundle(region: SiteRegion): { segments: number; price: string } | null {
  const b = PLAN_DISPLAY_PRICES[SITE_REGION_TO_PRICE_REGION[region]].smsBundle;
  return b ? { segments: b.segments, price: sitePrice(region, b.amountMinor) } : null;
}

export function extraUserLine(region: SiteRegion): string {
  const p = PLAN_DISPLAY_PRICES[SITE_REGION_TO_PRICE_REGION[region]].extraUser;
  return `${sitePrice(region, p.month)} a month (${sitePrice(region, p.year)} a year)`;
}
