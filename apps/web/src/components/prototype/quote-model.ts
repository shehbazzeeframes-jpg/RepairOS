/**
 * Mock data and an INLINE tax mock for the Sprint 3 quote prototype (/prototype/quote).
 *
 * The real engine is `computeLine` / `computeTicketTotals` in packages/contracts (LI3.1: the web
 * never computes its own totals). This file follows the LI3 rules only so the prototype shows real
 * US/UK/PK numbers; it is deleted with the prototype when the Quote panel ships.
 */
import type { CountryCode, CurrencyCode } from '@repairos/contracts';

export type TaxClass = 'GOODS' | 'SERVICES' | 'EXEMPT';
export type LineKind = 'SERVICE' | 'PART' | 'CUSTOM';

export interface TaxRateMock {
  id: string;
  name: string;
  rateMilliPct: number;
}

export interface MarketShop {
  country: CountryCode;
  name: string;
  currency: CurrencyCode;
  locale: string;
  pricesIncludeTax: boolean;
  /** "VAT" / "sales tax" / "tax", for "incl. VAT". */
  taxWord: string;
  defaults: { GOODS: TaxRateMock; SERVICES: TaxRateMock };
  /** Whole-rupee rounding (B6). */
  wholeUnits: boolean;
  channel: 'SMS' | 'WHATSAPP';
  phoneDisplay: string;
}

export interface CatalogItem {
  id: string;
  kind: 'SERVICE' | 'PART';
  name: string;
  appliesTo: string;
  /** Rank group for PL2: 0 exact model, 1 same brand, 2 same type, 3 any, 4 other model. */
  rank: 0 | 1 | 2 | 3 | 4;
  priceMinor: number;
  taxClass: TaxClass;
  durationText?: string;
  warrantyDays?: number;
  sku?: string;
  suggested?: boolean;
  /** Linked default parts (B5). */
  parts?: { name: string; priceMinor: number; mode: 'INCLUDED' | 'SEPARATE'; taxClass: TaxClass }[];
}

export type QuoteLine = {
  id: string;
  kind: LineKind;
  parentId?: string;
  chargeMode?: 'INCLUDED' | 'SEPARATE';
  description: string;
  quantity: number;
  listUnitPriceMinor: number | null;
  unitPriceMinor: number;
  discountMinor: number;
  discountPercentBp?: number;
  reason?: string;
  taxClass: TaxClass;
  taxRateName: string;
  rateMilliPct: number;
  warrantyDays?: number;
};

export interface ComputedLine {
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
}

const D = 100_000;

/** Half-up to a multiple of `step` for non-negative `num / den` (integer arithmetic only). */
export function roundHalfUpDiv(num: number, den: number, step = 1): number {
  return Math.floor((2 * num + den * step) / (2 * den * step)) * step;
}

/** LI3.3–3.5, per line. */
export function computeLineMock(
  l: Pick<QuoteLine, 'unitPriceMinor' | 'quantity' | 'discountMinor' | 'rateMilliPct'>,
  opts: { inclusive: boolean; wholeUnits: boolean },
): ComputedLine {
  const step = opts.wholeUnits ? 100 : 1;
  const gross = l.unitPriceMinor * l.quantity;
  const after = gross - l.discountMinor;
  if (!opts.inclusive) {
    const tax = roundHalfUpDiv(after * l.rateMilliPct, D, step);
    return { grossMinor: gross, netMinor: after, taxMinor: tax, totalMinor: after + tax };
  }
  const net = roundHalfUpDiv(after * D, D + l.rateMilliPct, step);
  return { grossMinor: gross, netMinor: net, taxMinor: after - net, totalMinor: after };
}

export interface Totals {
  subtotalMinor: number;
  discountTotalMinor: number;
  taxLines: { name: string; rateMilliPct: number; amountMinor: number }[];
  totalMinor: number;
}

/** LI3.6: sums of line amounts, tax grouped by (name, rate), highest rate first. */
export function computeTotalsMock(
  lines: readonly QuoteLine[],
  opts: { inclusive: boolean; wholeUnits: boolean },
): Totals {
  const groups = new Map<string, { name: string; rateMilliPct: number; amountMinor: number }>();
  let subtotal = 0;
  let discount = 0;
  let total = 0;
  for (const l of lines) {
    const c = computeLineMock(l, opts);
    subtotal += c.netMinor;
    discount += l.discountMinor;
    total += c.totalMinor;
    if (l.taxClass === 'EXEMPT') continue;
    const key = `${l.taxRateName}|${l.rateMilliPct}`;
    const g = groups.get(key) ?? {
      name: l.taxRateName,
      rateMilliPct: l.rateMilliPct,
      amountMinor: 0,
    };
    g.amountMinor += c.taxMinor;
    groups.set(key, g);
  }
  return {
    subtotalMinor: subtotal,
    discountTotalMinor: discount,
    taxLines: [...groups.values()].sort((a, b) => b.rateMilliPct - a.rateMilliPct),
    totalMinor: total,
  };
}

/** What a sent revision froze: compared with the current lines for "Changed since Q2" (QA4). */
export function quoteSignature(lines: readonly QuoteLine[]): string {
  return lines
    .map((l) =>
      [l.description, l.quantity, l.unitPriceMinor, l.discountMinor, l.rateMilliPct].join(':'),
    )
    .join('|');
}

export function rateFor(shop: MarketShop, taxClass: TaxClass): TaxRateMock {
  if (taxClass === 'EXEMPT') return { id: 'exempt', name: 'Exempt', rateMilliPct: 0 };
  return shop.defaults[taxClass];
}

let seq = 100;
const nextId = () => `ln_${++seq}`;

/** Adding a catalogue item: the service line plus its linked parts as separate lines (LI1.2, B5). */
export function linesFromCatalog(shop: MarketShop, item: CatalogItem): QuoteLine[] {
  const rate = rateFor(shop, item.taxClass);
  const main: QuoteLine = {
    id: nextId(),
    kind: item.kind,
    description: item.name,
    quantity: 1,
    listUnitPriceMinor: item.priceMinor,
    unitPriceMinor: item.priceMinor,
    discountMinor: 0,
    taxClass: item.taxClass,
    taxRateName: rate.name,
    rateMilliPct: rate.rateMilliPct,
    warrantyDays: item.kind === 'SERVICE' ? item.warrantyDays : undefined,
  };
  const parts = (item.parts ?? []).map<QuoteLine>((p) => {
    const r = rateFor(shop, p.taxClass);
    const price = p.mode === 'INCLUDED' ? 0 : p.priceMinor;
    return {
      id: nextId(),
      kind: 'PART',
      parentId: main.id,
      chargeMode: p.mode,
      description: p.name,
      quantity: 1,
      listUnitPriceMinor: price,
      unitPriceMinor: price,
      discountMinor: 0,
      taxClass: p.taxClass,
      taxRateName: r.name,
      rateMilliPct: r.rateMilliPct,
    };
  });
  return [main, ...parts];
}

export function customLine(
  shop: MarketShop,
  description: string,
  priceMinor: number,
  taxClass: TaxClass = 'SERVICES',
): QuoteLine {
  const rate = rateFor(shop, taxClass);
  return {
    id: nextId(),
    kind: 'CUSTOM',
    description,
    quantity: 1,
    listUnitPriceMinor: null,
    unitPriceMinor: priceMinor,
    discountMinor: 0,
    taxClass,
    taxRateName: rate.name,
    rateMilliPct: rate.rateMilliPct,
  };
}

// ---------- Markets ----------

export const MARKETS: Record<'US' | 'GB' | 'PK', MarketShop> = {
  US: {
    country: 'US',
    name: 'Brooklyn Phone Repair',
    currency: 'USD',
    locale: 'en-US',
    pricesIncludeTax: false,
    taxWord: 'sales tax',
    defaults: {
      GOODS: { id: 'ny', name: 'NY sales tax', rateMilliPct: 8875 },
      SERVICES: { id: 'ny', name: 'NY sales tax', rateMilliPct: 8875 },
    },
    wholeUnits: false,
    channel: 'SMS',
    phoneDisplay: '(718) 555-0142',
  },
  GB: {
    country: 'GB',
    name: 'Fix It Phones',
    currency: 'GBP',
    locale: 'en-GB',
    pricesIncludeTax: true,
    taxWord: 'VAT',
    defaults: {
      GOODS: { id: 'vat', name: 'VAT', rateMilliPct: 20000 },
      SERVICES: { id: 'vat', name: 'VAT', rateMilliPct: 20000 },
    },
    wholeUnits: false,
    channel: 'SMS',
    phoneDisplay: '07700 900123',
  },
  PK: {
    country: 'PK',
    name: 'Hafeez Mobile Clinic',
    currency: 'PKR',
    locale: 'en-GB',
    pricesIncludeTax: false,
    taxWord: 'tax',
    defaults: {
      GOODS: { id: 'gst', name: 'GST', rateMilliPct: 18000 },
      SERVICES: { id: 'pst', name: 'Punjab sales tax on services', rateMilliPct: 16000 },
    },
    wholeUnits: true,
    channel: 'WHATSAPP',
    phoneDisplay: '0300 1234567',
  },
};

export interface MarketScenario {
  shop: MarketShop;
  ticket: {
    number: string;
    device: string;
    customer: string;
    issues: string[];
    estimateMinor: number;
  };
  catalog: CatalogItem[];
  lines: () => QuoteLine[];
}

const by = (shop: MarketShop, items: CatalogItem[], picks: [string, Partial<QuoteLine>?][]) => () =>
  picks.flatMap(([id, patch]) => {
    const item = items.find((i) => i.id === id)!;
    const [main, ...rest] = linesFromCatalog(shop, item);
    return [{ ...main!, ...patch }, ...rest];
  });

const usCatalog: CatalogItem[] = [
  {
    id: 'us1',
    kind: 'SERVICE',
    name: 'Screen replacement – iPhone 13',
    appliesTo: 'Apple iPhone 13',
    rank: 0,
    priceMinor: 17900,
    taxClass: 'SERVICES',
    durationText: '1 h',
    warrantyDays: 90,
    suggested: true,
    parts: [{ name: 'iPhone 13 OLED screen', priceMinor: 0, mode: 'INCLUDED', taxClass: 'GOODS' }],
  },
  {
    id: 'us2',
    kind: 'SERVICE',
    name: 'Battery replacement – iPhone 13',
    appliesTo: 'Apple iPhone 13',
    rank: 0,
    priceMinor: 8900,
    taxClass: 'SERVICES',
    durationText: '45 min',
    warrantyDays: 90,
  },
  {
    id: 'us3',
    kind: 'SERVICE',
    name: 'Charging port cleaning',
    appliesTo: 'Any Apple phone',
    rank: 1,
    priceMinor: 2999,
    taxClass: 'SERVICES',
    durationText: '15 min',
    warrantyDays: 30,
  },
  {
    id: 'us4',
    kind: 'SERVICE',
    name: 'Diagnostic',
    appliesTo: 'Any device',
    rank: 3,
    priceMinor: 0,
    taxClass: 'SERVICES',
    durationText: '30 min',
    warrantyDays: 0,
  },
  {
    id: 'us5',
    kind: 'PART',
    name: 'Tempered glass protector',
    appliesTo: 'Apple iPhone 13 · SKU TG-IP13',
    rank: 0,
    priceMinor: 1499,
    taxClass: 'GOODS',
    sku: 'TG-IP13',
  },
  {
    id: 'us6',
    kind: 'SERVICE',
    name: 'Screen replacement – iPhone 14',
    appliesTo: 'Apple iPhone 14',
    rank: 4,
    priceMinor: 19900,
    taxClass: 'SERVICES',
    durationText: '1 h',
    warrantyDays: 90,
  },
];
const ukCatalog: CatalogItem[] = [
  {
    id: 'uk1',
    kind: 'SERVICE',
    name: 'Battery replacement – Galaxy S23',
    appliesTo: 'Samsung Galaxy S23',
    rank: 0,
    priceMinor: 12999,
    taxClass: 'SERVICES',
    durationText: '1 h',
    warrantyDays: 90,
    suggested: true,
    parts: [{ name: 'Galaxy S23 battery', priceMinor: 0, mode: 'INCLUDED', taxClass: 'GOODS' }],
  },
  {
    id: 'uk2',
    kind: 'SERVICE',
    name: 'Back glass replacement – Galaxy S23',
    appliesTo: 'Samsung Galaxy S23',
    rank: 0,
    priceMinor: 8900,
    taxClass: 'SERVICES',
    durationText: '1 h 30 min',
    warrantyDays: 90,
    suggested: true,
  },
  {
    id: 'uk3',
    kind: 'SERVICE',
    name: 'Free diagnostic',
    appliesTo: 'Any device',
    rank: 3,
    priceMinor: 0,
    taxClass: 'SERVICES',
    durationText: '30 min',
    warrantyDays: 0,
  },
  {
    id: 'uk4',
    kind: 'PART',
    name: 'USB-C fast charger 25W',
    appliesTo: 'Any phone · SKU CH-25W',
    rank: 3,
    priceMinor: 1999,
    taxClass: 'GOODS',
    sku: 'CH-25W',
  },
];
const pkCatalog: CatalogItem[] = [
  {
    id: 'pk1',
    kind: 'SERVICE',
    name: 'Screen replacement – Galaxy A54',
    appliesTo: 'Samsung Galaxy A54',
    rank: 0,
    priceMinor: 499900,
    taxClass: 'SERVICES',
    durationText: '2 h',
    warrantyDays: 30,
    suggested: true,
    parts: [
      { name: 'Galaxy A54 screen (OEM)', priceMinor: 1850000, mode: 'SEPARATE', taxClass: 'GOODS' },
    ],
  },
  {
    id: 'pk2',
    kind: 'SERVICE',
    name: 'Software flashing',
    appliesTo: 'Any Samsung phone',
    rank: 1,
    priceMinor: 150000,
    taxClass: 'SERVICES',
    durationText: '1 h',
    warrantyDays: 7,
  },
  {
    id: 'pk3',
    kind: 'PART',
    name: 'Tempered glass',
    appliesTo: 'Samsung Galaxy A54 · SKU TG-A54',
    rank: 0,
    priceMinor: 45000,
    taxClass: 'GOODS',
    sku: 'TG-A54',
  },
];

export const SCENARIOS: Record<'US' | 'GB' | 'PK', MarketScenario> = {
  US: {
    shop: MARKETS.US,
    ticket: {
      number: 'T-1042',
      device: 'Apple iPhone 13',
      customer: 'Maria Lopez',
      issues: ['Screen cracked'],
      estimateMinor: 18000,
    },
    catalog: usCatalog,
    lines: by(MARKETS.US, usCatalog, [
      ['us1'],
      [
        'us5',
        { quantity: 2, discountMinor: 300, discountPercentBp: 1000, reason: 'Repeat customer' },
      ],
    ]),
  },
  GB: {
    shop: MARKETS.GB,
    ticket: {
      number: 'FIX-2207',
      device: 'Samsung Galaxy S23',
      customer: 'Ali Khan',
      issues: ['Battery drains fast', 'Back glass cracked'],
      estimateMinor: 12000,
    },
    catalog: ukCatalog,
    lines: () => [
      ...by(MARKETS.GB, ukCatalog, [['uk1'], ['uk3']])(),
      customLine(MARKETS.GB, 'Clean water damage from charging port', 1500),
    ],
  },
  PK: {
    shop: MARKETS.PK,
    ticket: {
      number: 'HMC-0318',
      device: 'Samsung Galaxy A54',
      customer: 'Bilal Ahmed',
      issues: ['Screen cracked'],
      estimateMinor: 2500000,
    },
    catalog: pkCatalog,
    lines: by(MARKETS.PK, pkCatalog, [['pk1'], ['pk3']]),
  },
};
