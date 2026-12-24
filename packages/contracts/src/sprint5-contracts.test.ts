import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTION_META,
  CASH_DENOMINATIONS,
  CheckoutInput,
  CloseRegisterSessionInput,
  CreateCashMovementInput,
  CreateRefundInput,
  DashboardSummary,
  MessageTrigger,
  RegisterSessionDto,
  SPRINT5_AUDIT_ACTIONS,
  TenderInput,
  TicketListQuery,
  UpdateSalesSettingsInput,
  API_ERROR_STATUS,
  assignTaxCodes,
  canEditLines,
  quickCashAmounts,
  voidAvailableUntil,
  zReportSummary,
} from './index';


describe('Sprint 5 contracts', () => {
  it('denominations are largest first and quick amounts start with Exact', () => {
    for (const c of ['USD', 'GBP', 'PKR'] as const) {
      const all = [...CASH_DENOMINATIONS[c].notes, ...CASH_DENOMINATIONS[c].coins];
      expect([...all].sort((a, b) => b - a)).toEqual(all);
    }
    expect(quickCashAmounts(9_900, 'USD')).toEqual([9_900, 10_000]);
    expect(quickCashAmounts(1_250, 'USD')).toEqual([1_250, 1_300, 2_000, 5_000, 10_000]);
    expect(quickCashAmounts(124_000, 'PKR')).toEqual([124_000, 500_000]);
    expect(quickCashAmounts(124_500, 'PKR')).toEqual([124_500, 125_000, 500_000]);
    expect(quickCashAmounts(0, 'GBP')).toEqual([]);
  });
  it('tax code letters: A, B… by rate, exempt last; US T/N', () => {
    const lines = [
      { taxClass: 'GOODS' as const, taxRateName: 'VAT', rateMilliPct: 20_000, netMinor: 1000, taxMinor: 200 },
      { taxClass: 'EXEMPT' as const, taxRateName: null, rateMilliPct: 0, netMinor: 500, taxMinor: 0 },
      { taxClass: 'GOODS' as const, taxRateName: 'VAT reduced', rateMilliPct: 5_000, netMinor: 100, taxMinor: 5 },
    ];
    const gb = assignTaxCodes('GB', lines);
    expect(gb.summary.map((r) => [r.code, r.name])).toEqual([
      ['A', 'VAT reduced'],
      ['B', 'VAT'],
      ['C', 'Exempt'],
    ]);
    expect(gb.codeFor(lines[0]!)).toBe('B');
    const us = assignTaxCodes('US', [
      { taxClass: 'GOODS', taxRateName: 'Sales tax', rateMilliPct: 8_875, netMinor: 1000, taxMinor: 89 },
      { taxClass: 'SERVICES', taxRateName: 'No tax on labour', rateMilliPct: 0, netMinor: 5000, taxMinor: 0 },
    ]);
    expect(us.summary.map((r) => r.code)).toEqual(['T', 'N']);
  });
  it('void window', () => {
    const at = new Date('2026-12-24T10:00:00Z');
    expect(voidAvailableUntil(at, { canRefund: false, isCreator: true })?.toISOString()).toBe('2026-12-24T10:10:00.000Z');
    expect(voidAvailableUntil(at, { canRefund: true, isCreator: true })).toBeNull();
  });
  it('tenders, cash movements and close inputs validate', () => {
    expect(TenderInput.safeParse({ method: 'CARD', amountMinor: 100, cardLast4: '42' }).success).toBe(false);
    expect(TenderInput.safeParse({ method: 'CASH', amountMinor: 100, tenderedMinor: 200 }).success).toBe(true);
    expect(CreateCashMovementInput.safeParse({ kind: 'PAY_IN', amountMinor: 100, reason: 'SHOP_EXPENSE' }).success).toBe(false);
    expect(CreateCashMovementInput.safeParse({ kind: 'PAY_OUT', amountMinor: 100, reason: 'OTHER' }).success).toBe(false);
    expect(CreateCashMovementInput.safeParse({ kind: 'PAY_OUT', amountMinor: 100, reason: 'OTHER', note: 'Milk' }).success).toBe(true);
    expect(CloseRegisterSessionInput.safeParse({ countedCashMinor: 100, leftInDrawerMinor: 200 }).success).toBe(false);
    expect(
      CheckoutInput.safeParse({ sessionId: 's', expectedTotalMinor: 0, lines: [{ kind: 'CUSTOM', description: 'Fee', unitPriceMinor: 0, quantity: 1 }] }).success,
    ).toBe(true);
    expect(CheckoutInput.safeParse({ sessionId: 's', expectedTotalMinor: 0 }).success).toBe(false);
    expect(
      CreateRefundInput.safeParse({
        sessionId: 's',
        version: 0,
        reason: 'FAULTY',
        lines: [
          { invoiceLineId: 'a', amountMinor: 100 },
          { invoiceLineId: 'b', quantity: 1 },
        ],
      }).success,
    ).toBe(false);
    expect(UpdateSalesSettingsInput.safeParse({ version: 1, otherPaymentMethods: [{ label: 'Zelle' }, { label: 'zelle' }] }).success).toBe(false);
    expect(UpdateSalesSettingsInput.safeParse({ version: 1, otherPaymentMethods: [{ label: 'Cash' }] }).success).toBe(false);
    expect(UpdateSalesSettingsInput.safeParse({ version: 1, invoicePrefix: 'inv-' }).success).toBe(false);
  });
  it('the operator session view has no expected cash (E11, G5)', () => {
    const report = zReportSummary({ openingFloatMinor: 0, openingVarianceMinor: null, invoices: [], invoiceLines: [], refunds: [], refundLines: [], payments: [], cashMovements: [], close: null });
    const base = {
      id: 's',
      register: { id: 'r', name: 'Main register', archived: false },
      number: 1,
      status: 'OPEN',
      openedBy: { userId: 'u', name: 'Sara Khan', active: true },
      openedByName: 'Sara',
      openedAt: '2026-12-24T09:00:00.000Z',
      isStale: false,
      closedBy: null,
      closedByName: null,
      closedAt: null,
      businessDateOpened: '2026-12-24',
      myActivity: { count: 0, byMethod: [] },
      version: 0,
    };
    const op = RegisterSessionDto.parse({ ...base, view: 'operator', zReport: null, expectedCashMinor: 999 });
    expect('expectedCashMinor' in op).toBe(false);
    expect(RegisterSessionDto.safeParse({ ...base, view: 'full' }).success).toBe(false);
    void report;
  });
  it('error codes, audit, messaging and line lock', () => {
    expect(API_ERROR_STATUS.IDEMPOTENCY_KEY_REQUIRED).toBe(400);
    expect(API_ERROR_STATUS.IDEMPOTENCY_KEY_REUSED).toBe(422);
    expect(API_ERROR_STATUS.REGISTER_SESSION_REQUIRED).toBe(409);
    for (const a of SPRINT5_AUDIT_ACTIONS) expect(AUDIT_ACTION_META[a].group).toBe('sales');
    expect(MessageTrigger.options).toContain('INVOICE');
    expect(canEditLines({ statusCategory: 'READY', hasInvoice: true })).toEqual({ ok: false, code: 'TICKET_INVOICED' });
    expect(TicketListQuery.parse({ payment: 'balance_due' }).payment).toBe('balance_due');
    expect(DashboardSummary.shape.sales.isOptional()).toBe(true);
  });
});
