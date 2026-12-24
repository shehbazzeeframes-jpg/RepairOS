/**
 * Pure helpers for the Quote panel (spec sprint3 §3). Display only: every saved amount and total
 * comes from the API. The one calculation here is the Edit line dialog's live preview, which calls
 * the contracts' own `computeLine` (R1) so it can never drift from what the API stores.
 */
import {
  PRICE_CHANGE_REASON_LABELS,
  computeLine,
  formatRate,
  lineInputProblem,
  parseMajorAmount,
  type CurrencyCode,
  type PriceChangeReason,
  type QuoteRevision,
  type QuoteSentVia,
  type QuoteSummary,
  type TaxClass,
  type TaxRowSchema,
  type TicketItem,
  type UpdateTicketItemInput,
} from '@repairos/contracts';

export const CURRENCY_SYMBOL: Record<CurrencyCode, string> = { GBP: '£', USD: '$', PKR: 'Rs' };

/** "incl. VAT" / "excl. sales tax" / "excl. tax" (PL4.1). */
export function priceModeLabel(pricesIncludeTax: boolean, country: string): string {
  const word = country === 'GB' ? 'VAT' : country === 'US' ? 'sales tax' : 'tax';
  return `${pricesIncludeTax ? 'incl.' : 'excl.'} ${word}`;
}

/** Lines show the rate only ("20%", "Exempt"), R17. */
export function lineTaxLabel(item: Pick<TicketItem, 'taxClass' | 'rateMilliPct'>, locale = 'en-US'): string {
  return item.taxClass === 'EXEMPT' ? 'Exempt' : formatRate(item.rateMilliPct, locale);
}

/** Totals rows: "VAT 20%" (exclusive) / "Includes VAT 20%" (inclusive). */
export function taxRowLabel(row: Pick<TaxRowSchema, 'name' | 'rateMilliPct'>, inclusive: boolean, locale = 'en-US'): string {
  const base = `${row.name} ${formatRate(row.rateMilliPct, locale)}`;
  return inclusive ? `Includes ${base}` : base;
}

export const SENT_VIA_LABELS: Record<QuoteSentVia, string> = {
  SMS: 'SMS',
  WHATSAPP: 'WhatsApp',
  EMAIL: 'email',
  COPIED: 'copied link',
  NONE: 'recorded at the counter',
};

export type QuoteStripState = 'NOT_SENT' | 'PENDING' | 'APPROVED' | 'DECLINED' | 'EXPIRED' | 'SUPERSEDED';

/** Status strip (§3.6): state + one line of supporting text. `time` formats an ISO time in the shop. */
export function quoteStrip(
  quote: Pick<QuoteSummary, 'latestRevision'>,
  money: (minor: number) => string,
  time: (iso: string) => string,
  date: (iso: string) => string,
): { state: QuoteStripState; text: string } {
  const r = quote.latestRevision;
  if (!r) return { state: 'NOT_SENT', text: 'Not sent' };
  const total = money(r.totals.totalMinor);
  switch (r.state) {
    case 'PENDING':
      return {
        state: 'PENDING',
        text: r.sentVia && r.sentVia !== 'NONE' && r.sentAt
          ? `${r.label} sent by ${SENT_VIA_LABELS[r.sentVia]} ${time(r.sentAt)} · ${total}`
          : `${r.label} · ${total}`,
      };
    case 'APPROVED':
    case 'DECLINED': {
      const d = r.decision;
      const how = d ? (d.channel === 'LINK' ? 'by link' : d.channel === 'PHONE' ? '(by phone)' : '(in person)') : '';
      const verb = r.state === 'APPROVED' ? 'approved' : 'declined';
      return { state: r.state, text: [`${r.label} ${verb}`, how, d ? time(d.createdAt) : null].filter(Boolean).join(' ') + ` · ${total}` };
    }
    case 'EXPIRED':
      return { state: 'EXPIRED', text: `${r.label} expired ${date(r.expiresAt)}` };
    case 'SUPERSEDED':
      return { state: 'SUPERSEDED', text: `${r.label} replaced` };
  }
}

/** Primary header button (§3.6, R15). */
export function sendQuoteLabel(q: Pick<QuoteSummary, 'latestRevision' | 'isOutOfDate'>): string {
  const r = q.latestRevision;
  if (!r) return 'Send quote';
  if (q.isOutOfDate) return 'Send updated quote';
  if (r.state === 'PENDING') return 'Resend quote';
  return 'Send updated quote';
}

/** "Price changed · was £129.99" etc. (badges from the contracts' `lineBadges`). */
export function unitCellText(item: Pick<TicketItem, 'unitPriceMinor' | 'chargeMode'>, money: (n: number) => string): string {
  if (item.unitPriceMinor === 0) return item.chargeMode === 'INCLUDED' ? '—' : 'Free';
  return money(item.unitPriceMinor);
}

/** "10%" / "12.5%" from basis points. */
export function percentText(bp: number): string {
  return `${Number((bp / 100).toFixed(2))}%`;
}

/** "10" / "12.5" / "12,5" → basis points; null when not 0.01–100. */
export function parsePercentBp(text: string): number | null {
  const s = text.trim().replace('%', '').replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const bp = Math.round(Number(s) * 100);
  return bp >= 1 && bp <= 10_000 ? bp : null;
}

export const PRICE_CHANGE_REASONS = (Object.keys(PRICE_CHANGE_REASON_LABELS) as PriceChangeReason[]).map((value) => ({
  value,
  label: PRICE_CHANGE_REASON_LABELS[value],
}));

/** What the Edit line dialog holds while someone types. */
export interface LineDraft {
  description: string;
  /** Unit price text in major units. */
  price: string;
  discountMode: 'amount' | 'percent';
  /** Discount text (major units or percent); empty = none. */
  discount: string;
  reason: PriceChangeReason | '';
  note: string;
  /** Custom lines only (Sprint 5 WA1.2): warranty days, null = none. */
  warrantyDays?: number | null;
}

export function draftFromItem(item: TicketItem, currency: CurrencyCode): LineDraft {
  const major = (minor: number) => (currency === 'PKR' ? String(minor / 100) : (minor / 100).toFixed(2));
  return {
    description: item.description,
    price: major(item.unitPriceMinor),
    discountMode: item.discountPercentBp ? 'percent' : 'amount',
    discount: item.discountPercentBp
      ? String(item.discountPercentBp / 100)
      : item.discountMinor
        ? major(item.discountMinor)
        : '',
    reason: item.priceOverride?.reason ?? item.discountReason?.reason ?? '',
    note: item.priceOverride?.note ?? item.discountReason?.note ?? '',
    warrantyDays: item.warrantyDays,
  };
}

export type LineErrors = Partial<Record<'description' | 'price' | 'discount' | 'reason' | 'note', string>>;

export interface LinePlan {
  /** PATCH body without `itemsVersion`, or null when nothing changed. */
  body: Omit<UpdateTicketItemInput, 'itemsVersion'> | null;
  errors: LineErrors;
  /** Live preview line total (contracts `computeLine`), null when the draft can't be computed. */
  previewTotalMinor: number | null;
  priceChanged: boolean;
  discountChanged: boolean;
}

/**
 * Turns the Edit line dialog's draft into a PATCH body (B3/B4): description and quantity for
 * everyone; a custom line's own price for `tickets.edit`; a price override on service/part lines
 * and any discount only with `pos.discount`, each with a reason. Also the live preview (R1).
 */
export function planLineUpdate(
  item: TicketItem,
  draft: LineDraft,
  ctx: { currency: CurrencyCode; pricesIncludeTax: boolean; canDiscount: boolean },
): LinePlan {
  const errors: LineErrors = {};
  const description = draft.description.trim();
  if (!description) errors.description = 'Enter a description';
  else if (description.length > 120) errors.description = 'Use 120 characters or fewer';

  const isCustom = item.kind === 'CUSTOM';
  const canPrice = isCustom || ctx.canDiscount;
  const unit = canPrice ? parseMajorAmount(draft.price, ctx.currency) : item.unitPriceMinor;
  if (unit === null) errors.price = 'Enter a price';

  let discountMinor: number | undefined;
  let percentBp: number | undefined;
  if (ctx.canDiscount && draft.discount.trim()) {
    if (draft.discountMode === 'percent') {
      const bp = parsePercentBp(draft.discount);
      if (bp === null) errors.discount = 'Use a percentage from 0.01 to 100';
      else percentBp = bp;
    } else {
      const m = parseMajorAmount(draft.discount, ctx.currency);
      if (m === null) errors.discount = 'Enter an amount';
      else if (m > 0) discountMinor = m;
    }
  }

  const priceChanged = unit !== null && unit !== item.unitPriceMinor;
  const before = item.discountPercentBp ? `p${item.discountPercentBp}` : item.discountMinor > 0 ? `a${item.discountMinor}` : 'none';
  const after = percentBp !== undefined ? `p${percentBp}` : discountMinor !== undefined ? `a${discountMinor}` : 'none';
  const discountChanged = ctx.canDiscount && !errors.discount && before !== after;
  const needsReason = (priceChanged && !isCustom) || (discountChanged && (discountMinor !== undefined || percentBp !== undefined));
  if (needsReason && !draft.reason) errors.reason = 'Choose a reason';
  if (needsReason && draft.reason === 'OTHER' && !draft.note.trim()) errors.note = 'Say why';
  if (draft.note.trim().length > 100) errors.note = 'Use 100 characters or fewer';

  let previewTotalMinor: number | null = null;
  if (unit !== null && !errors.discount) {
    const line = {
      quantity: item.quantity,
      unitPriceMinor: unit,
      ...(percentBp !== undefined ? { discountPercentBp: percentBp } : { discountMinor: discountMinor ?? 0 }),
      taxClass: item.taxClass,
      rateMilliPct: item.rateMilliPct,
    };
    const opts = { currency: ctx.currency, pricesIncludeTax: ctx.pricesIncludeTax };
    const problem = lineInputProblem(line, opts);
    if (problem) {
      if (/Discount/.test(problem)) errors.discount = problem;
      else errors.price = problem;
    } else previewTotalMinor = computeLine(line, opts).totalMinor;
  }

  if (Object.keys(errors).length) return { body: null, errors, previewTotalMinor, priceChanged, discountChanged };

  const reason = draft.reason ? { code: draft.reason, note: draft.note.trim() || null } : null;
  const body: Omit<UpdateTicketItemInput, 'itemsVersion'> = {};
  if (description !== item.description) body.description = description;
  // WA1.2: a custom line's optional warranty (0 = none, like an empty field).
  if (isCustom && draft.warrantyDays !== undefined && (draft.warrantyDays || null) !== (item.warrantyDays || null)) body.warrantyDays = draft.warrantyDays || null;
  if (priceChanged && unit !== null) {
    if (isCustom) body.unitPriceMinor = unit;
    else if (unit === item.listUnitPriceMinor) body.priceOverride = null;
    else body.priceOverride = { unitPriceMinor: unit, reason: reason! };
  }
  if (discountChanged) {
    if (percentBp !== undefined) body.discount = { percentBp, reason: reason! };
    else if (discountMinor !== undefined) body.discount = { amountMinor: discountMinor, reason: reason! };
    else body.discount = null;
  }
  return {
    body: Object.keys(body).length ? body : null,
    errors,
    previewTotalMinor,
    priceChanged,
    discountChanged,
  };
}

/** The revision a record-approval acts on: the pending one when the lines still match it. */
export function decisionTarget(q: Pick<QuoteSummary, 'latestRevision' | 'isOutOfDate' | 'itemsVersion'>):
  | { revisionId: string }
  | { itemsVersion: number } {
  const r = q.latestRevision;
  if (r && r.state === 'PENDING' && !q.isOutOfDate) return { revisionId: r.id };
  return { itemsVersion: q.itemsVersion };
}

/** "Q3 · Pending · £159.99 · sent by SMS 9 Dec 10:42" for the Revisions list. */
export function revisionSummary(r: QuoteRevision, money: (n: number) => string, when: (iso: string) => string): string {
  const state = { PENDING: 'Pending', APPROVED: 'Approved', DECLINED: 'Declined', SUPERSEDED: 'Replaced', EXPIRED: 'Expired' }[r.state];
  const sent = r.sentVia && r.sentVia !== 'NONE' && r.sentAt ? `sent by ${SENT_VIA_LABELS[r.sentVia]} ${when(r.sentAt)}` : `recorded ${when(r.createdAt)}`;
  return [state, money(r.totals.totalMinor), sent].join(' · ');
}

export const TAX_CLASS_CHOICES: { value: TaxClass; label: string }[] = [
  { value: 'SERVICES', label: 'Service' },
  { value: 'GOODS', label: 'Goods' },
  { value: 'EXEMPT', label: 'Exempt' },
];

/**
 * Tax choices for a custom line (decision L4, 2026-12-09): EXEMPT needs `pos.discount` (the API refuses it
 * otherwise), so it is not offered to front desk or technicians.
 */
export function customLineTaxChoices(canDiscount: boolean): { value: TaxClass; label: string }[] {
  return canDiscount ? TAX_CLASS_CHOICES : TAX_CLASS_CHOICES.filter((c) => c.value !== 'EXEMPT');
}

/** "1 h 30 min" / "45 min" / "2 days". */
export function durationText(minutes: number | null): string | null {
  if (!minutes) return null;
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440} day${minutes === 1440 ? '' : 's'}`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} h` : null, m ? `${m} min` : null].filter(Boolean).join(' ');
}
