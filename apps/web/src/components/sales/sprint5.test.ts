import type { GlobalSearchResponse, Permission, TicketPaymentSummary, TicketTimelineItem } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { searchItems } from '@/components/CommandSearch';
import { depositsCoverPrice, owedOnCollect } from '@/components/tickets/status-change';
import { resolveScanAnywhere } from '@/lib/scan';
import { timelineSentence } from '@/lib/timeline-text';
import { depositGiveBack } from './CancelDeposit';
import { pickupModeOf } from './PaymentDialog';
import { ticketOwedMinor, ticketSalesActions } from './TicketSales';

const UK = { timezone: 'Europe/London', locale: 'en-GB' };
const at = '2026-03-12T10:00:00.000Z';

function summary(over: Partial<TicketPaymentSummary> = {}): TicketPaymentSummary {
  return { state: 'NONE', quoteTotalMinor: 12900, deposits: [], depositNetMinor: 0, invoice: null, refunds: [], maxDepositMinor: 12900, ...over };
}
const status = (category: 'OPEN' | 'READY' | 'CLOSED') => ({ id: 's', name: category, category, color: 'GRAY', systemRole: null }) as never;
const canAll = () => true;
const canOnly = (...p: Permission[]) => (x: Permission) => p.includes(x);

describe('ticket sales actions (§8.1)', () => {
  it('offers Check out on a ready, uninvoiced ticket and Take deposit while open', () => {
    const t = { id: 't1', numberLabel: 'T-1042', status: status('READY'), payment: summary() };
    expect(ticketSalesActions(t, canAll)).toEqual({ checkOut: true, takePayment: false, takeDeposit: true, refundDeposit: false });
    expect(ticketSalesActions({ ...t, status: status('OPEN') }, canAll).checkOut).toBe(false);
  });
  it('offers Take payment for an invoice balance, never without pos.sell', () => {
    const inv = { id: 'i1', numberDisplay: 'INV-00042', status: 'PARTIALLY_PAID' as const, totalMinor: 12900, paidMinor: 9000, balanceDueMinor: 3900 };
    const t = { id: 't1', numberLabel: 'T-1042', status: status('CLOSED'), payment: summary({ state: 'BALANCE_DUE', invoice: inv }) };
    expect(ticketSalesActions(t, canAll)).toMatchObject({ checkOut: false, takePayment: true, takeDeposit: false });
    expect(ticketSalesActions(t, canOnly('pos.refund'))).toMatchObject({ takePayment: false });
    expect(ticketOwedMinor(t.payment)).toBe(3900);
  });
  it('hides everything until the API sends payment', () => {
    expect(ticketSalesActions({ id: 't', numberLabel: 'T', status: status('READY') }, canAll)).toEqual({ checkOut: false, takePayment: false, takeDeposit: false, refundDeposit: false });
  });
});

describe('collect guard (§8.4)', () => {
  it('owes the invoice balance, else quote − deposits, else the list row balance', () => {
    expect(owedOnCollect({ id: 't', numberLabel: 'T', status: status('READY') })).toBe(0);
    expect(owedOnCollect({ id: 't', numberLabel: 'T', status: status('READY'), payment: { quoteTotalMinor: 12900, depositNetMinor: 5000, invoice: null } })).toBe(7900);
    expect(
      owedOnCollect({ id: 't', numberLabel: 'T', status: status('READY'), payment: { quoteTotalMinor: 12900, depositNetMinor: 0, invoice: { numberDisplay: 'INV-1', status: 'PAID', balanceDueMinor: 0 } } }),
    ).toBe(0);
    expect(owedOnCollect({ id: 't', numberLabel: 'T', status: status('READY'), payment: { balanceDueMinor: 4000 } })).toBe(4000);
  });
  it('knows when deposits cover the whole price (Collect goes through checkout, QA S5 O2)', () => {
    const t = (payment: Parameters<typeof depositsCoverPrice>[0]['payment']) => ({ id: 't', numberLabel: 'T', status: status('READY'), payment });
    expect(depositsCoverPrice(t({ quoteTotalMinor: 5000, depositNetMinor: 5000, invoice: null }))).toBe(true);
    expect(owedOnCollect(t({ quoteTotalMinor: 5000, depositNetMinor: 6000, invoice: null }))).toBe(0);
    expect(depositsCoverPrice(t({ quoteTotalMinor: 5000, depositNetMinor: 6000, invoice: null }))).toBe(true);
    expect(depositsCoverPrice(t({ quoteTotalMinor: 5000, depositNetMinor: 4000, invoice: null }))).toBe(false);
    expect(depositsCoverPrice(t({ quoteTotalMinor: 0, depositNetMinor: 0, invoice: null }))).toBe(false);
    expect(depositsCoverPrice(t({ quoteTotalMinor: 5000, depositNetMinor: 5000, invoice: { numberDisplay: 'INV-1', status: 'PAID', balanceDueMinor: 0 } }))).toBe(false);
    expect(depositsCoverPrice(t(undefined))).toBe(false);
  });
});

describe('deposit give-back on cancel (§8.5)', () => {
  it('refunds newest first to how it was paid', () => {
    const p = summary({
      depositNetMinor: 5000,
      deposits: [
        { paymentId: 'p1', at, businessDate: '2026-03-12', amountMinor: 3000, method: 'CASH', label: 'Cash', last4: null, byName: 'Sara' },
        { paymentId: 'p2', at, businessDate: '2026-03-12', amountMinor: 2000, method: 'CARD', label: 'Card', last4: '4242', byName: 'Sara' },
      ],
    });
    expect(depositGiveBack(p, [])).toEqual([
      { method: 'CARD', amountMinor: 2000, cardLast4: '4242', reference: null },
      { method: 'CASH', amountMinor: 3000, tenderedMinor: 3000, roundingMinor: 0, changeMinor: 0 },
    ]);
  });
  it('maps an Other deposit to the method with that label, else cash', () => {
    const p = summary({ depositNetMinor: 1000, deposits: [{ paymentId: 'p1', at, businessDate: '2026-03-12', amountMinor: 1000, method: 'OTHER', label: 'JazzCash', last4: null, byName: null }] });
    expect(depositGiveBack(p, [{ id: 'm1', label: 'JazzCash', active: true, usedCount: 1 }])[0]).toMatchObject({ method: 'OTHER', otherMethodId: 'm1' });
    expect(depositGiveBack(p, [])[0]).toMatchObject({ method: 'CASH', amountMinor: 1000 });
  });
});

describe('global search and scan (§17)', () => {
  const r = {
    tickets: [],
    customers: [],
    devices: [],
    invoices: [
      { id: 'i1', kind: 'invoice', numberDisplay: 'INV-00042', billToName: 'Jane Smith', totalMinor: 14900, currency: 'GBP', status: 'PAID', isExactMatch: true },
      { id: 'r1', kind: 'credit_note', numberDisplay: 'CN-00007', billToName: null, totalMinor: 2000, currency: 'GBP', status: null, isExactMatch: false },
    ],
    exactMatch: { kind: 'invoice', invoiceId: 'i1' },
  } as GlobalSearchResponse;
  it('lists an Invoices group with the exact match first, only with pos.sell', () => {
    const items = searchItems('42', r, { canTickets: true, canCustomers: true, canInvoices: true, locale: 'en-GB' });
    expect(items[0]).toMatchObject({ id: 'invoice:i1', label: 'Exact match: INV-00042', auxiliaryData: { group: 'Invoices', href: '/sales/invoices/i1', description: 'Jane Smith · £149.00 · Paid' } });
    expect(items[1]?.auxiliaryData).toMatchObject({ href: '/sales/credit-notes/r1', description: 'credit note · \u2212£20.00' });
    expect(items.some((i) => i.id === 'all-invoices:42')).toBe(true);
    expect(searchItems('42', r, { canTickets: true, canCustomers: true }).some((i) => i.auxiliaryData.group === 'Invoices')).toBe(false);
  });
  it('scans ticket → invoice → product', async () => {
    const noTicket = async () => ({ tickets: [], customers: [], devices: [], exactMatch: null }) as never;
    const doc = async () => ({ kind: 'invoice' as const, id: 'i1', numberDisplay: 'INV-00042' });
    const res = await resolveScanAnywhere('INV-00042', { search: noTicket, lookup: async () => null, document: doc }, null, { tickets: true, products: true, invoices: true });
    expect(res).toEqual({ kind: 'document', document: 'invoice', id: 'i1', label: 'INV-00042' });
    const skipped = await resolveScanAnywhere('INV-00042', { search: noTicket, lookup: async () => null, document: doc }, null, { tickets: true, products: true, invoices: false });
    expect(skipped.kind).toBe('not-found');
  });
});

describe('payment timeline sentences (§8.8)', () => {
  const item = (data: unknown) => ({ id: 'e', type: 'payment_recorded', createdAt: at, actor: { userId: 'u', name: 'Sara' }, data }) as TicketTimelineItem;
  const base = { amountMinor: 5000, currency: 'GBP', invoice: null, creditNote: null, paymentIds: ['p'], methods: ['Cash'], balanceDueMinor: null };
  it('writes deposit, checkout, refund and void lines', () => {
    expect(timelineSentence(item({ ...base, action: 'deposit' }), UK)).toBe('Sara took a deposit · £50.00 cash');
    expect(timelineSentence(item({ ...base, action: 'checkout', amountMinor: 12900, invoice: { id: 'i', numberDisplay: 'INV-00042' }, methods: ['Card …4242'] }), UK)).toBe('Paid £129.00 · INV-00042 (Card …4242)');
    expect(timelineSentence(item({ ...base, action: 'refund', amountMinor: 2000, creditNote: { id: 'r', numberDisplay: 'CN-00007' } }), UK)).toBe('Refunded £20.00 · CN-00007');
    expect(timelineSentence(item({ ...base, action: 'void', invoice: { id: 'i', numberDisplay: 'INV-00042' }, collectionUndone: true }), UK)).toBe('Sale INV-00042 voided · collection undone');
    expect(timelineSentence(item({ ...base, action: 'checkout', methods: [], invoice: { id: 'i', numberDisplay: 'INV-1' } }), UK)).toBe('Paid £50.00 · INV-1');
  });
});

describe('checkout collect step: pickup signature mode (fix/s5-api-gaps)', () => {
  it('is the strictest mode of the tickets handed back; OFF with none', () => {
    expect(pickupModeOf([])).toBe('OFF');
    expect(pickupModeOf(['OFF', 'OFF'])).toBe('OFF');
    expect(pickupModeOf(['OFF', 'OPTIONAL'])).toBe('OPTIONAL');
    expect(pickupModeOf(['OPTIONAL', 'REQUIRED'])).toBe('REQUIRED');
  });
});
