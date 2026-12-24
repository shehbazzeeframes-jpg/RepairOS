import type { Page, Request, Route } from '@playwright/test';
import {
  CheckoutInput,
  CheckoutResponse,
  CloseCheckInput,
  CloseCheckResponse,
  CloseRegisterSessionInput,
  CollectUnpaidInput,
  CreateCashMovementInput,
  CreateRefundInput,
  CustomerInvoicesResponse,
  DashboardSummary,
  DepositRefundInput,
  DepositResponse,
  DocumentLookupResponse,
  DrawerCheckResponse,
  GlobalSearchResponse,
  InvoiceDetail,
  InvoiceListResponse,
  InvoicePaymentResponse,
  OpenRegisterSessionInput,
  PaymentDto,
  Register,
  RegisterListResponse,
  RegisterSessionDto,
  RegisterSessionListResponse,
  RefundDetail,
  RefundableResponse,
  SalesPreviewInput,
  SalesPreviewResponse,
  SalesPrintData,
  SalesPrintLogInput,
  SalesSettings,
  TakeDepositInput,
  TakeInvoicePaymentInput,
  TicketDetail,
  TicketPaymentSummary,
  UpdateSalesSettingsInput,
  VoidInvoiceInput,
  type WarrantyLine,
  computeSale,
  expectedCash,
  zReportSummary,
  deviceLabel,
  formatDocumentNumber,
  maxDepositMinor,
  orderDiscountAmount,
  ticketPaymentState,
  type GiveBackTenderInput,
  type MeResponse,
  type Permission,
  type SaleLine,
  type TenderInput,
  type ZReportSummary,
  SHOP_ID_HEADER,
} from '@repairos/contracts';
import { SHOP, USER, apiError } from './mock-api';
import { ST } from './sprint2';
import { makeItem, quoteFor, withSprint3 } from './sprint3';
import { mockSprint4, type Sprint4Api, type Sprint4World } from './sprint4';

/**
 * Sprint 5 in-memory fake (registers, sessions, preview/checkout, invoices, payments, refunds) for the mocked e2e suite,
 * on top of the Sprint 2–4 fakes. Every response is parsed with the contracts. Money writes are recorded with their
 * Idempotency-Key, and a replayed key returns the stored response (a reused key with another body → 409).
 */

type Handler = (route: Route, request: Request) => Promise<void> | void;
const T0 = '2026-12-01T09:02:00.000Z';
const TODAY = () => new Date().toISOString().slice(0, 10);
const FIRST = USER.name.split(' ')[0]!;
const VAT = { name: 'VAT', rateMilliPct: 20000 };

interface SessionState {
  id: string;
  registerId: string;
  number: number;
  status: 'OPEN' | 'CLOSED';
  openedAt: string;
  openedByName: string;
  openingFloatMinor: number;
  closedAt: string | null;
  countedCashMinor: number | null;
  cardTerminalTotalMinor: number | null;
  leftInDrawerMinor: number | null;
  closeNote: string | null;
  attempts: { countedMinor: number; at: string; byName: string }[];
  movements: { id: string; kind: 'PAY_IN' | 'PAY_OUT'; amountMinor: number; reason: string; note: string | null; createdByName: string; createdAt: string }[];
  notes: { id: string; body: string; createdByName: string; createdAt: string }[];
}

export interface Sprint5World {
  settings: SalesSettings;
  registers: Register[];
  sessions: SessionState[];
  invoices: InvoiceDetail[];
  /** Deposits and payments not on an invoice (DEPOSIT / DEPOSIT_RETURN rows) live here too. */
  payments: PaymentDto[];
  refunds: RefundDetail[];
  /** Money writes the page sent. */
  writes: { method: string; path: string; body: unknown; idempotencyKey: string | null }[];
  replays: Map<string, { body: string; status: number; response: unknown }>;
  /** Fail the next N checkouts with a network error AFTER recording them (the sale is made: retry must replay). */
  dropCheckoutResponses: number;
  /** Prints recorded by …/print-log ("kind:id" → last copy number, E30). */
  prints: Record<string, number>;
  /** GET /api/devices/:id/warranty answers (deviceId → lines); empty when absent. */
  deviceWarranty: Record<string, WarrantyLine[]>;
  seq: number;
}

export function salesSettings(over: Partial<SalesSettings> = {}): SalesSettings {
  return SalesSettings.parse({
    invoicePrefix: 'INV-',
    nextInvoiceNumber: 42,
    creditNotePrefix: 'CN-',
    nextCreditNoteNumber: 7,
    otherPaymentMethods: [{ id: 'pm_bank', label: 'Bank transfer', active: true, usedCount: 0 }],
    cashRoundingUnitMinor: null,
    defaultOpeningFloatMinor: 10000,
    cashVarianceNoteThresholdMinor: 500,
    emailReceiptByDefault: false,
    afterCheckoutPrint: 'NONE',
    refundPolicyText: null,
    defaultProductWarrantyDays: 90,
    currency: 'GBP',
    version: 1,
    updatedAt: T0,
    ...over,
  });
}

export function register(id: string, name: string, over: Partial<Register> = {}): Register {
  return Register.parse({ id, name, locationId: 'loc_1', archivedAt: null, openSession: null, lastClosedSession: null, createdAt: T0, ...over });
}

/** One register ("Front counter") with a session opened this morning (float £100.00). */
export function newSprint5World(opts: { open?: boolean; registers?: number } = {}): Sprint5World {
  const w: Sprint5World = {
    settings: salesSettings(),
    registers: [register('reg_1', 'Front counter'), ...(opts.registers === 2 ? [register('reg_2', 'Back desk')] : [])],
    sessions: [],
    invoices: [],
    payments: [],
    refunds: [],
    writes: [],
    replays: new Map(),
    dropCheckoutResponses: 0,
    prints: {},
    deviceWarranty: {},
    seq: 100,
  };
  if (opts.open !== false) openSession(w, 'reg_1', 10000);
  return w;
}

export function openSession(w: Sprint5World, registerId: string, floatMinor: number, at = T0): SessionState {
  const s: SessionState = {
    id: `ses_${++w.seq}`,
    registerId,
    number: w.sessions.filter((x) => x.registerId === registerId).length + 1,
    status: 'OPEN',
    openedAt: at,
    openedByName: FIRST,
    openingFloatMinor: floatMinor,
    closedAt: null,
    countedCashMinor: null,
    cardTerminalTotalMinor: null,
    leftInDrawerMinor: null,
    closeNote: null,
    attempts: [],
    movements: [],
    notes: [],
  };
  w.sessions.push(s);
  return s;
}

const sessionRef = (s: SessionState) => ({ id: s.id, number: s.number, openedAt: s.openedAt, openedByName: s.openedByName, isStale: false });

function registerOut(w: Sprint5World, r: Register): Register {
  const open = w.sessions.find((s) => s.registerId === r.id && s.status === 'OPEN');
  const last = w.sessions.filter((s) => s.registerId === r.id && s.status === 'CLOSED').at(-1);
  return Register.parse({
    ...r,
    openSession: open ? sessionRef(open) : null,
    lastClosedSession: last ? { id: last.id, number: last.number, closedAt: last.closedAt!, closedByName: FIRST, leftInDrawerMinor: last.leftInDrawerMinor ?? 0 } : null,
  });
}

function sessionPayments(w: Sprint5World, s: SessionState): PaymentDto[] {
  return [...w.payments, ...w.invoices.flatMap((i) => i.payments)].filter((p, i, all) => p.session.id === s.id && all.findIndex((x) => x.id === p.id) === i);
}

function expectedCashOf(w: Sprint5World, s: SessionState): number {
  return expectedCash({ openingFloatMinor: s.openingFloatMinor, payments: sessionPayments(w, s), cashMovements: s.movements });
}

function zReport(w: Sprint5World, s: SessionState): ZReportSummary {
  const invs = w.invoices.filter((i) => i.session.id === s.id);
  const refunds = w.refunds.filter((r) => r.session.id === s.id);
  return zReportSummary({
    openingFloatMinor: s.openingFloatMinor,
    openingVarianceMinor: null,
    invoices: invs.map((i) => ({ totalMinor: i.totalMinor, lineDiscountMinor: i.totals.lineDiscountMinor, orderDiscountMinor: i.totals.orderDiscountMinor, balanceDueMinor: i.balanceDueMinor, voided: i.status === 'VOID' })),
    invoiceLines: invs.filter((i) => i.status !== 'VOID').flatMap((i) => i.lines),
    refunds,
    refundLines: refunds.flatMap((r) => r.lines),
    payments: sessionPayments(w, s),
    cashMovements: s.movements,
    close: s.status === 'CLOSED' ? { countedCashMinor: s.countedCashMinor!, cardTerminalTotalMinor: s.cardTerminalTotalMinor, leftInDrawerMinor: s.leftInDrawerMinor! } : null,
  });
}

function sessionDto(w: Sprint5World, s: SessionState, perms: readonly Permission[]): RegisterSessionDto {
  const reg = w.registers.find((r) => r.id === s.registerId)!;
  const mine = sessionPayments(w, s);
  const base = {
    id: s.id,
    register: { id: reg.id, name: reg.name, archived: !!reg.archivedAt },
    number: s.number,
    status: s.status,
    openedBy: { userId: USER.id, name: USER.name, active: true },
    openedByName: s.openedByName,
    openedAt: s.openedAt,
    isStale: false,
    closedBy: s.closedAt ? { userId: USER.id, name: USER.name, active: true } : null,
    closedByName: s.closedAt ? FIRST : null,
    closedAt: s.closedAt,
    businessDateOpened: s.openedAt.slice(0, 10),
    myActivity: { count: mine.length, byMethod: [] },
    version: 1,
  };
  if (!perms.includes('reports.view')) return RegisterSessionDto.parse({ ...base, view: 'operator', zReport: s.status === 'CLOSED' ? zReport(w, s) : null });
  const expected = expectedCashOf(w, s);
  return RegisterSessionDto.parse({
    ...base,
    view: 'full',
    openingFloatMinor: s.openingFloatMinor,
    openingVarianceMinor: null,
    openingDenominations: null,
    expectedCashMinor: expected,
    countedCashMinor: s.countedCashMinor,
    overShortMinor: s.countedCashMinor === null ? null : s.countedCashMinor - expected,
    cardTerminalTotalMinor: s.cardTerminalTotalMinor,
    leftInDrawerMinor: s.leftInDrawerMinor,
    closingDenominations: null,
    closeNote: s.closeNote,
    countAttempts: s.attempts,
    report: zReport(w, s),
    cashMovements: s.movements,
    notes: s.notes,
    varianceNeedsNote: s.countedCashMinor === null ? null : Math.abs(s.countedCashMinor - expected) > w.settings.cashVarianceNoteThresholdMinor,
    cashVarianceNoteThresholdMinor: w.settings.cashVarianceNoteThresholdMinor,
  });
}

/** Ticket lines for the sale: the quote's lines (seeded on the Sprint 3 world). */
export function seedTicketLines(api: Sprint5Api, ticketId: string, lines: { description: string; unitPriceMinor: number; kind?: 'SERVICE' | 'PART' }[]) {
  const t = api.tickets.find((x) => x.id === ticketId)!;
  const q = quoteFor(api.s3, t);
  q.items = lines.map((l, i) => makeItem({ ...l, position: i, kind: l.kind ?? 'SERVICE', taxClass: l.kind === 'PART' ? 'GOODS' : 'SERVICES' }));
}

export interface Sprint5Options {
  me: MeResponse;
  world?: Sprint5World;
  s4?: Sprint4World;
  handlers?: Record<string, Handler>;
}

export interface Sprint5Api extends Sprint4Api {
  s5: Sprint5World;
  /** Records a sale straight in the fake (as if made earlier at the open register); returns the invoice. */
  seedSale: (sale: Pick<CheckoutInput, 'tenders'> & Partial<Omit<CheckoutInput, 'tenders'>>) => InvoiceDetail;
  /** Records a deposit on a ticket straight in the fake. */
  seedDeposit: (ticketId: string, tender: TenderInput) => PaymentDto;
}

/** Installs the Sprint 2/3/4 fakes plus the Sprint 5 sales handlers. */
export async function mockSprint5(page: Page, options: Sprint5Options): Promise<Sprint5Api> {
  const w = options.world ?? newSprint5World();
  let api: Sprint4Api | null = null;
  const perms = (): Permission[] => (api?.me ?? options.me).permissions;
  const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, json: body, headers: { [SHOP_ID_HEADER]: SHOP.id } });
  const idAt = (req: Request, i = 3) => new URL(req.url()).pathname.split('/')[i]!;
  const record = (req: Request) => {
    let body: unknown = null;
    try {
      body = req.postDataJSON();
    } catch {
      body = null;
    }
    w.writes.push({ method: req.method(), path: new URL(req.url()).pathname, body, idempotencyKey: req.headers()['idempotency-key'] ?? null });
    return body;
  };
  /** Idempotent money write: a replayed key returns the stored response; same key + other body → 409. */
  const money = async (route: Route, req: Request, run: (body: unknown) => { status: number; body: unknown }) => {
    const body = record(req);
    const key = req.headers()['idempotency-key'];
    if (!key) return json(route, 400, apiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Something went wrong sending this. Try again.'));
    const scope = `${new URL(req.url()).pathname}|${key}`;
    const prior = w.replays.get(scope);
    if (prior) {
      if (prior.body !== JSON.stringify(body)) return json(route, 409, apiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This payment was already sent with different details. Start the payment again.'));
      return json(route, prior.status, prior.response);
    }
    const r = run(body);
    if (r.status < 300) w.replays.set(scope, { body: JSON.stringify(body), status: r.status, response: r.body });
    return json(route, r.status, r.body);
  };
  const session = (id: string) => w.sessions.find((s) => s.id === id);
  const openSessionOf = (sessionId: string) => {
    const s = session(sessionId);
    return s && s.status === 'OPEN' ? s : null;
  };
  const regName = (s: SessionState) => w.registers.find((r) => r.id === s.registerId)!.name;
  const ticket = (id: string) => api!.tickets.find((t) => t.id === id);
  const customer = (id: string | null | undefined) => (id ? api!.customers.find((c) => c.id === id) : undefined);
  const now = () => new Date().toISOString();

  const payment = (s: SessionState, t: TenderInput | GiveBackTenderInput, kind: PaymentDto['kind'], extra: Partial<PaymentDto> = {}): PaymentDto => {
    const sign = kind === 'REFUND' || kind === 'DEPOSIT_RETURN' ? -1 : 1;
    const tendered = t.method === 'CASH' && 'tenderedMinor' in t ? t.tenderedMinor : null;
    const label = t.method === 'CASH' ? 'Cash' : t.method === 'CARD' ? 'Card' : (w.settings.otherPaymentMethods.find((m) => m.id === t.otherMethodId)?.label ?? 'Other');
    return PaymentDto.parse({
      id: `pay_${++w.seq}`,
      kind,
      method: t.method,
      otherMethodId: t.method === 'OTHER' ? t.otherMethodId : null,
      methodLabel: label,
      amountMinor: sign * t.amountMinor,
      tenderedMinor: tendered,
      changeMinor: tendered !== null ? tendered - t.amountMinor : null,
      roundingMinor: 0,
      cardLast4: t.method === 'CARD' ? (t.cardLast4 ?? null) : null,
      reference: t.method !== 'CASH' ? (t.reference ?? null) : null,
      invoiceId: null,
      ticketId: null,
      refundId: null,
      session: { id: s.id, number: s.number, registerName: regName(s) },
      businessDate: TODAY(),
      createdByName: FIRST,
      createdAt: now(),
      voided: false,
      ...extra,
    });
  };

  const depositsOf = (ticketId: string) => w.payments.filter((p) => p.ticketId === ticketId && (p.kind === 'DEPOSIT' || p.kind === 'DEPOSIT_RETURN') && !p.invoiceId);
  const depositSummary = (p: PaymentDto) => ({ paymentId: p.id, at: p.createdAt, businessDate: p.businessDate, amountMinor: p.amountMinor, method: p.method, label: p.methodLabel, last4: p.cardLast4, byName: p.createdByName });
  const invoiceOf = (ticketId: string) => w.invoices.find((i) => i.tickets.some((t) => t.id === ticketId) && i.status !== 'VOID') ?? null;

  /** `TicketDetail.payment` for the ticket page (deposits not yet applied, the live invoice). */
  const paymentSummary = (t: TicketDetail): TicketPaymentSummary => {
    const withQuote = withSprint3(api!.s3, t);
    const quoteTotal = withQuote.quote?.source === 'lines' ? (withQuote.quote.total?.amountMinor ?? null) : (withQuote.quote?.total?.amountMinor ?? null);
    const deps = depositsOf(t.id);
    const net = deps.reduce((n, p) => n + p.amountMinor, 0);
    const inv = invoiceOf(t.id);
    const refunds = w.refunds.filter((r) => r.ticket?.id === t.id || (inv && r.invoice?.id === inv.id));
    return TicketPaymentSummary.parse({
      state: refunds.length && !inv ? 'REFUNDED' : ticketPaymentState({ invoice: inv ? { status: inv.status, balanceDueMinor: inv.balanceDueMinor } : null, netDepositMinor: net }),
      quoteTotalMinor: quoteTotal,
      deposits: deps.filter((p) => p.kind === 'DEPOSIT').map(depositSummary),
      depositNetMinor: net,
      invoice: inv ? { id: inv.id, numberDisplay: inv.numberDisplay, status: inv.status, totalMinor: inv.totalMinor, paidMinor: inv.paidMinor, balanceDueMinor: inv.balanceDueMinor } : null,
      refunds: refunds.map((r) => ({ id: r.id, numberDisplay: r.numberDisplay, totalMinor: r.totalMinor, kind: r.kind })),
      maxDepositMinor: inv ? 0 : maxDepositMinor(quoteTotal, net, 'GBP'),
    });
  };

  const preview = (input: SalesPreviewInput): SalesPreviewResponse => {
    const lines: (Omit<SaleLine, 'grossMinor' | 'netMinor' | 'taxMinor' | 'totalMinor' | 'orderDiscountShareMinor' | 'discountMinor' | 'rateMilliPct'> & { rate: number })[] = [];
    const problems: SalesPreviewResponse['problems'] = [];
    const tickets: SalesPreviewResponse['tickets'] = [];
    for (const id of input.ticketIds ?? []) {
      const t = ticket(id);
      if (!t) {
        problems.push({ code: 'NOT_FOUND', ticketId: id, lineKey: null, message: 'Ticket not found' });
        continue;
      }
      const q = quoteFor(api!.s3, t);
      if (t.status.category !== 'READY') problems.push({ code: 'TICKET_NOT_READY', ticketId: id, lineKey: null, message: `${t.numberLabel} isn't ready. Take a deposit instead.` });
      const inv = invoiceOf(id);
      if (inv) problems.push({ code: 'TICKET_ALREADY_INVOICED', ticketId: id, lineKey: null, message: `${t.numberLabel} is already invoiced (${inv.numberDisplay}).`, invoice: { id: inv.id, numberDisplay: inv.numberDisplay } });
      if (!q.items.length) problems.push({ code: 'TICKET_NO_LINES', ticketId: id, lineKey: null, message: 'Add the work done first. Turn the estimate into a line if needed.' });
      const deps = depositsOf(id);
      tickets.push({
        id,
        numberLabel: t.numberLabel,
        customerId: t.customer.id,
        pricesIncludeTax: true,
        itemsVersion: q.itemsVersion,
        statusName: t.status.name,
        deviceLabel: deviceLabel(t.device),
        technicianName: t.assignee?.name ?? null,
        accessoriesSummary: null,
        pickupSignatureMode: api!.s3.quoteSettings.pickupSignature,
        approvedQuoteTotalMinor: null,
        approvedQuoteRevision: null,
        deposits: deps.filter((p) => p.kind === 'DEPOSIT').map(depositSummary),
        depositNetMinor: deps.reduce((n, p) => n + p.amountMinor, 0),
      });
      for (const it of q.items)
        lines.push({
          key: `t:${it.id}`,
          kind: it.kind === 'PART' ? 'PART' : it.kind === 'CUSTOM' ? 'CUSTOM' : 'SERVICE',
          ticketId: id,
          ticketItemId: it.id,
          productId: it.productId,
          serviceId: it.serviceId,
          parentKey: null,
          chargeMode: null,
          description: it.description,
          sku: null,
          quantity: it.quantity,
          listUnitPriceMinor: it.unitPriceMinor,
          unitPriceMinor: it.unitPriceMinor,
          priceOverrideReason: null,
          lineDiscountMinor: it.discountMinor,
          lineDiscountPercentBp: null,
          lineDiscountReason: null,
          taxClass: it.taxClass,
          taxRateId: it.taxClass === 'EXEMPT' ? null : 'tax_vat',
          taxRateName: it.taxClass === 'EXEMPT' ? null : VAT.name,
          rate: it.taxClass === 'EXEMPT' ? 0 : VAT.rateMilliPct,
          warrantyDays: it.warrantyDays ?? null,
          isCustom: it.kind === 'CUSTOM',
          stock: null,
        });
    }
    (input.lines ?? []).forEach((l, i) => {
      const base = {
        key: `c:${i}`,
        ticketId: null,
        ticketItemId: null,
        parentKey: null,
        chargeMode: null,
        priceOverrideReason: null,
        lineDiscountPercentBp: null,
        lineDiscountReason: null,
        quantity: l.quantity,
        lineDiscountMinor: l.discount && 'amountMinor' in l.discount ? (l.discount.amountMinor ?? 0) * 1 : 0,
      };
      if (l.kind === 'PRODUCT') {
        const p = api!.s4.products.find((x) => x.id === l.productId)!;
        const price = l.priceOverride?.unitPriceMinor ?? p.priceMinor;
        lines.push({ ...base, kind: p.kind === 'ACCESSORY' ? 'ACCESSORY' : 'PART', productId: p.id, serviceId: null, description: p.name, sku: p.sku, listUnitPriceMinor: p.priceMinor, unitPriceMinor: price, taxClass: p.taxClass, taxRateId: 'tax_vat', taxRateName: p.taxClass === 'EXEMPT' ? null : VAT.name, rate: p.taxClass === 'EXEMPT' ? 0 : VAT.rateMilliPct, warrantyDays: w.settings.defaultProductWarrantyDays, isCustom: false, stock: { tracked: p.stock.trackStock, onHand: p.stock.onHand } });
      } else if (l.kind === 'SERVICE') {
        const s = api!.s3.services.find((x) => x.id === l.serviceId)!;
        lines.push({ ...base, kind: 'SERVICE', productId: null, serviceId: s.id, description: s.name, sku: null, listUnitPriceMinor: s.priceMinor, unitPriceMinor: l.priceOverride?.unitPriceMinor ?? s.priceMinor, taxClass: s.taxClass, taxRateId: 'tax_vat', taxRateName: VAT.name, rate: VAT.rateMilliPct, warrantyDays: s.warrantyDays ?? null, isCustom: false, stock: null });
      } else {
        const tc = l.taxClass ?? 'GOODS';
        lines.push({ ...base, kind: 'CUSTOM', productId: null, serviceId: null, description: l.description, sku: null, listUnitPriceMinor: null, unitPriceMinor: l.unitPriceMinor, taxClass: tc, taxRateId: tc === 'EXEMPT' ? null : 'tax_vat', taxRateName: tc === 'EXEMPT' ? null : VAT.name, rate: tc === 'EXEMPT' ? 0 : VAT.rateMilliPct, warrantyDays: l.warrantyDays ?? null, isCustom: true, stock: null });
      }
    });
    const gross = lines.reduce((n, l) => n + l.unitPriceMinor * l.quantity - l.lineDiscountMinor, 0);
    const orderDiscount = input.orderDiscount ? (orderDiscountAmount(input.orderDiscount, gross, 'GBP') ?? 0) : 0;
    const sale = computeSale(
      lines.map((l) => ({ quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineDiscountMinor: l.lineDiscountMinor, taxClass: l.taxClass, taxRateName: l.taxRateName, rateMilliPct: l.rate })),
      orderDiscount,
      { pricesIncludeTax: true, currency: 'GBP' },
    );
    const deposits = tickets.reduce((n, t) => n + t.depositNetMinor, 0);
    const cust = customer(input.customerId ?? tickets[0]?.customerId);
    return SalesPreviewResponse.parse({
      lines: lines.map(({ rate: _r, ...l }, i) => ({ ...l, ...sale.lines[i]! })),
      totals: {
        currency: 'GBP',
        pricesIncludeTax: true,
        grossSubtotalMinor: sale.totals.grossSubtotalMinor,
        lineDiscountMinor: sale.totals.lineDiscountMinor,
        orderDiscountMinor: orderDiscount,
        orderDiscountPercentBp: input.orderDiscount?.percentBp ?? null,
        discountTotalMinor: sale.totals.discountTotalMinor,
        subtotalMinor: sale.totals.subtotalMinor,
        taxLines: sale.totals.taxLines,
        taxTotalMinor: sale.totals.taxTotalMinor,
        exemptNetMinor: sale.totals.exemptNetMinor,
        totalMinor: sale.totals.totalMinor,
        depositsAppliedMinor: Math.min(deposits, sale.totals.totalMinor),
        amountToPayMinor: Math.max(0, sale.totals.totalMinor - deposits),
        depositReturnMinor: Math.max(0, deposits - sale.totals.totalMinor),
      },
      tickets,
      customer: cust ? { id: cust.id, displayName: cust.displayName, email: cust.email, emailMasked: cust.email ? `${cust.email[0]}•••@${cust.email.split('@')[1]}` : null } : null,
      stockWarnings: [],
      problems,
      expectedTotalMinor: sale.totals.totalMinor,
      ticketItemsVersions: Object.fromEntries(tickets.map((t) => [t.id, t.itemsVersion])),
    });
  };

  const refreshInvoice = (inv: InvoiceDetail): InvoiceDetail => {
    const paid = inv.payments.filter((p) => !p.voided && (p.kind === 'SALE')).reduce((n, p) => n + p.amountMinor, 0) + inv.depositsAppliedMinor;
    const credited = w.refunds.filter((r) => r.invoice?.id === inv.id).reduce((n, r) => n + r.balanceReducedMinor, 0);
    const refunded = w.refunds.filter((r) => r.invoice?.id === inv.id).reduce((n, r) => n + r.totalMinor, 0);
    const balance = Math.max(0, inv.totalMinor - paid - credited);
    const status =
      inv.status === 'VOID' ? 'VOID' : refunded >= inv.totalMinor && refunded > 0 ? 'REFUNDED' : refunded > 0 ? 'PARTIALLY_REFUNDED' : balance === 0 ? 'PAID' : paid > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
    const s = session(inv.session.id)!;
    const canRefund = perms().includes('pos.refund');
    const ageMin = (Date.now() - Date.parse(inv.issuedAt)) / 60_000;
    const voidReason = status === 'VOID' ? 'already_void' : s.status === 'CLOSED' ? 'session_closed' : refunded > 0 ? 'has_refunds' : !canRefund && ageMin > 10 ? 'too_late' : null;
    return InvoiceDetail.parse({
      ...inv,
      paidMinor: paid,
      balanceDueMinor: status === 'VOID' ? 0 : balance,
      creditedMinor: credited,
      refundedMinor: refunded,
      status,
      session: { id: s.id, number: s.number, status: s.status },
      refunds: w.refunds.filter((r) => r.invoice?.id === inv.id).map((r) => ({ id: r.id, numberDisplay: r.numberDisplay, totalMinor: r.totalMinor, reason: r.reason, createdAt: r.createdAt, createdByName: r.createdByName })),
      actions: {
        void: { allowed: !voidReason, reason: voidReason, until: canRefund ? null : new Date(Date.parse(inv.issuedAt) + 600_000).toISOString(), creatorName: inv.createdByName },
        refund: canRefund && status !== 'VOID' && refunded < inv.totalMinor,
        takePayment: status !== 'VOID' && balance > 0,
      },
    });
  };
  const putInvoice = (inv: InvoiceDetail) => {
    const next = refreshInvoice(inv);
    w.invoices = w.invoices.some((x) => x.id === next.id) ? w.invoices.map((x) => (x.id === next.id ? next : x)) : [next, ...w.invoices];
    return next;
  };
  const listItem = (i: InvoiceDetail) => {
    const { billTo: _b, note: _n, pricesIncludeTax: _p, lines: _l, totals: _t, depositsAppliedMinor: _d, creditedMinor: _c, refundedMinor: _r, orderDiscountReason: _o, unpaidReason: _u, session: _s, payments: _pay, depositsApplied: _da, refunds: _rf, stockEffects: _se, emails: _e, void: _v, actions: _a, version: _ver, ...rest } = i;
    return { ...rest, tickets: i.tickets.map((t) => ({ id: t.id, numberLabel: t.numberLabel })) };
  };

  const checkout = (body: CheckoutInput): { status: number; body: unknown } => {
    const s = openSessionOf(body.sessionId);
    if (!s) return { status: 409, body: apiError(409, 'REGISTER_SESSION_CLOSED', 'Front counter was just closed. Open it again to continue.') };
    // fix/s5-review: ticketItemsVersions is required for every ticket of the sale.
    if ((body.ticketIds ?? []).some((id) => body.ticketItemsVersions?.[id] === undefined))
      return { status: 400, body: apiError(400, 'VALIDATION_FAILED', 'ticketItemsVersions is required for each ticket') };
    const p = preview({ ticketIds: body.ticketIds, lines: body.lines, orderDiscount: body.orderDiscount, customerId: body.customerId });
    if (p.problems.length) return { status: 409, body: apiError(409, p.problems[0]!.code, p.problems[0]!.message) };
    if (p.expectedTotalMinor !== body.expectedTotalMinor) return { status: 409, body: { ...apiError(409, 'TOTALS_CHANGED', 'Prices changed. Check the new total.'), details: { preview: p } } };
    const tenders = body.tenders ?? [];
    const paid = tenders.reduce((n, t) => n + t.amountMinor, 0);
    if (paid < p.totals.amountToPayMinor && !body.leaveBalance)
      return { status: 409, body: apiError(409, 'BALANCE_DUE_NOT_ALLOWED', `£${((p.totals.amountToPayMinor - paid) / 100).toFixed(2)} still to pay. Take the rest or ask a manager.`) };
    // fix/s5-api-gaps: Mark as collected takes the pickup signature inline (REQUIRED → 400 without one).
    const collecting = body.collect?.ticketIds ?? [];
    if (body.collect?.pickupSignature && !collecting.length) return { status: 400, body: apiError(400, 'VALIDATION_FAILED', 'A pickup signature is captured when collecting') };
    if (collecting.length && api!.s3.quoteSettings.pickupSignature === 'REQUIRED' && !body.collect?.pickupSignature)
      return { status: 400, body: apiError(400, 'SIGNATURE_REQUIRED', 'The customer must sign first.') };
    const id = `inv_${++w.seq}`;
    const number = w.settings.nextInvoiceNumber;
    w.settings = { ...w.settings, nextInvoiceNumber: number + 1 };
    const cust = customer(body.customerId ?? p.tickets[0]?.customerId);
    const pays = tenders.map((t) => payment(s, t, 'SALE', { invoiceId: id }));
    const returns = (body.depositReturn ?? []).map((t) => payment(s, t, 'DEPOSIT_RETURN', { invoiceId: id }));
    const applied = p.tickets.flatMap((t) => depositsOf(t.id));
    for (const d of applied) w.payments = w.payments.map((x) => (x.id === d.id ? { ...x, invoiceId: id } : x));
    const collected = body.collect?.ticketIds ?? [];
    for (const tid of collected) {
      const t = ticket(tid)!;
      api!.tickets = api!.tickets.map((x) => (x.id === tid ? { ...t, status: { ...t.status, id: ST.collected, name: 'Collected', category: 'CLOSED', systemRole: 'COLLECTED' } as never, closedAt: now() } : x));
    }
    const inv = putInvoice({
      id,
      number,
      numberDisplay: formatDocumentNumber(w.settings.invoicePrefix, number),
      issuedAt: now(),
      businessDate: TODAY(),
      billToName: cust?.displayName ?? null,
      customerId: cust?.id ?? null,
      currency: 'GBP',
      totalMinor: p.totals.totalMinor,
      paidMinor: 0,
      balanceDueMinor: 0,
      status: 'UNPAID',
      register: { id: s.registerId, name: regName(s) },
      createdByName: FIRST,
      billTo: { name: cust?.displayName ?? null, address: null, email: cust?.email ?? null, buyerTaxId: body.buyerTaxId ?? null, customerId: cust?.id ?? null, walkIn: !cust, customerErased: false },
      note: body.note ?? null,
      pricesIncludeTax: true,
      tickets: p.tickets.map((t) => ({ id: t.id, numberLabel: t.numberLabel, deviceLabel: t.deviceLabel, collectedAt: collected.includes(t.id) ? now() : null })),
      lines: p.lines.map(({ key: _k, parentKey: _p, stock: _s, ...l }, i) => ({ ...l, id: `inl_${id}_${i}`, position: i, parentLineId: null, warrantyEndsOn: null, warranty: { status: 'NONE', daysLeft: null }, warrantyClaim: false, technicianUserId: null, refundedQuantity: 0, refundedMinor: 0 })),
      totals: (({ amountToPayMinor: _a, depositReturnMinor: _d, ...t }) => t)(p.totals),
      depositsAppliedMinor: p.totals.depositsAppliedMinor,
      creditedMinor: 0,
      refundedMinor: 0,
      orderDiscountReason: body.orderDiscount?.reason?.code ?? null,
      unpaidReason: body.leaveBalance?.reason ?? null,
      session: { id: s.id, number: s.number, status: 'OPEN' },
      payments: [...pays, ...returns],
      depositsApplied: applied.filter((d) => d.kind === 'DEPOSIT').map(depositSummary),
      refunds: [],
      stockEffects: p.lines.filter((l) => l.productId).map((l) => ({ productId: l.productId!, name: l.description, quantity: -l.quantity, kind: 'SALE' as const, creditNote: null })),
      emails: body.email?.send ? [{ messageId: `msg_${++w.seq}`, toMasked: 'a•••@example.com', status: 'QUEUED', at: now() }] : [],
      void: null,
      actions: { void: { allowed: true, reason: null, until: null, creatorName: FIRST }, refund: false, takePayment: false },
      version: 1,
    } as never);
    return {
      status: 201,
      body: CheckoutResponse.parse({
        invoice: inv,
        changeMinor: pays.reduce((n, x) => n + (x.changeMinor ?? 0), 0),
        cashRoundingMinor: 0,
        collectedTicketIds: collected,
        emailQueued: !!body.email?.send,
        print: w.settings.afterCheckoutPrint,
      }),
    };
  };

  const printLog = (route: Route, req: Request, kind: string) => {
    const body = SalesPrintLogInput.parse(record(req));
    void body;
    const k = `${kind}:${idAt(req)}`;
    w.prints[k] = (w.prints[k] ?? 0) + 1;
    return json(route, 201, { copy: w.prints[k] });
  };
  const printBase = (title: string, paper: string, key: string) => ({
    generatedAt: now(),
    shop: { name: SHOP.name, country: 'GB', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London', logo: null, addressLines: ['12 High Street', 'London N1 1AA'], phone: '020 7123 4567', vatNumber: 'GB123456789', ntn: null, strn: null },
    settings: { paperSize: 'A4', receiptFooter: 'Thank you for choosing Fix It Phones.', refundPolicyText: w.settings.refundPolicyText, showQrCode: false },
    paper,
    title,
    copy: (w.prints[key] ?? 0) > 0,
    cashierFirstName: FIRST,
    registerName: 'Front counter',
  });
  const printTender = (p: PaymentDto) => ({ kind: p.kind, method: p.method, label: p.methodLabel, cardLast4: p.cardLast4, reference: p.reference, amountMinor: p.amountMinor, tenderedMinor: p.tenderedMinor, changeMinor: p.changeMinor, roundingMinor: p.roundingMinor, at: p.createdAt });
  const paperOf = (req: Request) => (new URL(req.url()).searchParams.get('paper') === 'FULL_PAGE' ? 'FULL_PAGE' : 'THERMAL_80');

  const handlers: Record<string, Handler> = {
    'GET /api/shop/sales-settings': (route) => json(route, 200, w.settings),
    'PATCH /api/shop/sales-settings': (route, req) => {
      const body = UpdateSalesSettingsInput.parse(record(req));
      if (body.version !== w.settings.version) return json(route, 409, apiError(409, 'STALE_RECORD', 'Someone else changed these settings.'));
      const { version: _v, otherPaymentMethods, ...rest } = body;
      w.settings = SalesSettings.parse({
        ...w.settings,
        ...rest,
        ...(otherPaymentMethods ? { otherPaymentMethods: otherPaymentMethods.map((m) => ({ id: m.id ?? `pm_${++w.seq}`, label: m.label, active: m.active ?? true, usedCount: w.settings.otherPaymentMethods.find((x) => x.id === m.id)?.usedCount ?? 0 })) } : {}),
        version: w.settings.version + 1,
        updatedAt: now(),
      });
      return json(route, 200, w.settings);
    },
    'GET /api/registers': (route) => json(route, 200, RegisterListResponse.parse({ items: w.registers.map((r) => registerOut(w, r)) })),
    'POST /api/registers': (route, req) => {
      const { name } = record(req) as { name: string };
      const r = register(`reg_${++w.seq}`, name);
      w.registers.push(r);
      return json(route, 201, registerOut(w, r));
    },
    'POST /api/registers/:id/sessions': (route, req) =>
      money(route, req, (b) => {
        const body = OpenRegisterSessionInput.parse(b);
        const id = idAt(req);
        const open = w.sessions.find((s) => s.registerId === id && s.status === 'OPEN');
        if (open) return { status: 409, body: { ...apiError(409, 'REGISTER_SESSION_OPEN', 'Already open'), details: { sessionId: open.id, openedAt: open.openedAt, openedByName: open.openedByName } } };
        const s = openSession(w, id, body.openingFloatMinor, now());
        return { status: 201, body: sessionDto(w, s, perms()) };
      }),
    'GET /api/register-sessions': (route, req) => {
      const sp = new URL(req.url()).searchParams;
      const full = perms().includes('reports.view');
      const items = w.sessions
        .filter((s) => (!sp.get('registerId') || s.registerId === sp.get('registerId')) && (sp.get('mine') !== 'true' || s.status === 'CLOSED'))
        .slice()
        .reverse()
        .map((s) => {
          const reg = w.registers.find((r) => r.id === s.registerId)!;
          const exp = expectedCashOf(w, s);
          return {
            id: s.id,
            register: { id: reg.id, name: reg.name, archived: !!reg.archivedAt },
            number: s.number,
            status: s.status,
            openedAt: s.openedAt,
            openedByName: s.openedByName,
            closedAt: s.closedAt,
            closedByName: s.closedAt ? FIRST : null,
            ...(full ? { expectedCashMinor: exp, overShortMinor: s.countedCashMinor === null ? null : s.countedCashMinor - exp, beyondThreshold: s.countedCashMinor !== null && Math.abs(s.countedCashMinor - exp) > w.settings.cashVarianceNoteThresholdMinor, closeNote: s.closeNote } : {}),
            countedCashMinor: s.countedCashMinor,
            noteCount: s.notes.length,
          };
        });
      return json(route, 200, RegisterSessionListResponse.parse({ items, nextCursor: null }));
    },
    'GET /api/register-sessions/:id': (route, req) => {
      const s = session(idAt(req));
      return s ? json(route, 200, sessionDto(w, s, perms())) : json(route, 404, apiError(404, 'NOT_FOUND', 'Not found'));
    },
    'POST /api/register-sessions/:id/cash-movements': (route, req) =>
      money(route, req, (b) => {
        const body = CreateCashMovementInput.parse(b);
        const s = openSessionOf(idAt(req));
        if (!s) return { status: 409, body: apiError(409, 'REGISTER_SESSION_CLOSED', 'Closed') };
        const exceeds = body.kind === 'PAY_OUT' && body.amountMinor > expectedCashOf(w, s);
        const m = { id: `cm_${++w.seq}`, kind: body.kind, amountMinor: body.amountMinor, reason: body.reason, note: body.note ?? null, createdByName: FIRST, createdAt: now() };
        s.movements.push(m);
        return { status: 201, body: { movement: m, exceedsExpectedCash: exceeds, ...(perms().includes('reports.view') ? { expectedCashMinor: expectedCashOf(w, s) } : {}) } };
      }),
    'POST /api/register-sessions/:id/drawer-check': (route, req) => {
      const { amountMinor } = record(req) as { amountMinor: number };
      const s = session(idAt(req))!;
      return json(route, 200, DrawerCheckResponse.parse({ exceedsExpectedCash: amountMinor > expectedCashOf(w, s), ...(perms().includes('reports.view') ? { expectedCashMinor: expectedCashOf(w, s) } : {}) }));
    },
    'POST /api/register-sessions/:id/close/check': (route, req) => {
      const body = CloseCheckInput.parse(record(req));
      const s = session(idAt(req))!;
      s.attempts.push({ countedMinor: body.countedCashMinor, at: now(), byName: FIRST });
      const exp = expectedCashOf(w, s);
      const card = sessionPayments(w, s).filter((p) => p.method === 'CARD').reduce((n, p) => n + p.amountMinor, 0);
      const over = body.countedCashMinor - exp;
      return json(
        route,
        200,
        CloseCheckResponse.parse({
          expectedCashMinor: exp,
          countedCashMinor: body.countedCashMinor,
          overShortMinor: over,
          noteRequired: Math.abs(over) > w.settings.cashVarianceNoteThresholdMinor,
          thresholdMinor: w.settings.cashVarianceNoteThresholdMinor,
          card: { recordedMinor: card, terminalTotalMinor: body.cardTerminalTotalMinor ?? null, differenceMinor: body.cardTerminalTotalMinor == null ? null : body.cardTerminalTotalMinor - card },
          attempts: s.attempts.length,
          defaultLeftInDrawerMinor: Math.min(body.countedCashMinor, w.settings.defaultOpeningFloatMinor),
        }),
      );
    },
    'POST /api/register-sessions/:id/close': (route, req) =>
      money(route, req, (b) => {
        const body = CloseRegisterSessionInput.parse(b);
        const s = openSessionOf(idAt(req));
        if (!s) return { status: 409, body: apiError(409, 'REGISTER_SESSION_CLOSED', 'Closed') };
        const over = body.countedCashMinor - expectedCashOf(w, s);
        if (Math.abs(over) > w.settings.cashVarianceNoteThresholdMinor && !body.note) return { status: 400, body: apiError(400, 'CASH_VARIANCE_NOTE_REQUIRED', 'Add a note to close.') };
        Object.assign(s, { status: 'CLOSED', closedAt: now(), countedCashMinor: body.countedCashMinor, cardTerminalTotalMinor: body.cardTerminalTotalMinor ?? null, leftInDrawerMinor: body.leftInDrawerMinor, closeNote: body.note ?? null });
        return { status: 200, body: sessionDto(w, s, perms()) };
      }),
    'POST /api/register-sessions/:id/notes': (route, req) => {
      const { body } = record(req) as { body: string };
      session(idAt(req))!.notes.push({ id: `sn_${++w.seq}`, body, createdByName: FIRST, createdAt: now() });
      return json(route, 201, {});
    },
    'GET /api/register-sessions/:id/print-data': (route, req) => {
      const s = session(idAt(req))!;
      // fix/s5-api-gaps: an open session has only the live X-report (?live=1).
      if (s.status === 'OPEN' && new URL(req.url()).searchParams.get('live') !== '1')
        return json(route, 409, apiError(409, 'REGISTER_SESSION_OPEN', 'This session is still open: print its X-report, or close it to print the Z-report.'));
      return json(
        route,
        200,
        SalesPrintData.parse({
          ...printBase(s.status === 'OPEN' ? 'X-report (not closed)' : 'Z-report', paperOf(req), `register_session:${s.id}`),
          document: 'z_report',
          live: s.status === 'OPEN',
          sessionNumber: s.number,
          openedAt: s.openedAt,
          openedByName: s.openedByName,
          closedAt: s.closedAt,
          closedByName: s.closedAt ? FIRST : null,
          cashMovements: s.movements.map((m) => ({ kind: m.kind, amountMinor: m.amountMinor, reasonLabel: m.reason, at: m.createdAt })),
          report: zReport(w, s),
          closeNote: s.closeNote,
        }),
      );
    },
    'POST /api/sales/preview': (route, req) => json(route, 200, preview(SalesPreviewInput.parse(req.postDataJSON()) as SalesPreviewInput)),
    'POST /api/sales/checkout': async (route, req) => {
      const key = req.headers()['idempotency-key'];
      const scope = `/api/sales/checkout|${key}`;
      const known = w.replays.has(scope);
      if (!known && w.dropCheckoutResponses > 0) {
        // The sale is made, but the response never reaches the page.
        record(req);
        const r = checkout(CheckoutInput.parse(req.postDataJSON()) as CheckoutInput);
        if (r.status < 300) w.replays.set(scope, { body: JSON.stringify(req.postDataJSON()), status: r.status, response: r.body });
        w.dropCheckoutResponses -= 1;
        return route.abort('failed');
      }
      return money(route, req, (b) => checkout(CheckoutInput.parse(b) as CheckoutInput));
    },
    'GET /api/invoices': (route, req) => {
      const sp = new URL(req.url()).searchParams;
      const q = (sp.get('q') ?? '').toLowerCase();
      const status = sp.get('status');
      const items = w.invoices
        .map(refreshInvoice)
        .filter(
          (i) =>
            (!q || `${i.numberDisplay} ${i.billToName ?? ''} ${i.tickets.map((t) => t.numberLabel).join(' ')}`.toLowerCase().includes(q)) &&
            (!status ||
              (status === 'balance_due' ? i.balanceDueMinor > 0 : status === 'paid' ? i.status === 'PAID' : status === 'void' ? i.status === 'VOID' : i.status === 'REFUNDED' || i.status === 'PARTIALLY_REFUNDED')),
        );
      return json(route, 200, InvoiceListResponse.parse({ items: items.map(listItem), nextCursor: null, owedTotalMinor: status === 'balance_due' ? items.reduce((n, i) => n + i.balanceDueMinor, 0) : null }));
    },
    'GET /api/invoices/lookup': (route, req) => {
      const n = (new URL(req.url()).searchParams.get('number') ?? '').trim().toUpperCase();
      const inv = w.invoices.find((i) => i.numberDisplay === n);
      const cn = w.refunds.find((r) => r.numberDisplay === n);
      if (inv) return json(route, 200, DocumentLookupResponse.parse({ kind: 'invoice', id: inv.id, numberDisplay: inv.numberDisplay }));
      if (cn) return json(route, 200, DocumentLookupResponse.parse({ kind: 'credit_note', id: cn.id, numberDisplay: cn.numberDisplay! }));
      return json(route, 404, apiError(404, 'NOT_FOUND', 'Not found'));
    },
    'GET /api/invoices/:id': (route, req) => {
      const inv = w.invoices.find((i) => i.id === idAt(req));
      return inv ? json(route, 200, refreshInvoice(inv)) : json(route, 404, apiError(404, 'NOT_FOUND', 'Not found'));
    },
    'POST /api/invoices/:id/void': (route, req) =>
      money(route, req, (b) => {
        const body = VoidInvoiceInput.parse(b);
        const inv = refreshInvoice(w.invoices.find((i) => i.id === idAt(req))!);
        if (!inv.actions.void.allowed) return { status: 409, body: { ...apiError(409, 'VOID_NOT_ALLOWED', "This sale can't be voided"), details: { reason: inv.actions.void.reason } } };
        for (const t of inv.tickets) {
          const tk = ticket(t.id);
          if (tk?.status.category === 'CLOSED') api!.tickets = api!.tickets.map((x) => (x.id === t.id ? { ...tk, status: { ...tk.status, id: ST.ready, name: 'Ready for pickup', category: 'READY', systemRole: null } as never, closedAt: null } : x));
        }
        const next = putInvoice({ ...inv, status: 'VOID', payments: inv.payments.map((p) => ({ ...p, voided: true })), void: { at: now(), byName: FIRST, reason: body.reason, note: body.note ?? null } });
        return { status: 200, body: next };
      }),
    'POST /api/invoices/:id/payments': (route, req) =>
      money(route, req, (b) => {
        const body = TakeInvoicePaymentInput.parse(b);
        const s = openSessionOf(body.sessionId);
        if (!s) return { status: 409, body: apiError(409, 'REGISTER_SESSION_REQUIRED', 'Open the register to take payment.') };
        const inv = refreshInvoice(w.invoices.find((i) => i.id === idAt(req))!);
        const nonCash = body.tenders.filter((t) => t.method !== 'CASH').reduce((n, t) => n + t.amountMinor, 0);
        if (nonCash > inv.balanceDueMinor) return { status: 409, body: { ...apiError(409, 'PAYMENT_EXCEEDS_BALANCE', 'Too much'), details: { balanceDueMinor: inv.balanceDueMinor } } };
        const pays = body.tenders.map((t) => payment(s, t, 'SALE', { invoiceId: inv.id }));
        const next = putInvoice({ ...inv, payments: [...inv.payments, ...pays] });
        return { status: 201, body: InvoicePaymentResponse.parse({ payments: pays, changeMinor: pays.reduce((n, p) => n + (p.changeMinor ?? 0), 0), invoice: next, emailQueued: false }) };
      }),
    'GET /api/invoices/:id/refundable': (route, req) => {
      const inv = refreshInvoice(w.invoices.find((i) => i.id === idAt(req))!);
      return json(
        route,
        200,
        RefundableResponse.parse({
          invoiceId: inv.id,
          numberDisplay: inv.numberDisplay,
          issuedAt: inv.issuedAt,
          daysSinceSale: 0,
          version: inv.version,
          lines: inv.lines.map((l) => {
            const remainingQty = l.quantity - l.refundedQuantity;
            return {
              invoiceLineId: l.id,
              description: l.description,
              ticketNumberLabel: inv.tickets.find((t) => t.id === l.ticketId)?.numberLabel ?? null,
              quantity: l.quantity,
              refundedQuantity: l.refundedQuantity,
              remainingQty,
              totalMinor: l.totalMinor,
              remainingAmountMinor: l.totalMinor - l.refundedMinor,
              taxRateName: l.taxRateName,
              rateMilliPct: l.rateMilliPct,
              isTracked: !!l.productId,
              isTicketPart: !!l.ticketId && l.kind === 'PART',
              restockDefault: !!l.productId && !l.ticketId,
            };
          }),
          originalTenders: inv.payments
            .filter((p) => p.kind === 'SALE' && !p.voided)
            .reverse()
            .map((p) => ({ paymentId: p.id, method: p.method, otherMethodId: p.otherMethodId, label: p.methodLabel, cardLast4: p.cardLast4, refundableMinor: p.amountMinor, isDeposit: false, at: p.createdAt })),
          maxPayOutMinor: inv.paidMinor - inv.refundedMinor,
          balanceDueMinor: inv.balanceDueMinor,
        }),
      );
    },
    'POST /api/invoices/:id/refunds': (route, req) =>
      money(route, req, (b) => {
        const body = CreateRefundInput.parse(b);
        const s = openSessionOf(body.sessionId);
        if (!s) return { status: 409, body: apiError(409, 'REGISTER_SESSION_REQUIRED', 'Open the register to take payment.') };
        const inv = refreshInvoice(w.invoices.find((i) => i.id === idAt(req))!);
        if (body.version !== inv.version) return { status: 409, body: apiError(409, 'STALE_RECORD', 'Someone refunded part of this invoice.') };
        const id = `ref_${++w.seq}`;
        const number = w.settings.nextCreditNoteNumber;
        w.settings = { ...w.settings, nextCreditNoteNumber: number + 1 };
        const lines = body.lines.map((l) => {
          const il = inv.lines.find((x) => x.id === l.invoiceLineId)!;
          const total = l.amountMinor ?? Math.round((il.totalMinor * l.quantity!) / il.quantity);
          const tax = Math.round((total * il.rateMilliPct) / (100_000 + il.rateMilliPct));
          return { id: `rfl_${++w.seq}`, invoiceLineId: il.id, description: il.description, quantity: l.quantity ?? 0, netMinor: total - tax, taxMinor: tax, totalMinor: total, taxRateName: il.taxRateName, rateMilliPct: il.rateMilliPct, restockedQuantity: l.restock ? (l.quantity ?? 0) : 0 };
        });
        const total = lines.reduce((n, l) => n + l.totalMinor, 0);
        const reduced = Math.min(total, inv.balanceDueMinor);
        const pays = body.tenders.map((t) => payment(s, t, 'REFUND', { invoiceId: inv.id, refundId: id }));
        const r = RefundDetail.parse({
          id,
          kind: 'INVOICE',
          number,
          numberDisplay: formatDocumentNumber(w.settings.creditNotePrefix, number),
          invoice: { id: inv.id, numberDisplay: inv.numberDisplay, issuedAt: inv.issuedAt },
          ticket: null,
          billTo: inv.billTo,
          reason: body.reason,
          note: body.note ?? null,
          currency: 'GBP',
          netMinor: lines.reduce((n, l) => n + l.netMinor, 0),
          taxMinor: lines.reduce((n, l) => n + l.taxMinor, 0),
          totalMinor: total,
          taxLines: [{ name: 'VAT', rateMilliPct: 20000, netMinor: lines.reduce((n, l) => n + l.netMinor, 0), taxMinor: lines.reduce((n, l) => n + l.taxMinor, 0) }],
          paidOutMinor: total - reduced,
          balanceReducedMinor: reduced,
          lines,
          payments: pays,
          session: { id: s.id, number: s.number, registerName: regName(s) },
          businessDate: TODAY(),
          createdByName: FIRST,
          createdAt: now(),
        });
        w.refunds.push(r);
        putInvoice({
          ...inv,
          version: inv.version + 1,
          payments: [...inv.payments, ...pays],
          lines: inv.lines.map((l) => {
            const rl = lines.find((x) => x.invoiceLineId === l.id);
            return rl ? { ...l, refundedQuantity: l.refundedQuantity + rl.quantity, refundedMinor: l.refundedMinor + rl.totalMinor } : l;
          }),
        });
        return { status: 201, body: r };
      }),
    'GET /api/refunds/:id': (route, req) => {
      const r = w.refunds.find((x) => x.id === idAt(req));
      return r ? json(route, 200, r) : json(route, 404, apiError(404, 'NOT_FOUND', 'Not found'));
    },
    'POST /api/invoices/:id/print-log': (route, req) => printLog(route, req, 'invoice'),
    'POST /api/refunds/:id/print-log': (route, req) => printLog(route, req, 'credit_note'),
    'POST /api/payments/:id/print-log': (route, req) => printLog(route, req, 'payment'),
    'POST /api/register-sessions/:id/print-log': (route, req) => {
      const s = session(idAt(req))!;
      if (s.status !== 'CLOSED') return json(route, 201, { copy: 1 });
      return printLog(route, req, 'register_session');
    },
    'POST /api/invoices/:id/email': (route) => json(route, 202, { messageId: `msg_${++w.seq}`, toMasked: 'a•••@example.com' }),
    'POST /api/refunds/:id/email': (route) => json(route, 202, { messageId: `msg_${++w.seq}`, toMasked: 'a•••@example.com' }),
    'POST /api/payments/:id/email': (route) => json(route, 202, { messageId: `msg_${++w.seq}`, toMasked: 'a•••@example.com' }),
    'GET /api/invoices/:id/print-data': (route, req) => {
      const inv = refreshInvoice(w.invoices.find((i) => i.id === idAt(req))!);
      const paper = paperOf(req);
      return json(
        route,
        200,
        SalesPrintData.parse({
          ...printBase(paper === 'FULL_PAGE' ? 'VAT invoice' : 'VAT receipt', paper, `invoice:${inv.id}`),
          document: 'invoice',
          numberDisplay: inv.numberDisplay,
          barcodeValue: inv.numberDisplay,
          issuedAt: inv.issuedAt,
          billTo: { name: inv.billTo.name, address: inv.billTo.address, buyerTaxId: inv.billTo.buyerTaxId, buyerTaxIdLabel: 'VAT number', walkIn: inv.billTo.walkIn },
          tickets: inv.tickets.map((t) => ({ numberLabel: t.numberLabel, deviceLabel: t.deviceLabel, identifierLast4: null })),
          lines: inv.lines.map((l) => ({ kind: l.kind, description: l.description, sku: l.sku, ticketNumberLabel: null, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, discountMinor: l.discountMinor, netMinor: l.netMinor, taxMinor: l.taxMinor, totalMinor: l.totalMinor, rateMilliPct: l.rateMilliPct, taxCode: l.rateMilliPct ? 'A' : 'B', warrantyDays: l.warrantyDays, warrantyEndsOn: l.warrantyEndsOn, isIncludedPart: false })),
          taxCodes: [{ code: 'A', name: 'VAT', rateMilliPct: 20000, taxClass: 'GOODS', netMinor: inv.totals.subtotalMinor, taxMinor: inv.totals.taxTotalMinor }],
          totals: { pricesIncludeTax: true, grossSubtotalMinor: inv.totals.grossSubtotalMinor, discountTotalMinor: inv.totals.discountTotalMinor, orderDiscountMinor: inv.totals.orderDiscountMinor, orderDiscountPercentBp: inv.totals.orderDiscountPercentBp, subtotalMinor: inv.totals.subtotalMinor, taxLines: inv.totals.taxLines, taxTotalMinor: inv.totals.taxTotalMinor, totalMinor: inv.totals.totalMinor },
          tenders: inv.payments.map(printTender),
          depositsAppliedMinor: inv.depositsAppliedMinor,
          paidMinor: inv.paidMinor,
          balanceDueMinor: inv.balanceDueMinor,
          note: inv.note,
          qrUrl: null,
          void: inv.void ? { at: inv.void.at, reason: inv.void.reason } : null,
        }),
      );
    },
    'GET /api/refunds/:id/print-data': (route, req) => {
      const r = w.refunds.find((x) => x.id === idAt(req))!;
      return json(
        route,
        200,
        SalesPrintData.parse({
          ...printBase(paperOf(req) === 'FULL_PAGE' && r.numberDisplay ? `Credit note ${r.numberDisplay}` : 'Refund receipt', paperOf(req), `credit_note:${r.id}`),
          document: 'credit_note',
          kind: r.kind,
          numberDisplay: r.numberDisplay,
          barcodeValue: r.numberDisplay,
          issuedAt: r.createdAt,
          invoice: r.invoice ? { numberDisplay: r.invoice.numberDisplay, businessDate: TODAY() } : null,
          billTo: { name: r.billTo.name, address: null, buyerTaxId: null, buyerTaxIdLabel: 'VAT number', walkIn: r.billTo.walkIn },
          lines: r.lines.map((l) => ({ description: l.description, quantity: l.quantity, netMinor: l.netMinor, taxMinor: l.taxMinor, totalMinor: l.totalMinor, rateMilliPct: l.rateMilliPct, taxCode: 'A' })),
          taxCodes: [{ code: 'A', name: 'VAT', rateMilliPct: 20000, taxClass: 'GOODS', netMinor: r.netMinor, taxMinor: r.taxMinor }],
          netMinor: r.netMinor,
          taxMinor: r.taxMinor,
          totalMinor: r.totalMinor,
          tenders: r.payments.map(printTender),
          balanceReducedMinor: r.balanceReducedMinor,
          reason: r.reason,
        }),
      );
    },
    'GET /api/payments/:id/print-data': (route, req) => {
      const p = [...w.payments, ...w.invoices.flatMap((i) => i.payments)].find((x) => x.id === idAt(req))!;
      const t = p.ticketId ? ticket(p.ticketId) : undefined;
      return json(
        route,
        200,
        SalesPrintData.parse({
          ...printBase('Deposit receipt — not a tax invoice', paperOf(req), `payment:${p.id}`),
          document: 'deposit_receipt',
          ticket: { numberLabel: t?.numberLabel ?? '', deviceLabel: t ? deviceLabel(t.device) : '' },
          customerName: t?.customer.displayName ?? null,
          tender: printTender(p),
          depositsToDateMinor: p.ticketId ? depositsOf(p.ticketId).reduce((n, x) => n + x.amountMinor, 0) : p.amountMinor,
          quoteTotalMinor: null,
        }),
      );
    },
    'POST /api/tickets/:id/deposits': (route, req) =>
      money(route, req, (b) => {
        const body = TakeDepositInput.parse(b);
        const s = openSessionOf(body.sessionId);
        if (!s) return { status: 409, body: apiError(409, 'REGISTER_SESSION_REQUIRED', 'Open the register to take payment.') };
        const t = ticket(idAt(req))!;
        const sum = paymentSummary(t);
        if (body.tender.amountMinor > sum.maxDepositMinor) return { status: 400, body: { ...apiError(400, 'DEPOSIT_EXCEEDS_QUOTE', 'Too much'), details: { maxMinor: sum.maxDepositMinor } } };
        const p = payment(s, body.tender, 'DEPOSIT', { ticketId: t.id });
        w.payments.push(p);
        const after = paymentSummary(t);
        return { status: 201, body: DepositResponse.parse({ payment: p, changeMinor: p.changeMinor ?? 0, depositNetMinor: after.depositNetMinor, ticketPaymentState: after.state, emailQueued: false }) };
      }),
    'POST /api/tickets/:id/deposits/refund': (route, req) =>
      money(route, req, (b) => {
        const body = DepositRefundInput.parse(b);
        const s = openSessionOf(body.sessionId)!;
        const t = ticket(idAt(req))!;
        const id = `ref_${++w.seq}`;
        const pays = body.tenders.map((x) => payment(s, x, 'DEPOSIT_RETURN', { ticketId: t.id, refundId: id }));
        w.payments.push(...pays);
        const total = body.tenders.reduce((n, x) => n + x.amountMinor, 0);
        const r = RefundDetail.parse({
          id,
          kind: 'DEPOSIT',
          number: null,
          numberDisplay: null,
          invoice: null,
          ticket: { id: t.id, numberLabel: t.numberLabel },
          billTo: { name: t.customer.displayName, address: null, email: t.customer.email, buyerTaxId: null, customerId: t.customer.id, walkIn: false, customerErased: false },
          reason: body.reason ?? 'CHANGED_MIND',
          note: body.note ?? null,
          currency: 'GBP',
          netMinor: total,
          taxMinor: 0,
          totalMinor: total,
          taxLines: [],
          paidOutMinor: total,
          balanceReducedMinor: 0,
          lines: [],
          payments: pays,
          session: { id: s.id, number: s.number, registerName: regName(s) },
          businessDate: TODAY(),
          createdByName: FIRST,
          createdAt: now(),
        });
        w.refunds.push(r);
        return { status: 201, body: r };
      }),
    'GET /api/tickets/:id': (route, req) => {
      const t = ticket(idAt(req));
      if (!t) return json(route, 404, apiError(404, 'NOT_FOUND', 'Not found'));
      return json(route, 200, TicketDetail.parse({ ...withSprint3(api!.s3, t), payment: paymentSummary(t) }));
    },
    'GET /api/customers/:id/invoices': (route, req) => {
      const id = idAt(req);
      const invs = w.invoices.map(refreshInvoice).filter((i) => i.customerId === id);
      return json(
        route,
        200,
        CustomerInvoicesResponse.parse({
          items: invs.map((i) => ({ kind: 'INVOICE', id: i.id, at: i.issuedAt, label: i.numberDisplay, tickets: i.tickets.map((t) => ({ id: t.id, numberLabel: t.numberLabel })), totalMinor: i.totalMinor, balanceDueMinor: i.balanceDueMinor, status: i.status })),
          nextCursor: null,
          owedMinor: invs.reduce((n, i) => n + i.balanceDueMinor, 0),
          paidThisYearMinor: invs.reduce((n, i) => n + i.paidMinor, 0),
          invoiceCount: invs.length,
        }),
      );
    },
    'GET /api/devices/:id/warranty': (route, req) => json(route, 200, { items: w.deviceWarranty[idAt(req)] ?? [] }),
  };

  // Collect with money owed (§8.4): the Sprint 2 status route gains `unpaid` (Idempotency-Key required when sent).
  const intercept: NonNullable<Sprint4Api['intercept']> = {
    'POST /api/tickets/:id/status': (route, req, next) => {
      const body = req.postDataJSON() as { statusId: string; unpaid?: unknown; pickupSignature?: unknown };
      const t = ticket(idAt(req));
      const to = api!.statuses.find((s) => s.id === body.statusId);
      if (!t || to?.systemRole !== 'COLLECTED') return next();
      const sum = paymentSummary(t);
      const owed = sum.invoice && sum.invoice.status !== 'VOID' ? sum.invoice.balanceDueMinor : Math.max(0, (sum.quoteTotalMinor ?? 0) - sum.depositNetMinor);
      if (!body.unpaid) {
        if (owed > 0) return json(route, 409, { ...apiError(409, 'BALANCE_DUE', `${t.numberLabel} has money to pay.`), details: { balanceDueMinor: owed } });
        return next();
      }
      if (api!.s3.quoteSettings.pickupSignature === 'REQUIRED' && !body.pickupSignature) {
        return json(route, 400, apiError(400, 'SIGNATURE_REQUIRED', 'The customer must sign first.'));
      }
      return money(route, req, (b) => {
        CollectUnpaidInput.parse((b as { unpaid: unknown }).unpaid);
        const next2 = { ...t, status: { ...t.status, id: ST.collected, name: 'Collected', category: 'CLOSED', systemRole: 'COLLECTED' } as never, closedAt: now() };
        api!.tickets = api!.tickets.map((x) => (x.id === t.id ? next2 : x));
        return { status: 200, body: withSprint3(api!.s3, next2) };
      });
    },
  };

  const s4api = await mockSprint4(page, { me: options.me, world: options.s4, handlers: { ...handlers, ...options.handlers } });
  api = s4api;
  s4api.intercept = intercept;
  // Dashboard and global search gain their Sprint 5 parts (on top of the Sprint 2 responses).
  s4api.decorate = {
    'GET /api/dashboard': (body) => {
      const invs = w.invoices.map(refreshInvoice);
      const owed = invs.filter((i) => i.balanceDueMinor > 0);
      const ready = api!.tickets.filter((t) => t.status.category === 'READY');
      const paidReady = ready.filter((t) => invoiceOf(t.id)?.status === 'PAID').length;
      return DashboardSummary.parse({
        ...(body as object),
        sales: {
          registers: w.registers.filter((r) => !r.archivedAt).map((r) => {
            const o = w.sessions.find((s) => s.registerId === r.id && s.status === 'OPEN');
            return { id: r.id, name: r.name, status: o ? 'OPEN' : 'CLOSED', openedAt: o?.openedAt ?? null, openedByName: o?.openedByName ?? null, isStale: false };
          }),
          balanceDue: { count: owed.length, totalMinor: owed.reduce((n, i) => n + i.balanceDueMinor, 0) },
          ...(perms().includes('reports.view') ? { salesToday: { netMinor: invs.filter((i) => i.status !== 'VOID').reduce((n, i) => n + i.totalMinor, 0), count: invs.length, refundsMinor: w.refunds.reduce((n, r) => n + r.totalMinor, 0) } } : {}),
          ready: { paid: paidReady, toPay: ready.length - paidReady },
        },
      });
    },
    'GET /api/search': (body, req) => {
      const q = (new URL(req.url()).searchParams.get('q') ?? '').trim().toUpperCase();
      if (!q || !perms().includes('pos.sell')) return body;
      const invs = w.invoices.map(refreshInvoice).filter((i) => i.numberDisplay.includes(q) || (i.billToName ?? '').toUpperCase().includes(q));
      const exact = invs.find((i) => i.numberDisplay === q);
      const cn = w.refunds.find((r) => r.numberDisplay === q);
      const b = body as GlobalSearchResponse;
      return GlobalSearchResponse.parse({
        ...b,
        invoices: invs.slice(0, 5).map((i) => ({ id: i.id, kind: 'invoice', numberDisplay: i.numberDisplay, billToName: i.billToName, totalMinor: i.totalMinor, currency: 'GBP', status: i.status, isExactMatch: i.id === exact?.id })),
        exactMatch: exact ? { kind: 'invoice', invoiceId: exact.id } : cn ? { kind: 'credit_note', refundId: cn.id } : b.exactMatch,
      });
    },
  };
  const openId = () => w.sessions.find((x) => x.status === 'OPEN')!.id;
  const seedSale: Sprint5Api['seedSale'] = (sale) => {
    const p = preview({ ticketIds: sale.ticketIds ?? [], lines: sale.lines ?? [], customerId: sale.customerId ?? null });
    const r = checkout(
      CheckoutInput.parse({ sessionId: openId(), ticketIds: [], lines: [], customerId: null, expectedTotalMinor: p.expectedTotalMinor, ticketItemsVersions: p.ticketItemsVersions, email: { send: false, to: null }, ...sale }) as CheckoutInput,
    );
    if (r.status >= 300) throw new Error(`seedSale: ${JSON.stringify(r.body)}`);
    return (r.body as CheckoutResponse).invoice;
  };
  const seedDeposit: Sprint5Api['seedDeposit'] = (ticketId, tender) => {
    const p = payment(session(openId())!, tender, 'DEPOSIT', { ticketId });
    w.payments.push(p);
    return p;
  };
  return Object.assign(s4api, { s5: w, seedSale, seedDeposit });
}
