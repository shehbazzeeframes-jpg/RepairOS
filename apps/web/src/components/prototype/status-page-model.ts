/**
 * Mock data for the public status page prototype (/prototype/status?state=…&market=…), spec
 * sprint3 §12. Shapes follow the story's public page DTO idea (PS1.2/QA2.1): only what the
 * customer may see — first name, device, status, due, customer-visible notes/photos, the quote.
 */
import { SCENARIOS, computeLineMock, computeTotalsMock } from './quote-model';

export const PUBLIC_STATES = [
  'pending',
  'approved',
  'declined',
  'expired',
  'superseded',
  'in-repair',
  'ready',
  'collected',
  'link-expired',
  'invalid',
  'rate-limited',
] as const;
export type PublicState = (typeof PUBLIC_STATES)[number];
export type PublicMarket = 'US' | 'GB' | 'PK';

export function parsePublicState(v: string | undefined): PublicState {
  return (PUBLIC_STATES as readonly string[]).includes(v ?? '') ? (v as PublicState) : 'pending';
}
export function parsePublicMarket(v: string | undefined): PublicMarket {
  return v === 'US' || v === 'PK' ? v : 'GB';
}

/** PS1.2 progress line, mapped from status categories. */
export const PROGRESS_STEPS = ['Received', 'In repair', 'Ready', 'Collected'] as const;

export interface PublicPageData {
  state: PublicState;
  market: PublicMarket;
  shop: {
    name: string;
    hasLogo: boolean;
    phoneDisplay: string;
    phoneE164: string;
    whatsappE164: string | null;
    address: string;
    hoursToday: string;
    locale: string;
    currency: 'USD' | 'GBP' | 'PKR';
  };
  firstName: string;
  ticketNumber: string;
  device: string;
  status: {
    label: string;
    plain: string;
    sinceText: string;
    step: number;
    tone: 'info' | 'warning' | 'success' | 'neutral';
  };
  dueText: string | null;
  closedText: string | null;
  quote: null | {
    number: number;
    validUntilText: string;
    state: 'PENDING' | 'APPROVED' | 'DECLINED' | 'EXPIRED';
    /** The link pointed at an older revision (QA2.6): show the latest, still approvable. */
    wasSuperseded: boolean;
    decidedText?: string;
    pricesIncludeTax: boolean;
    taxWord: string;
    lines: {
      description: string;
      quantity: number;
      totalMinor: number;
      discountMinor: number;
      warrantyDays?: number;
      isIncluded: boolean;
    }[];
    totals: ReturnType<typeof computeTotalsMock>;
    termsVersion: number;
    terms: string;
  };
  notes: { whenText: string; text: string }[];
  photos: { id: string; thumbUrl: string; fullUrl: string; alt: string; caption: string | null }[];
}

const TERMS = `1. We repair the fault described on your receipt. The warranty covers the work we did and the parts we fitted, for the days shown.
2. We are not responsible for data on your device. Back it up before you leave it with us when you can.
3. We use your passcode only to test the repair, and delete it when the repair is closed.
4. Devices not collected within 90 days of our "ready" message may be recycled.
5. If we find more damage, we will ask you before doing extra work.`;

const SHOPS = {
  GB: {
    name: 'Fix It Phones',
    phoneDisplay: '020 7123 4567',
    phoneE164: '+442071234567',
    whatsappE164: null,
    address: '12 High Street, London SW1A 1AA',
    hoursToday: 'Open today 9:00–18:00',
    locale: 'en-GB',
    currency: 'GBP' as const,
    firstName: 'Ali',
  },
  US: {
    name: 'Brooklyn Phone Repair',
    phoneDisplay: '(718) 555-0142',
    phoneE164: '+17185550142',
    whatsappE164: null,
    address: '410 Atlantic Ave, Brooklyn, NY 11217',
    hoursToday: 'Open today 10:00 AM–7:00 PM',
    locale: 'en-US',
    currency: 'USD' as const,
    firstName: 'Maria',
  },
  PK: {
    name: 'Hafeez Mobile Clinic',
    phoneDisplay: '0300 1234567',
    phoneE164: '+923001234567',
    whatsappE164: '+923001234567',
    address: 'Shop 14, Hafeez Centre, Gulberg III, Lahore',
    hoursToday: 'Open today 11:00–21:00',
    locale: 'en-GB',
    currency: 'PKR' as const,
    firstName: 'Bilal',
  },
};

export function publicPageData(state: PublicState, market: PublicMarket): PublicPageData {
  const sc = SCENARIOS[market];
  const s = SHOPS[market];
  const us = market === 'US';
  const opts = { inclusive: sc.shop.pricesIncludeTax, wholeUnits: sc.shop.wholeUnits };
  const lines = sc.lines();
  const totals = computeTotalsMock(lines, opts);
  const quoteState =
    state === 'approved' || state === 'in-repair' || state === 'ready' || state === 'collected'
      ? 'APPROVED'
      : state === 'declined'
        ? 'DECLINED'
        : state === 'expired'
          ? 'EXPIRED'
          : 'PENDING';
  const status = {
    pending: {
      label: 'Waiting for your approval',
      plain: 'We’ve checked your device. Please look at the quote below.',
      step: 0,
      tone: 'warning' as const,
    },
    approved: {
      label: 'Approved – repair starting',
      plain: 'Thanks for approving. We’ll start the repair shortly.',
      step: 1,
      tone: 'info' as const,
    },
    declined: {
      label: 'Quote declined',
      plain: 'You declined the quote. We’ll be in touch about collecting your device.',
      step: 0,
      tone: 'neutral' as const,
    },
    expired: {
      label: 'Waiting for your approval',
      plain: 'Your quote has expired. Contact us for an updated price.',
      step: 0,
      tone: 'warning' as const,
    },
    superseded: {
      label: 'Waiting for your approval',
      plain: 'We’ve updated your quote. Please look at the latest one below.',
      step: 0,
      tone: 'warning' as const,
    },
    'in-repair': {
      label: 'In repair',
      plain: 'A technician is working on your device.',
      step: 1,
      tone: 'info' as const,
    },
    ready: {
      label: 'Ready for pickup',
      plain: 'Your device is ready. Bring your receipt or this page when you collect it.',
      step: 2,
      tone: 'success' as const,
    },
    collected: {
      label: 'Collected',
      plain: 'You collected your device. Thanks for choosing us.',
      step: 3,
      tone: 'neutral' as const,
    },
    'link-expired': { label: '', plain: '', step: 0, tone: 'neutral' as const },
    invalid: { label: '', plain: '', step: 0, tone: 'neutral' as const },
    'rate-limited': { label: '', plain: '', step: 0, tone: 'neutral' as const },
  }[state];
  return {
    state,
    market,
    shop: { ...s, hasLogo: market !== 'US' },
    firstName: s.firstName,
    ticketNumber: sc.ticket.number,
    device: sc.ticket.device,
    status: { ...status, sinceText: us ? 'since Dec 9, 10:42 AM' : 'since 9 Dec, 10:42' },
    dueText: state === 'collected' ? null : us ? 'Ready by Fri, Dec 11' : 'Ready by Fri 11 Dec',
    closedText:
      state === 'collected'
        ? us
          ? 'Collected on Dec 12, 2026'
          : 'Collected on 12 Dec 2026'
        : null,
    quote: {
      number: state === 'superseded' ? 2 : 1,
      wasSuperseded: state === 'superseded',
      validUntilText: us ? '12/23/2026' : '23/12/2026',
      state: quoteState,
      decidedText:
        quoteState === 'APPROVED'
          ? us
            ? 'You approved this quote on Dec 9 at 11:05 AM.'
            : 'You approved this quote on 9 Dec at 11:05.'
          : quoteState === 'DECLINED'
            ? us
              ? 'You declined this quote on Dec 9 at 11:05 AM.'
              : 'You declined this quote on 9 Dec at 11:05.'
            : quoteState === 'EXPIRED'
              ? us
                ? 'This quote expired on Dec 23, 2026.'
                : 'This quote expired on 23 Dec 2026.'
              : undefined,
      pricesIncludeTax: sc.shop.pricesIncludeTax,
      taxWord: sc.shop.taxWord,
      lines: lines.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        totalMinor: computeLineMock(l, opts).totalMinor,
        discountMinor: l.discountMinor,
        warrantyDays: l.warrantyDays,
        isIncluded: l.chargeMode === 'INCLUDED',
      })),
      totals,
      termsVersion: 3,
      terms: TERMS,
    },
    notes: [
      {
        whenText: us ? 'Dec 9, 10:40 AM' : '9 Dec, 10:40',
        text: `We checked your ${sc.ticket.device}. ${sc.ticket.issues.join(' and ')} confirmed; everything else works.`,
      },
      {
        whenText: us ? 'Dec 8, 4:15 PM' : '8 Dec, 16:15',
        text: 'We’ve received your device and will check it today.',
      },
    ],
    photos: [
      {
        id: 'p1',
        thumbUrl: '/prototype/front-crack-thumb.jpg',
        fullUrl: '/prototype/front-crack.jpg',
        alt: 'Photo 1: front of the device',
        caption: 'The crack, as we received it',
      },
      {
        id: 'p2',
        thumbUrl: '/prototype/back-thumb.jpg',
        fullUrl: '/prototype/back.jpg',
        alt: 'Photo 2: back of the device',
        caption: null,
      },
      {
        id: 'p3',
        thumbUrl: '/prototype/port-thumb.jpg',
        fullUrl: '/prototype/port.jpg',
        alt: 'Photo 3: charging port',
        caption: 'Some dust in the charging port',
      },
    ],
  };
}
