import { describe, expect, it } from 'vitest';
import {
  allocateOrderDiscount,
  businessDate,
  cashRound,
  computeChange,
  computeLine,
  computeSale,
  creditNoteTitle,
  defaultLeftInDrawer,
  expectedCash,
  formatDocumentNumber,
  invoiceBalance,
  invoiceTitle,
  looksLikeCardNumber,
  maxDepositMinor,
  netDeposits,
  orderDiscountAmount,
  parseDocumentNumberQuery,
  partWarrantyDays,
  refundAllocation,
  refundLineAmounts,
  refundableLine,
  refundableTenders,
  ticketPaymentState,
  varianceNeedsNote,
  voidCheck,
  warrantyEndsOn,
  warrantyStatus,
  zReportSummary,
  type PaymentForRefund,
  type RefundableLineInput,
  type SaleLineInput,
} from './index';

const vat = (unitPriceMinor: number, quantity = 1, lineDiscountMinor = 0): SaleLineInput => ({
  quantity,
  unitPriceMinor,
  lineDiscountMinor,
  taxClass: 'GOODS',
  taxRateName: 'VAT',
  rateMilliPct: 20_000,
});

describe('document numbers (E1, E17, E38)', () => {
  it('pads to 5 and grows beyond', () => {
    expect(formatDocumentNumber('INV-', 42)).toBe('INV-00042');
    expect(formatDocumentNumber('CN-', 7)).toBe('CN-00007');
    expect(formatDocumentNumber('', 1)).toBe('00001');
    expect(formatDocumentNumber('INV-', 123456)).toBe('INV-123456');
    expect(() => formatDocumentNumber('INV-', 0)).toThrow();
  });
  it('parses any prefix', () => {
    expect(parseDocumentNumberQuery('INV-00042')).toEqual({ number: 42, prefix: 'INV' });
    expect(parseDocumentNumberQuery('inv42')).toEqual({ number: 42, prefix: 'INV' });
    expect(parseDocumentNumberQuery(' 42 ')).toEqual({ number: 42, prefix: '' });
    expect(parseDocumentNumberQuery('#42')?.number).toBe(42);
    expect(parseDocumentNumberQuery('CN-7')).toEqual({ number: 7, prefix: 'CN' });
    expect(parseDocumentNumberQuery('00000')).toBeNull();
    expect(parseDocumentNumberQuery('iPhone 13')).toBeNull();
    expect(parseDocumentNumberQuery('T-1042 x')).toBeNull();
    expect(parseDocumentNumberQuery('A1-00042')).toEqual({ number: 42, prefix: 'A1' });
  });
  it('business date is the shop-local date (E33)', () => {
    const at = new Date('2026-12-25T03:30:00Z');
    expect(businessDate(at, 'America/New_York')).toBe('2026-12-24');
    expect(businessDate(at, 'Europe/London')).toBe('2026-12-25');
    expect(businessDate(at, 'Asia/Karachi')).toBe('2026-12-25');
  });
  it('titles by market and registration (E14) and credit-note titles', () => {
    expect(invoiceTitle('US', {}, 'THERMAL_80')).toBe('Receipt');
    expect(invoiceTitle('US', {}, 'FULL_PAGE')).toBe('Invoice');
    expect(invoiceTitle('GB', { vatNumber: 'GB123456789' }, 'THERMAL_80')).toBe('VAT receipt');
    expect(invoiceTitle('GB', { vatNumber: 'GB123456789' }, 'FULL_PAGE')).toBe('VAT invoice');
    expect(invoiceTitle('GB', { vatNumber: null }, 'FULL_PAGE')).toBe('Invoice');
    expect(invoiceTitle('PK', { strn: '1234567890123' }, 'THERMAL_80')).toBe('Sales tax invoice');
    expect(invoiceTitle('PK', { ntn: '1234567' }, 'THERMAL_80')).toBe('Receipt');
    expect(creditNoteTitle('CN-00007', 'FULL_PAGE')).toBe('Credit note CN-00007');
    expect(creditNoteTitle('CN-00007', 'THERMAL_80')).toBe('Refund receipt');
  });
});

describe('looksLikeCardNumber (E15)', () => {
  it('refuses 12+ digit runs, also grouped', () => {
    expect(looksLikeCardNumber('4242424242424242')).toBe(true);
    expect(looksLikeCardNumber('ref 4242 4242 4242 4242')).toBe(true);
    expect(looksLikeCardNumber('4242-4242-4242-4242')).toBe(true);
    expect(looksLikeCardNumber('123456789012')).toBe(true);
    expect(looksLikeCardNumber('12345678901')).toBe(false);
    expect(looksLikeCardNumber('AUTH 123456')).toBe(false);
    // grouped 12+ digits are refused too (conservative: a reference never needs 12 digits in groups)
    expect(looksLikeCardNumber('JC-2026-1224-0001')).toBe(true);
    expect(looksLikeCardNumber('JC-1224-0001')).toBe(false);
    expect(looksLikeCardNumber(null)).toBe(false);
  });
});

describe('allocateOrderDiscount (E4)', () => {
  it('splits proportionally with largest remainder, sums exactly', () => {
    expect(allocateOrderDiscount([10000, 5000, 5000], 1000, 'USD')).toEqual([500, 250, 250]);
    // 100 over three equal lines: 34/33/33 (ties to the earlier line)
    expect(allocateOrderDiscount([1000, 1000, 1000], 100, 'USD')).toEqual([34, 33, 33]);
    const s = allocateOrderDiscount([999, 1, 3333, 7], 777, 'GBP');
    expect(s.reduce((a, b) => a + b, 0)).toBe(777);
    s.forEach((x, i) => expect(x).toBeLessThanOrEqual([999, 1, 3333, 7][i]!));
  });
  it('zero lines get nothing and a 100 % discount is each line exactly', () => {
    expect(allocateOrderDiscount([0, 2000, 0, 1000], 300, 'USD')).toEqual([0, 200, 0, 100]);
    expect(allocateOrderDiscount([1234, 0, 5678], 6912, 'USD')).toEqual([1234, 0, 5678]);
    expect(allocateOrderDiscount([1234, 5678], 0, 'USD')).toEqual([0, 0]);
  });
  it('PKR allocates whole rupees', () => {
    const s = allocateOrderDiscount([2_499_900, 99_900, 50_000], 100_000, 'PKR');
    expect(s.every((x) => x % 100 === 0)).toBe(true);
    expect(s.reduce((a, b) => a + b, 0)).toBe(100_000);
    expect(() => allocateOrderDiscount([10_000], 150, 'PKR')).toThrow(/whole/);
  });
  it('refuses more than the sale', () => {
    expect(() => allocateOrderDiscount([100, 200], 301, 'USD')).toThrow();
    expect(() => allocateOrderDiscount([100], -1, 'USD')).toThrow();
  });
  it('orderDiscountAmount: percent once on the after-line-discount base', () => {
    expect(orderDiscountAmount({ percentBp: 1000 }, 14_900, 'USD')).toBe(1490);
    expect(orderDiscountAmount({ percentBp: 1000 }, 2_499_900, 'PKR')).toBe(250_000); // Rs 2,499.90 → Rs 2,500
    expect(orderDiscountAmount({ amountMinor: 500 }, 400, 'USD')).toBeNull();
    expect(orderDiscountAmount(null, 400, 'USD')).toBe(0);
  });
});

describe('computeSale (E4: tax on the discounted price)', () => {
  it('UK inclusive: £100 + £50 with £15 order discount; every line taxed on its discounted price', () => {
    const r = computeSale([vat(10_000), vat(5_000)], 1_500, { pricesIncludeTax: true, currency: 'GBP' });
    expect(r.lines.map((l) => l.orderDiscountShareMinor)).toEqual([1000, 500]);
    expect(r.lines[0]).toMatchObject({ grossMinor: 10_000, discountMinor: 1000, totalMinor: 9000, netMinor: 7500, taxMinor: 1500 });
    expect(r.lines[1]).toMatchObject({ totalMinor: 4500, netMinor: 3750, taxMinor: 750 });
    expect(r.totals).toMatchObject({ grossSubtotalMinor: 15_000, discountTotalMinor: 1500, totalMinor: 13_500, taxTotalMinor: 2250, orderDiscountMinor: 1500 });
    // M1: inclusive gross − discount = total
    expect(r.totals.grossSubtotalMinor - r.totals.discountTotalMinor).toBe(r.totals.totalMinor);
  });
  it('US exclusive with a 0 % labour row and a line discount', () => {
    const lines: SaleLineInput[] = [
      { quantity: 1, unitPriceMinor: 12_900, lineDiscountMinor: 900, taxClass: 'SERVICES', taxRateName: 'No tax on labour', rateMilliPct: 0 },
      { quantity: 2, unitPriceMinor: 1_999, lineDiscountMinor: 0, taxClass: 'GOODS', taxRateName: 'Sales tax', rateMilliPct: 8_875 },
    ];
    const r = computeSale(lines, 1000, { pricesIncludeTax: false, currency: 'USD' });
    const shares = r.lines.map((l) => l.orderDiscountShareMinor);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(1000);
    for (const [i, l] of r.lines.entries()) {
      const direct = computeLine({ ...lines[i]!, discountMinor: lines[i]!.lineDiscountMinor + shares[i]! }, { pricesIncludeTax: false, currency: 'USD' });
      expect(l.totalMinor).toBe(direct.totalMinor);
    }
    // M1 exclusive: gross − discount + tax = total
    expect(r.totals.grossSubtotalMinor - r.totals.discountTotalMinor + r.totals.taxTotalMinor).toBe(r.totals.totalMinor);
    expect(r.totals.taxLines.map((t) => t.name)).toEqual(['Sales tax', 'No tax on labour']);
    expect(r.totals.lineDiscountMinor).toBe(900);
  });
  it('PK exclusive: goods GST and services tax rows, whole rupees, EXEMPT line in no row', () => {
    const lines: SaleLineInput[] = [
      { quantity: 1, unitPriceMinor: 2_499_900, lineDiscountMinor: 0, taxClass: 'SERVICES', taxRateName: 'Punjab sales tax', rateMilliPct: 16_000 },
      { quantity: 1, unitPriceMinor: 99_900, lineDiscountMinor: 0, taxClass: 'GOODS', taxRateName: 'GST', rateMilliPct: 18_000 },
      { quantity: 1, unitPriceMinor: 50_000, lineDiscountMinor: 0, taxClass: 'EXEMPT', taxRateName: null, rateMilliPct: 0 },
    ];
    const r = computeSale(lines, 100_000, { pricesIncludeTax: false, currency: 'PKR' });
    for (const l of r.lines) for (const v of [l.netMinor, l.taxMinor, l.totalMinor, l.orderDiscountShareMinor]) expect(v % 100).toBe(0);
    expect(r.totals.taxLines.map((t) => t.name)).toEqual(['GST', 'Punjab sales tax']);
    expect(r.totals.exemptNetMinor).toBe(r.lines[2]!.netMinor);
  });
  it('zero-price lines take no share; a fully discounted sale totals 0', () => {
    const r = computeSale([vat(0), vat(1000)], 1000, { pricesIncludeTax: true, currency: 'GBP' });
    expect(r.lines.map((l) => l.orderDiscountShareMinor)).toEqual([0, 1000]);
    expect(r.totals.totalMinor).toBe(0);
  });
});

describe('cash rounding and change (PY1.2, PY2, E7)', () => {
  it('rounds half-up both ways', () => {
    expect(cashRound(2498, 5)).toEqual({ roundedMinor: 2500, roundingMinor: 2 });
    expect(cashRound(2497, 5)).toEqual({ roundedMinor: 2495, roundingMinor: -2 });
    expect(cashRound(2495, 5)).toEqual({ roundedMinor: 2495, roundingMinor: 0 });
    expect(cashRound(2497, null)).toEqual({ roundedMinor: 2497, roundingMinor: 0 });
    expect(cashRound(1_234_700, 500)).toEqual({ roundedMinor: 1_234_500, roundingMinor: -200 }); // Rs 12,347 → 12,345
    expect(cashRound(1_234_500, 1000)).toEqual({ roundedMinor: 1_235_000, roundingMinor: 500 }); // Rs 12,345 → 12,350
  });
  it('change on a settling cash tender, with rounding', () => {
    expect(computeChange({ amountMinor: 2400, tenderedMinor: 3000, remainingMinor: 2400, cashRoundingUnitMinor: null })).toMatchObject({ ok: true, changeMinor: 600, roundingMinor: 0, settles: true });
    expect(computeChange({ amountMinor: 2498, tenderedMinor: 3000, remainingMinor: 2498, cashRoundingUnitMinor: 5 })).toMatchObject({ ok: true, amountMinor: 2498, roundingMinor: 2, cashDueMinor: 2500, changeMinor: 500 });
    expect(computeChange({ amountMinor: 2497, tenderedMinor: 2495, remainingMinor: 2497, cashRoundingUnitMinor: 5 })).toMatchObject({ ok: true, roundingMinor: -2, changeMinor: 0 });
  });
  it('a part cash tender is never rounded; insufficient and over-balance are refused', () => {
    expect(computeChange({ amountMinor: 1000, tenderedMinor: 1000, remainingMinor: 2498, cashRoundingUnitMinor: 5 })).toMatchObject({ ok: true, roundingMinor: 0, settles: false });
    expect(computeChange({ amountMinor: 2498, tenderedMinor: 2499, remainingMinor: 2498, cashRoundingUnitMinor: 5 })).toEqual({ ok: false, code: 'TENDER_INSUFFICIENT' });
    expect(computeChange({ amountMinor: 3000, tenderedMinor: 3000, remainingMinor: 2498, cashRoundingUnitMinor: null })).toEqual({ ok: false, code: 'PAYMENT_EXCEEDS_BALANCE' });
    expect(computeChange({ amountMinor: 0, tenderedMinor: 3000, remainingMinor: 2498, cashRoundingUnitMinor: null })).toEqual({ ok: false, code: 'VALIDATION_FAILED' });
  });
});

describe('invoiceBalance / status (E21, E22)', () => {
  const base = { totalMinor: 10_000, depositsAppliedMinor: 0, creditedMinor: 0, payments: [], voided: false };
  it('paid, part paid, unpaid', () => {
    expect(invoiceBalance({ ...base, payments: [{ kind: 'SALE', amountMinor: 10_000 }] })).toEqual({ paidMinor: 10_000, creditedMinor: 0, refundedMinor: 0, balanceDueMinor: 0, status: 'PAID' });
    expect(invoiceBalance({ ...base, payments: [{ kind: 'SALE', amountMinor: 4_000 }] })).toMatchObject({ balanceDueMinor: 6_000, status: 'PARTIALLY_PAID' });
    expect(invoiceBalance(base)).toMatchObject({ balanceDueMinor: 10_000, status: 'UNPAID' });
    expect(invoiceBalance({ ...base, totalMinor: 0 })).toMatchObject({ balanceDueMinor: 0, status: 'PAID' });
  });
  it('deposits applied and an excess deposit returned at checkout', () => {
    expect(invoiceBalance({ ...base, totalMinor: 8_000, depositsAppliedMinor: 10_000, payments: [{ kind: 'DEPOSIT_RETURN', amountMinor: -2_000 }] })).toMatchObject({ paidMinor: 8_000, balanceDueMinor: 0, status: 'PAID' });
    expect(invoiceBalance({ ...base, depositsAppliedMinor: 5_000 })).toMatchObject({ paidMinor: 5_000, balanceDueMinor: 5_000, status: 'PARTIALLY_PAID' });
  });
  it('refunds: partial and full; a credit on an owing invoice reduces the balance first', () => {
    expect(invoiceBalance({ ...base, creditedMinor: 3_000, payments: [{ kind: 'SALE', amountMinor: 10_000 }, { kind: 'REFUND', amountMinor: -3_000 }] })).toEqual({
      paidMinor: 10_000,
      creditedMinor: 3_000,
      refundedMinor: 3_000,
      balanceDueMinor: 0,
      status: 'PARTIALLY_REFUNDED',
    });
    expect(invoiceBalance({ ...base, creditedMinor: 10_000, payments: [{ kind: 'SALE', amountMinor: 10_000 }, { kind: 'REFUND', amountMinor: -10_000 }] })).toMatchObject({ status: 'REFUNDED', balanceDueMinor: 0 });
    expect(invoiceBalance({ ...base, creditedMinor: 3_000, payments: [{ kind: 'SALE', amountMinor: 5_000 }] })).toMatchObject({ balanceDueMinor: 2_000, status: 'PARTIALLY_REFUNDED' });
  });
  it('void wins and owes nothing', () => {
    expect(invoiceBalance({ ...base, voided: true, payments: [{ kind: 'SALE', amountMinor: 10_000 }] })).toMatchObject({ status: 'VOID', balanceDueMinor: 0, paidMinor: 10_000 });
  });
  it('ticket payment state and deposits', () => {
    expect(ticketPaymentState({ invoice: null, netDepositMinor: 0 })).toBe('NONE');
    expect(ticketPaymentState({ invoice: null, netDepositMinor: 5000 })).toBe('DEPOSIT');
    expect(ticketPaymentState({ invoice: { status: 'VOID', balanceDueMinor: 0 }, netDepositMinor: 5000 })).toBe('DEPOSIT');
    expect(ticketPaymentState({ invoice: { status: 'PAID', balanceDueMinor: 0 }, netDepositMinor: 0 })).toBe('PAID');
    expect(ticketPaymentState({ invoice: { status: 'PARTIALLY_PAID', balanceDueMinor: 10 }, netDepositMinor: 0 })).toBe('BALANCE_DUE');
    expect(ticketPaymentState({ invoice: { status: 'PARTIALLY_REFUNDED', balanceDueMinor: 0 }, netDepositMinor: 0 })).toBe('PAID');
    expect(ticketPaymentState({ invoice: { status: 'REFUNDED', balanceDueMinor: 0 }, netDepositMinor: 0 })).toBe('REFUNDED');
    expect(netDeposits([{ kind: 'DEPOSIT', amountMinor: 5000 }, { kind: 'DEPOSIT', amountMinor: 2000 }, { kind: 'DEPOSIT_RETURN', amountMinor: -1500 }, { kind: 'SALE', amountMinor: 999 }])).toBe(5500);
    expect(maxDepositMinor(12_900, 5_000, 'USD')).toBe(7_900);
    expect(maxDepositMinor(null, 0, 'USD')).toBe(10_000);
    expect(maxDepositMinor(null, 2_000, 'GBP')).toBe(8_000);
    expect(maxDepositMinor(null, 0, 'PKR')).toBe(2_500_000);
    expect(maxDepositMinor(4_000, 5_000, 'USD')).toBe(0);
  });
});

describe('voidCheck (E18, E19)', () => {
  const issuedAt = new Date('2026-12-24T10:00:00Z');
  const v = { voided: false, sessionOpen: true, hasRefunds: false, hasLaterPayments: false, canRefund: false, isCreator: true, issuedAt, now: new Date('2026-12-24T10:09:59Z') };
  it('front desk may void own invoice within 10 minutes', () => {
    expect(voidCheck(v)).toEqual({ ok: true });
    expect(voidCheck({ ...v, now: new Date('2026-12-24T10:10:01Z') })).toEqual({ ok: false, reason: 'too_late' });
    expect(voidCheck({ ...v, isCreator: false })).toEqual({ ok: false, reason: 'not_creator' });
  });
  it('pos.refund voids any time while the session is open, never after refunds', () => {
    expect(voidCheck({ ...v, canRefund: true, isCreator: false, now: new Date('2026-12-24T18:00:00Z') })).toEqual({ ok: true });
    expect(voidCheck({ ...v, canRefund: true, sessionOpen: false })).toEqual({ ok: false, reason: 'session_closed' });
    expect(voidCheck({ ...v, canRefund: true, hasRefunds: true })).toEqual({ ok: false, reason: 'has_refunds' });
    expect(voidCheck({ ...v, canRefund: true, hasLaterPayments: true })).toEqual({ ok: false, reason: 'has_refunds' });
    expect(voidCheck({ ...v, voided: true })).toEqual({ ok: false, reason: 'already_void' });
  });
});

describe('refunds (E16, E20)', () => {
  const line: RefundableLineInput = { id: 'l1', quantity: 3, netMinor: 1000, taxMinor: 200, totalMinor: 1200, taxClass: 'GOODS', rateMilliPct: 20_000 };
  it('quantity refunds take units of the line total by largest remainder and add back to the line exactly', () => {
    const first = refundLineAmounts(line, [], { quantity: 1 }, 'GBP');
    // £12.00 / 3 = £4.00; VAT at 20 % inclusive: net 3.33, tax 0.67.
    expect(first).toEqual({ ok: true, quantity: 1, netMinor: 333, taxMinor: 67, totalMinor: 400 });
    const second = refundLineAmounts(line, [first as never], { quantity: 2 }, 'GBP');
    // The last units take exactly what is left.
    expect(second).toEqual({ ok: true, quantity: 2, netMinor: 667, taxMinor: 133, totalMinor: 800 });
    const all = refundLineAmounts(line, [], { quantity: 3 }, 'GBP');
    expect(all).toMatchObject({ netMinor: 1000, taxMinor: 200, totalMinor: 1200 });
    expect(refundLineAmounts(line, [first as never, second as never], { quantity: 1 }, 'GBP')).toEqual({ ok: false, code: 'REFUND_EXCEEDS' });
  });
  it('QA S5 BUG-02: 1 of 3 × £9.99 credits £9.99, never £10.00; every split sums back to the line', () => {
    // Sold 3 × £9.99 = £29.97 inclusive VAT: net 24.98, VAT 4.99.
    const cable: RefundableLineInput = { id: 'c', quantity: 3, netMinor: 2498, taxMinor: 499, totalMinor: 2997, taxClass: 'GOODS', rateMilliPct: 20_000 };
    const one = refundLineAmounts(cable, [], { quantity: 1 }, 'GBP');
    expect(one).toEqual({ ok: true, quantity: 1, netMinor: 833, taxMinor: 166, totalMinor: 999 });
    const toRow = (r: ReturnType<typeof refundLineAmounts>) => {
      if (!r.ok) throw new Error('refund failed');
      return { quantity: r.quantity, netMinor: r.netMinor, taxMinor: r.taxMinor, totalMinor: r.totalMinor };
    };
    // One at a time: 9.99 × 3, the last one takes the tax remainder.
    const rows = [toRow(one)];
    rows.push(toRow(refundLineAmounts(cable, rows, { quantity: 1 }, 'GBP')));
    rows.push(toRow(refundLineAmounts(cable, rows, { quantity: 1 }, 'GBP')));
    expect(rows.map((r) => r.totalMinor)).toEqual([999, 999, 999]);
    expect(rows.reduce((s, r) => s + r.netMinor, 0)).toBe(2498);
    expect(rows.reduce((s, r) => s + r.taxMinor, 0)).toBe(499);
    for (const r of rows) expect(r.netMinor + r.taxMinor).toBe(r.totalMinor);
    // A total that doesn't divide: 3 × 3.33 = 10.00 after a discount → 3.34, 3.33, 3.33.
    const odd: RefundableLineInput = { id: 'o', quantity: 3, netMinor: 833, taxMinor: 167, totalMinor: 1000, taxClass: 'GOODS', rateMilliPct: 20_000 };
    const a = toRow(refundLineAmounts(odd, [], { quantity: 1 }, 'GBP'));
    const b = toRow(refundLineAmounts(odd, [a], { quantity: 1 }, 'GBP'));
    const c = toRow(refundLineAmounts(odd, [a, b], { quantity: 1 }, 'GBP'));
    expect([a, b, c].map((r) => r.totalMinor)).toEqual([334, 333, 333]);
    expect([a, b, c].reduce((s, r) => s + r.taxMinor, 0)).toBe(167);
    // US exclusive tax (8.875 %): the credit carries the tax in proportion; the last refund takes the remainder.
    const us: RefundableLineInput = { id: 'u', quantity: 3, netMinor: 2997, taxMinor: 266, totalMinor: 3263, taxClass: 'GOODS', rateMilliPct: 8_875 };
    const u1 = toRow(refundLineAmounts(us, [], { quantity: 1 }, 'USD'));
    expect(u1.totalMinor).toBe(1088);
    const u2 = toRow(refundLineAmounts(us, [u1], { quantity: 2 }, 'USD'));
    expect(u1.netMinor + u2.netMinor).toBe(2997);
    expect(u1.taxMinor + u2.taxMinor).toBe(266);
    // After an amount refund, a quantity refund of the rest is clamped to what is left.
    const amt = toRow(refundLineAmounts(cable, [], { amountMinor: 500 }, 'GBP'));
    const rest = toRow(refundLineAmounts(cable, [amt], { quantity: 3 }, 'GBP'));
    expect(amt.totalMinor + rest.totalMinor).toBe(2997);
    expect(amt.taxMinor + rest.taxMinor).toBe(499);
  });
  it('PKR proportional splits stay whole rupees and sum back', () => {
    const pk: RefundableLineInput = { id: 'p', quantity: 3, netMinor: 100_000, taxMinor: 18_000, totalMinor: 118_000, taxClass: 'GOODS', rateMilliPct: 18_000 };
    const parts = [1, 1, 1].reduce<{ q: number; netMinor: number; taxMinor: number; totalMinor: number }[]>((acc) => {
      const r = refundLineAmounts(pk, acc.map((a) => ({ quantity: a.q, netMinor: a.netMinor, taxMinor: a.taxMinor, totalMinor: a.totalMinor })), { quantity: 1 }, 'PKR');
      if (!r.ok) throw new Error('refund failed');
      return [...acc, { q: r.quantity, netMinor: r.netMinor, taxMinor: r.taxMinor, totalMinor: r.totalMinor }];
    }, []);
    for (const p of parts) for (const v of [p.netMinor, p.taxMinor, p.totalMinor]) expect(v % 100).toBe(0);
    expect(parts.reduce((s, p) => s + p.totalMinor, 0)).toBe(118_000);
    // Rs 1,180 / 3 → Rs 394, 393, 393 (the line total in proportion, whole rupees).
    expect(parts.map((p) => p.totalMinor)).toEqual([39_400, 39_300, 39_300]);
    expect(parts.reduce((s, p) => s + p.taxMinor, 0)).toBe(18_000);
  });
  it('amount refunds split at the original rate (tax included) and are capped', () => {
    const repair: RefundableLineInput = { id: 'r', quantity: 1, netMinor: 10_750, taxMinor: 2_150, totalMinor: 12_900, taxClass: 'SERVICES', rateMilliPct: 20_000 };
    expect(refundLineAmounts(repair, [], { amountMinor: 2_000 }, 'GBP')).toEqual({ ok: true, quantity: 0, netMinor: 1_667, taxMinor: 333, totalMinor: 2_000 });
    expect(refundLineAmounts(repair, [{ quantity: 0, netMinor: 10_000, taxMinor: 2_000, totalMinor: 12_000 }], { amountMinor: 1_000 }, 'GBP')).toEqual({ ok: false, code: 'REFUND_EXCEEDS' });
    const exempt: RefundableLineInput = { ...repair, taxClass: 'EXEMPT', rateMilliPct: 0, netMinor: 12_900, taxMinor: 0 };
    expect(refundLineAmounts(exempt, [], { amountMinor: 900 }, 'USD')).toMatchObject({ netMinor: 900, taxMinor: 0 });
    expect(refundLineAmounts(repair, [], { amountMinor: 150 }, 'PKR')).toEqual({ ok: false, code: 'VALIDATION_FAILED' });
  });
  it('a zero line refunds 0 (restock only)', () => {
    const zero: RefundableLineInput = { id: 'z', quantity: 1, netMinor: 0, taxMinor: 0, totalMinor: 0, taxClass: 'GOODS', rateMilliPct: 20_000 };
    expect(refundLineAmounts(zero, [], { quantity: 1 }, 'GBP')).toEqual({ ok: true, quantity: 1, netMinor: 0, taxMinor: 0, totalMinor: 0 });
    expect(refundableLine(zero, [{ quantity: 1, netMinor: 0, taxMinor: 0, totalMinor: 0 }]).quantityRemaining).toBe(0);
  });
  it('tenders are proposed newest first, net of earlier refunds per method; credit reduces the balance first', () => {
    const p = (id: string, method: 'CASH' | 'CARD' | 'OTHER', amountMinor: number, at: string, kind: 'SALE' | 'REFUND' = 'SALE'): PaymentForRefund => ({
      id,
      kind,
      method,
      otherMethodId: null,
      methodLabel: method === 'CASH' ? 'Cash' : 'Card',
      cardLast4: method === 'CARD' ? '4242' : null,
      amountMinor,
      createdAt: at,
    });
    const tenders = refundableTenders([
      p('a', 'CASH', 3_000, '2026-12-24T10:00:00Z'),
      p('b', 'CARD', 7_000, '2026-12-24T10:00:01Z'),
      p('r', 'CARD', -2_000, '2026-12-24T11:00:00Z', 'REFUND'),
    ]);
    expect(tenders.map((t) => [t.paymentId, t.refundableMinor])).toEqual([
      ['b', 5_000],
      ['a', 3_000],
    ]);
    expect(refundAllocation(6_000, 0, 8_000, tenders)).toEqual({
      balanceReducedMinor: 0,
      paidOutMinor: 6_000,
      tenders: [
        { method: 'CARD', otherMethodId: null, methodLabel: 'Card', cardLast4: '4242', amountMinor: 5_000 },
        { method: 'CASH', otherMethodId: null, methodLabel: 'Cash', cardLast4: null, amountMinor: 1_000 },
      ],
      unallocatedMinor: 0,
    });
    expect(refundAllocation(3_000, 2_000, 5_000, tenders)).toMatchObject({ balanceReducedMinor: 2_000, paidOutMinor: 1_000 });
    // deposits applied: paid out beyond the tenders goes to cash
    expect(refundAllocation(5_000, 0, 5_000, [])).toMatchObject({ tenders: [{ method: 'CASH', amountMinor: 5_000 }], unallocatedMinor: 5_000 });
  });
});

describe('register: expected cash and the Z-report (RG3, RG4)', () => {
  const payments = [
    { kind: 'SALE' as const, method: 'CASH' as const, otherMethodId: null, methodLabel: 'Cash', amountMinor: 2_498, roundingMinor: 2 },
    { kind: 'SALE' as const, method: 'CARD' as const, otherMethodId: null, methodLabel: 'Card', amountMinor: 10_000, roundingMinor: 0 },
    { kind: 'DEPOSIT' as const, method: 'CASH' as const, otherMethodId: null, methodLabel: 'Cash', amountMinor: 5_000, roundingMinor: 0 },
    { kind: 'REFUND' as const, method: 'CASH' as const, otherMethodId: null, methodLabel: 'Cash', amountMinor: -1_000, roundingMinor: 0 },
    { kind: 'SALE' as const, method: 'CASH' as const, otherMethodId: null, methodLabel: 'Cash', amountMinor: 700, roundingMinor: 0, voided: true },
    { kind: 'SALE' as const, method: 'OTHER' as const, otherMethodId: 'zelle', methodLabel: 'Zelle', amountMinor: 1_500, roundingMinor: 0 },
  ];
  const movements = [
    { kind: 'PAY_IN' as const, amountMinor: 2_000, reason: 'CHANGE_FROM_BANK' },
    { kind: 'PAY_OUT' as const, amountMinor: 500, reason: 'SHOP_EXPENSE' },
  ];
  it('expected = float + cash taken + rounding − cash refunded + pay-ins − pay-outs (voids excluded)', () => {
    expect(expectedCash({ openingFloatMinor: 15_000, payments, cashMovements: movements })).toBe(15_000 + 2_500 + 5_000 - 1_000 + 2_000 - 500);
  });
  it('the Z-report blocks are sums of the session rows', () => {
    const z = zReportSummary({
      openingFloatMinor: 15_000,
      openingVarianceMinor: -1_000,
      invoices: [
        { totalMinor: 2_498, lineDiscountMinor: 0, orderDiscountMinor: 0, balanceDueMinor: 0, voided: false },
        { totalMinor: 11_500, lineDiscountMinor: 500, orderDiscountMinor: 1_000, balanceDueMinor: 0, voided: false },
        { totalMinor: 4_000, lineDiscountMinor: 0, orderDiscountMinor: 0, balanceDueMinor: 4_000, voided: false },
        { totalMinor: 700, lineDiscountMinor: 0, orderDiscountMinor: 0, balanceDueMinor: 0, voided: true },
      ],
      invoiceLines: [
        { taxClass: 'GOODS', taxRateName: 'Sales tax', rateMilliPct: 8_875, netMinor: 10_000, taxMinor: 888 },
        { taxClass: 'EXEMPT', taxRateName: null, rateMilliPct: 0, netMinor: 500, taxMinor: 0 },
      ],
      refunds: [
        { kind: 'INVOICE', totalMinor: 1_000 },
        { kind: 'DEPOSIT', totalMinor: 0 },
      ],
      refundLines: [{ taxRateName: 'Sales tax', rateMilliPct: 8_875, netMinor: 919, taxMinor: 81 }],
      payments,
      cashMovements: movements,
      close: { countedCashMinor: 23_000, cardTerminalTotalMinor: 10_000, leftInDrawerMinor: 15_000 },
    });
    expect(z.sales.invoices).toEqual({ count: 4, totalMinor: 18_698 });
    expect(z.sales.voids).toEqual({ count: 1, totalMinor: 700 });
    expect(z.sales.netSalesMinor).toBe(2_498 + 11_500 + 4_000 - 1_000);
    expect(z.sales.discountsMinor).toBe(1_500);
    expect(z.sales.taxRows).toEqual([{ name: 'Sales tax', rateMilliPct: 8_875, netMinor: 9_081, taxMinor: 807 }]);
    expect(z.sales.depositsTakenMinor).toBe(5_000);
    const cash = z.tenders.find((t) => t.method === 'CASH')!;
    expect(cash).toMatchObject({ takenMinor: 2_498 + 5_000 + 700, refundedMinor: 1_000, voidedMinor: 700, netMinor: 6_498 });
    expect(z.tenders.map((t) => t.label)).toEqual(['Cash', 'Card', 'Zelle']);
    expect(z.card).toEqual({ recordedMinor: 10_000, terminalTotalMinor: 10_000, differenceMinor: 0 });
    expect(z.drawer).toMatchObject({ expectedMinor: 23_000, countedMinor: 23_000, overShortMinor: 0, cashRoundingMinor: 2, cashVoidsMinor: 700, removedMinor: 8_000 });
    expect(z.owed).toEqual({ count: 1, totalMinor: 4_000 });
    // X-report: no count yet
    const x = zReportSummary({ openingFloatMinor: 0, openingVarianceMinor: null, invoices: [], invoiceLines: [], refunds: [], refundLines: [], payments: [], cashMovements: [], close: null });
    expect(x.drawer).toMatchObject({ expectedMinor: 0, countedMinor: null, overShortMinor: null });
  });
  it('variance note threshold and left-in-drawer default', () => {
    expect(varianceNeedsNote(-501, 500)).toBe(true);
    expect(varianceNeedsNote(500, 500)).toBe(false);
    expect(defaultLeftInDrawer(12_000, 15_000)).toBe(12_000);
    expect(defaultLeftInDrawer(30_000, 15_000)).toBe(15_000);
  });
});

describe('warranty (E34–E36)', () => {
  it('end date from the business date; none for 0', () => {
    expect(warrantyEndsOn('2026-12-24', 90)).toBe('2027-03-24');
    expect(warrantyEndsOn('2024-02-29', 365)).toBe('2025-02-28');
    expect(warrantyEndsOn('2026-12-24', 0)).toBeNull();
    expect(warrantyEndsOn('2026-12-24', null)).toBeNull();
    expect(() => warrantyEndsOn('2026-12-24', 731)).toThrow();
  });
  it('status by date; the end date itself is covered; refunded wins', () => {
    expect(warrantyStatus('2027-03-24', '2027-02-11')).toEqual({ status: 'ACTIVE', daysLeft: 41 });
    expect(warrantyStatus('2027-03-24', '2027-03-24')).toEqual({ status: 'ACTIVE', daysLeft: 0 });
    expect(warrantyStatus('2027-03-24', '2027-03-25')).toEqual({ status: 'EXPIRED', daysLeft: null });
    expect(warrantyStatus(null, '2027-03-25')).toEqual({ status: 'NONE', daysLeft: null });
    expect(warrantyStatus('2027-03-24', '2027-01-01', { refunded: true })).toEqual({ status: 'REFUNDED', daysLeft: null });
    expect(partWarrantyDays(null, 90)).toBe(90);
    expect(partWarrantyDays(0, 90)).toBe(0);
  });
});
