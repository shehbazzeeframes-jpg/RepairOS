import { describe, expect, it } from 'vitest';
import {
  AddTicketItemInput,
  DiscountInput,
  RecordQuoteDecisionInput,
  RemoveTicketItemQuery,
  SendQuoteInput,
  UpdateQuoteSettingsInput,
  UpdateTicketItemInput,
  canDecideRevision,
  canEditLines,
  lineBadges,
  linePermissionProblems,
  quoteLinesFingerprint,
  quoteRevisionLabel,
  quoteSource,
  quoteStatusTarget,
  quoteTotalMinor,
  revisionState,
} from './index';

describe('pricing lock and quote source (LI4, LI5, B9, B12)', () => {
  it('lines are editable until the ticket is closed (or invoiced in Sprint 5)', () => {
    for (const c of ['OPEN', 'WAITING', 'READY'] as const) expect(canEditLines({ statusCategory: c })).toEqual({ ok: true });
    expect(canEditLines({ statusCategory: 'CLOSED' })).toEqual({ ok: false, code: 'TICKET_CLOSED' });
    expect(canEditLines({ statusCategory: 'OPEN', hasInvoice: true })).toEqual({ ok: false, code: 'TICKET_INVOICED' });
    expect(canEditLines({ statusCategory: 'CLOSED', hasInvoice: true })).toEqual({ ok: false, code: 'TICKET_INVOICED' });
  });
  it('source: lines win, then the Sprint 2 estimate, else none', () => {
    expect(quoteSource({ lineCount: 2, estimateMinor: 12_000 })).toBe('lines');
    expect(quoteSource({ lineCount: 0, estimateMinor: 12_000 })).toBe('estimate');
    expect(quoteSource({ lineCount: 0, estimateMinor: 0 })).toBe('estimate');
    expect(quoteSource({ lineCount: 0, estimateMinor: null })).toBe('none');
  });
  it('quote total follows the source (Sprint 2 tickets display unchanged)', () => {
    expect(quoteTotalMinor({ lineCount: 1, linesTotalMinor: 14_153, estimateMinor: 12_000 })).toBe(14_153);
    expect(quoteTotalMinor({ lineCount: 0, linesTotalMinor: 0, estimateMinor: 12_000 })).toBe(12_000);
    expect(quoteTotalMinor({ lineCount: 0, linesTotalMinor: 0, estimateMinor: null })).toBeNull();
  });
});

describe('line permissions (B2–B4)', () => {
  it('without pos.discount: no override and no discount on list lines; custom prices are fine', () => {
    expect(linePermissionProblems({ kind: 'SERVICE', priceOverride: { unitPriceMinor: 1 } }, false)).toEqual(['priceOverride']);
    expect(linePermissionProblems({ kind: 'PART', discount: { amountMinor: 1 } }, false)).toEqual(['discount']);
    expect(linePermissionProblems({ kind: 'PART', discount: null }, false)).toEqual(['discount']);
    expect(linePermissionProblems({ kind: 'CUSTOM', unitPriceMinor: 5000 }, false)).toEqual([]);
    expect(linePermissionProblems({ kind: 'CUSTOM', discount: { percentBp: 1000 } }, false)).toEqual(['discount']);
    expect(linePermissionProblems({ kind: 'SERVICE' }, false)).toEqual([]);
    // Review L4: EXEMPT tax on a custom line needs pos.discount.
    expect(linePermissionProblems({ kind: 'CUSTOM', taxClass: 'EXEMPT' }, false)).toEqual(['taxClass']);
    expect(linePermissionProblems({ kind: 'CUSTOM', taxClass: 'SERVICES' }, false)).toEqual([]);
    expect(linePermissionProblems({ kind: 'CUSTOM', taxClass: 'EXEMPT' }, true)).toEqual([]);
  });
  it('with pos.discount everything is allowed', () => {
    expect(linePermissionProblems({ kind: 'SERVICE', priceOverride: {}, discount: {} }, true)).toEqual([]);
  });
});

describe('line inputs', () => {
  it('add: service, part or custom; quantity default 1, 1–999', () => {
    expect(AddTicketItemInput.parse({ itemsVersion: 0, item: { kind: 'SERVICE', serviceId: 's1' } }).quantity).toBe(1);
    expect(AddTicketItemInput.safeParse({ itemsVersion: 0, item: { kind: 'PART', productId: 'p' }, quantity: 1000 }).success).toBe(false);
    const custom = AddTicketItemInput.parse({ itemsVersion: 3, item: { kind: 'CUSTOM', description: ' Board repair ', unitPrice: { amountMinor: 5000, currency: 'GBP' } } });
    expect(custom.item).toEqual({ kind: 'CUSTOM', description: 'Board repair', unitPrice: { amountMinor: 5000, currency: 'GBP' }, taxClass: 'SERVICES' });
    expect(
      AddTicketItemInput.safeParse({
        itemsVersion: 0,
        item: { kind: 'CUSTOM', description: 'x', unitPrice: { amountMinor: 1, currency: 'USD' } },
        priceOverride: { unitPriceMinor: 0, reason: { code: 'GOODWILL' } },
      }).success,
    ).toBe(false);
    expect(AddTicketItemInput.safeParse({ item: { kind: 'SERVICE', serviceId: 's1' } }).success).toBe(false);
  });
  it('discount: amount XOR percent (0.01–100%), reason required, OTHER needs text', () => {
    expect(DiscountInput.safeParse({ amountMinor: 100, reason: { code: 'GOODWILL' } }).success).toBe(true);
    expect(DiscountInput.safeParse({ percentBp: 1000, reason: { code: 'PRICE_MATCH' } }).success).toBe(true);
    expect(DiscountInput.safeParse({ amountMinor: 100, percentBp: 10, reason: { code: 'GOODWILL' } }).success).toBe(false);
    expect(DiscountInput.safeParse({ percentBp: 10_001, reason: { code: 'GOODWILL' } }).success).toBe(false);
    expect(DiscountInput.safeParse({ percentBp: 100 }).success).toBe(false);
    expect(DiscountInput.safeParse({ percentBp: 100, reason: { code: 'OTHER' } }).success).toBe(false);
    expect(DiscountInput.safeParse({ percentBp: 100, reason: { code: 'OTHER', note: 'Loyal' } }).success).toBe(true);
  });
  it('update needs a change; null removes override/discount', () => {
    expect(UpdateTicketItemInput.safeParse({ itemsVersion: 1 }).success).toBe(false);
    expect(UpdateTicketItemInput.safeParse({ itemsVersion: 1, discount: null }).success).toBe(true);
    expect(UpdateTicketItemInput.safeParse({ itemsVersion: 1, quantity: 2 }).success).toBe(true);
  });
  it('remove: withIncluded defaults to true', () => {
    expect(RemoveTicketItemQuery.parse({}).withIncluded).toBe(true);
    expect(RemoveTicketItemQuery.parse({ withIncluded: 'false' }).withIncluded).toBe(false);
  });
  it('badges', () => {
    expect(lineBadges({ kind: 'CUSTOM', chargeMode: null, listUnitPriceMinor: null, unitPriceMinor: 5, discountMinor: 0 })).toEqual(['CUSTOM']);
    expect(lineBadges({ kind: 'PART', chargeMode: 'INCLUDED', listUnitPriceMinor: 0, unitPriceMinor: 0, discountMinor: 0 })).toEqual(['INCLUDED']);
    expect(lineBadges({ kind: 'SERVICE', chargeMode: null, listUnitPriceMinor: 12_900, unitPriceMinor: 9900, discountMinor: 100 })).toEqual([
      'PRICE_CHANGED',
      'DISCOUNTED',
    ]);
  });
});

describe('quote revisions (QA1–QA4)', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  it('pending revisions expire at expiresAt; decided ones keep their state', () => {
    expect(revisionState({ state: 'PENDING', expiresAt: '2026-12-23T12:00:00Z' }, now)).toBe('PENDING');
    expect(revisionState({ state: 'PENDING', expiresAt: '2026-12-09T12:00:00Z' }, now)).toBe('EXPIRED');
    expect(revisionState({ state: 'APPROVED', expiresAt: '2026-01-01T00:00:00Z' }, now)).toBe('APPROVED');
    expect(revisionState({ state: 'SUPERSEDED', expiresAt: '2027-01-01T00:00:00Z' }, now)).toBe('SUPERSEDED');
  });
  it('decisions only on pending, unexpired revisions of non-closed tickets', () => {
    const rev = { state: 'PENDING' as const, expiresAt: '2026-12-23T12:00:00Z' };
    expect(canDecideRevision(rev, { statusCategory: 'WAITING' }, now)).toBe(true);
    expect(canDecideRevision(rev, { statusCategory: 'CLOSED' }, now)).toBe(false);
    expect(canDecideRevision({ ...rev, state: 'SUPERSEDED' }, { statusCategory: 'OPEN' }, now)).toBe(false);
  });
  it('label', () => expect(quoteRevisionLabel(2)).toBe('Q2'));
  it('fingerprint changes when any visible line field changes (out of date)', () => {
    const l = { kind: 'SERVICE' as const, chargeMode: null, description: 'Screen', quantity: 1, unitPriceMinor: 12_900, discountMinor: 0, taxRateName: 'VAT', rateMilliPct: 20_000, totalMinor: 12_900 };
    const base = quoteLinesFingerprint([l]);
    expect(quoteLinesFingerprint([{ ...l }])).toBe(base);
    expect(quoteLinesFingerprint([{ ...l, quantity: 2, totalMinor: 25_800 }])).not.toBe(base);
    expect(quoteLinesFingerprint([{ ...l, description: 'Screen (OEM)' }])).not.toBe(base);
    expect(quoteLinesFingerprint([l, { ...l, kind: 'PART', chargeMode: 'INCLUDED', unitPriceMinor: 0, totalMinor: 0 }])).not.toBe(base);
  });
  it('send: copy only excludes a channel; quiet-hours default is to wait', () => {
    expect(SendQuoteInput.parse({ itemsVersion: 1 })).toEqual({ itemsVersion: 1, copyOnly: false, sendAt: 'quiet_end' });
    expect(SendQuoteInput.safeParse({ itemsVersion: 1, copyOnly: true, channel: 'SMS' }).success).toBe(false);
  });
  it('record decision: note 3–200, signature in person only, itemsVersion when no revision', () => {
    const ok = { revisionId: 'r', decision: 'APPROVED', channel: 'PHONE', note: 'Said yes' } as const;
    expect(RecordQuoteDecisionInput.safeParse(ok).success).toBe(true);
    expect(RecordQuoteDecisionInput.safeParse({ ...ok, note: 'ok' }).success).toBe(false);
    expect(RecordQuoteDecisionInput.safeParse({ ...ok, signature: { stagedId: 'u', signerName: 'Ali' } }).success).toBe(false);
    expect(RecordQuoteDecisionInput.safeParse({ ...ok, channel: 'IN_PERSON', signature: { stagedId: 'u', signerName: 'Ali' } }).success).toBe(true);
    expect(RecordQuoteDecisionInput.safeParse({ decision: 'DECLINED', channel: 'PHONE', note: 'Too much' }).success).toBe(false);
    expect(RecordQuoteDecisionInput.safeParse({ decision: 'DECLINED', channel: 'PHONE', note: 'Too much', itemsVersion: 4 }).success).toBe(true);
  });
  it('quote settings: validity 1–90 days', () => {
    expect(UpdateQuoteSettingsInput.safeParse({ quoteValidityDays: 91 }).success).toBe(false);
    expect(UpdateQuoteSettingsInput.safeParse({}).success).toBe(false);
    expect(UpdateQuoteSettingsInput.safeParse({ quoteDeclinedStatusId: null, intakeSignature: 'REQUIRED' }).success).toBe(true);
  });
});

describe('quoteStatusTarget (QA1.4, QA2.4)', () => {
  const settings = { quoteSentStatusId: 'awaiting', quoteApprovedStatusId: 'in-repair', quoteDeclinedStatusId: null };
  it('sent moves open/waiting tickets, never ready ones', () => {
    expect(quoteStatusTarget('sent', { statusId: 'diag', statusCategory: 'OPEN' }, settings)).toBe('awaiting');
    expect(quoteStatusTarget('sent', { statusId: 'parts', statusCategory: 'WAITING' }, settings)).toBe('awaiting');
    expect(quoteStatusTarget('sent', { statusId: 'ready', statusCategory: 'READY' }, settings)).toBeNull();
    expect(quoteStatusTarget('sent', { statusId: 'awaiting', statusCategory: 'WAITING' }, settings)).toBeNull();
    expect(quoteStatusTarget('sent', { statusId: 'diag', statusCategory: 'OPEN' }, { ...settings, quoteSentStatusId: null })).toBeNull();
  });
  it('approved/declined move only from the quote-sent status', () => {
    expect(quoteStatusTarget('approved', { statusId: 'awaiting', statusCategory: 'WAITING' }, settings)).toBe('in-repair');
    expect(quoteStatusTarget('approved', { statusId: 'diag', statusCategory: 'OPEN' }, settings)).toBeNull();
    expect(quoteStatusTarget('declined', { statusId: 'awaiting', statusCategory: 'WAITING' }, settings)).toBeNull();
    expect(quoteStatusTarget('declined', { statusId: 'awaiting', statusCategory: 'WAITING' }, { ...settings, quoteDeclinedStatusId: 'unrep' })).toBe('unrep');
    expect(quoteStatusTarget('approved', { statusId: 'awaiting', statusCategory: 'WAITING' }, { ...settings, quoteSentStatusId: null })).toBeNull();
  });
});
