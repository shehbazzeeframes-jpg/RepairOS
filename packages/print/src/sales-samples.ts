import type { CreditNotePrintData, DepositReceiptPrintData, InvoicePrintData, PaymentReceiptPrintData, SalesPrintData, ZReportPrintData } from '@repairos/contracts';
import type { ReceiptPaper } from './types';

/**
 * Fictional Sprint 5 print models (US / GB / PK) for the snapshot tests and `pnpm samples`. Titles and tax codes are
 * what the API would compute (`invoiceTitle`, `assignTaxCodes`). Names and numbers are made up.
 */

type Shop = InvoicePrintData['shop'];
const shops: Record<'US' | 'GB' | 'PK', Shop> = {
  US: {
    name: 'Lone Star Device Repair', country: 'US', currency: 'USD', locale: 'en-US', timezone: 'America/Chicago', logo: null,
    addressLines: ['2401 S Lamar Blvd, Suite 104', 'Austin, TX 78704'], phone: '(512) 555-0147', vatNumber: null, ntn: null, strn: null,
  },
  GB: {
    name: 'Camden Phone Clinic', country: 'GB', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London', logo: null,
    addressLines: ['112 Camden High St', 'London NW1 0LU'], phone: '020 7946 0321', vatNumber: 'GB123 4567 89', ntn: null, strn: null,
  },
  PK: {
    name: 'Hafeez Mobile Lab', country: 'PK', currency: 'PKR', locale: 'en-PK', timezone: 'Asia/Karachi', logo: null,
    addressLines: ['Shop 14, Hafeez Centre', 'Gulberg III, Lahore'], phone: '0300 1234567', vatNumber: null, ntn: '1234567-8', strn: '32-77-8761-234-56',
  },
};
const settings = (paperSize: 'A4' | 'LETTER') => ({ paperSize, receiptFooter: 'Thank you for your business!', refundPolicyText: 'Returns within 30 days with this receipt. This does not affect your statutory rights.', showQrCode: true });

const usInvoice: InvoicePrintData = {
  document: 'invoice', generatedAt: '2026-12-23T18:05:00Z', shop: shops.US, settings: settings('LETTER'), paper: 'FULL_PAGE', title: 'Invoice', copy: false,
  cashierFirstName: 'Maria', registerName: 'Main register', numberDisplay: 'INV-00042', barcodeValue: 'INV-00042', issuedAt: '2026-12-23T18:04:00Z',
  billTo: { name: 'Jordan Ellis', address: '88 Barton Springs Rd\nAustin, TX 78704', buyerTaxId: null, buyerTaxIdLabel: 'Buyer EIN', walkIn: false },
  tickets: [{ numberLabel: 'T-1042', deviceLabel: 'Apple iPhone 14 Pro', identifierLast4: '…3781' }],
  lines: [
    { kind: 'SERVICE', description: 'Screen replacement (labour)', sku: null, ticketNumberLabel: 'T-1042', quantity: 1, unitPriceMinor: 8000, discountMinor: 0, netMinor: 8000, taxMinor: 0, totalMinor: 8000, rateMilliPct: 0, taxCode: 'N', warrantyDays: 90, warrantyEndsOn: '2027-03-23', isIncludedPart: false },
    { kind: 'PART', description: 'iPhone 14 Pro OLED screen', sku: 'SCR-14P', ticketNumberLabel: 'T-1042', quantity: 1, unitPriceMinor: 19900, discountMinor: 1000, netMinor: 18900, taxMinor: 1560, totalMinor: 20460, rateMilliPct: 8250, taxCode: 'T', warrantyDays: 180, warrantyEndsOn: '2027-06-21', isIncludedPart: false },
    { kind: 'ACCESSORY', description: 'Tempered glass protector', sku: 'TG-14P', ticketNumberLabel: null, quantity: 2, unitPriceMinor: 1299, discountMinor: 0, netMinor: 2598, taxMinor: 214, totalMinor: 2812, rateMilliPct: 8250, taxCode: 'T', warrantyDays: null, warrantyEndsOn: null, isIncludedPart: false },
  ],
  taxCodes: [
    { code: 'T', name: 'Sales tax', rateMilliPct: 8250, taxClass: 'GOODS', netMinor: 21498, taxMinor: 1774 },
    { code: 'N', name: 'No tax on labour', rateMilliPct: 0, taxClass: 'SERVICES', netMinor: 8000, taxMinor: 0 },
  ],
  totals: { pricesIncludeTax: false, grossSubtotalMinor: 30498, discountTotalMinor: 1000, orderDiscountMinor: 0, orderDiscountPercentBp: null, subtotalMinor: 29498, taxLines: [{ name: 'Sales tax', rateMilliPct: 8250, netMinor: 21498, taxMinor: 1774 }], taxTotalMinor: 1774, totalMinor: 31272 },
  tenders: [
    { kind: 'DEPOSIT', method: 'CASH', label: 'Cash', cardLast4: null, reference: null, amountMinor: 5000, tenderedMinor: 5000, changeMinor: 0, roundingMinor: 0, at: '2026-12-20T16:00:00Z' },
    { kind: 'SALE', method: 'CARD', label: 'Card', cardLast4: '4242', reference: '0391', amountMinor: 20000, tenderedMinor: null, changeMinor: null, roundingMinor: 0, at: '2026-12-23T18:04:00Z' },
    { kind: 'SALE', method: 'CASH', label: 'Cash', cardLast4: null, reference: null, amountMinor: 6272, tenderedMinor: 7000, changeMinor: 728, roundingMinor: 0, at: '2026-12-23T18:04:00Z' },
  ],
  depositsAppliedMinor: 5000, paidMinor: 26272, balanceDueMinor: 0, note: null, qrUrl: 'https://app.repairos.example/s/k7Qm2xLw9PzR4tVb8NcYdE', void: null,
};

const gbInvoice: InvoicePrintData = {
  ...usInvoice, shop: shops.GB, settings: settings('A4'), title: 'VAT invoice', cashierFirstName: 'Sara', numberDisplay: 'INV-00107', barcodeValue: 'INV-00107',
  billTo: { name: 'Priya Shah Ltd', address: '4 Pratt St\nLondon NW1 0AE', buyerTaxId: 'GB987 6543 21', buyerTaxIdLabel: 'Buyer VAT number', walkIn: false },
  tickets: [{ numberLabel: 'T-2210', deviceLabel: 'Samsung Galaxy S23', identifierLast4: '…9930' }],
  lines: [
    { kind: 'SERVICE', description: 'Charging port repair', sku: null, ticketNumberLabel: 'T-2210', quantity: 1, unitPriceMinor: 6900, discountMinor: 0, netMinor: 5750, taxMinor: 1150, totalMinor: 6900, rateMilliPct: 20000, taxCode: 'A', warrantyDays: 90, warrantyEndsOn: '2027-03-23', isIncludedPart: false },
    { kind: 'ACCESSORY', description: 'USB-C cable 2 m', sku: 'CAB-C2', ticketNumberLabel: null, quantity: 2, unitPriceMinor: 1299, discountMinor: 200, netMinor: 1998, taxMinor: 400, totalMinor: 2398, rateMilliPct: 20000, taxCode: 'A', warrantyDays: null, warrantyEndsOn: null, isIncludedPart: false },
    { kind: 'CUSTOM', description: 'Data transfer (exempt)', sku: null, ticketNumberLabel: null, quantity: 1, unitPriceMinor: 1500, discountMinor: 0, netMinor: 1500, taxMinor: 0, totalMinor: 1500, rateMilliPct: 0, taxCode: 'B', warrantyDays: null, warrantyEndsOn: null, isIncludedPart: false },
  ],
  taxCodes: [
    { code: 'A', name: 'VAT', rateMilliPct: 20000, taxClass: 'GOODS', netMinor: 7748, taxMinor: 1550 },
    { code: 'B', name: 'Exempt', rateMilliPct: 0, taxClass: 'EXEMPT', netMinor: 1500, taxMinor: 0 },
  ],
  totals: { pricesIncludeTax: true, grossSubtotalMinor: 10998, discountTotalMinor: 200, orderDiscountMinor: 0, orderDiscountPercentBp: null, subtotalMinor: 10798, taxLines: [{ name: 'VAT', rateMilliPct: 20000, netMinor: 7748, taxMinor: 1550 }], taxTotalMinor: 1550, totalMinor: 10798 },
  tenders: [{ kind: 'SALE', method: 'CARD', label: 'Card', cardLast4: '1881', reference: null, amountMinor: 6798, tenderedMinor: null, changeMinor: null, roundingMinor: 0, at: '2026-12-23T12:10:00Z' }],
  depositsAppliedMinor: 0, paidMinor: 6798, balanceDueMinor: 4000, note: 'Business account: pay by bank transfer within 14 days.', qrUrl: null, issuedAt: '2026-12-23T12:10:00Z',
};

const pkInvoice: InvoicePrintData = {
  ...usInvoice, shop: shops.PK, settings: settings('A4'), title: 'Sales tax invoice', cashierFirstName: 'Bilal', numberDisplay: 'INV-00009', barcodeValue: 'INV-00009',
  billTo: { name: null, address: null, buyerTaxId: null, buyerTaxIdLabel: 'Buyer NTN / CNIC', walkIn: true }, tickets: [],
  lines: [
    { kind: 'SERVICE', description: 'Software flashing', sku: null, ticketNumberLabel: null, quantity: 1, unitPriceMinor: 250000, discountMinor: 0, netMinor: 250000, taxMinor: 40000, totalMinor: 290000, rateMilliPct: 16000, taxCode: 'A', warrantyDays: 30, warrantyEndsOn: '2027-01-22', isIncludedPart: false },
    { kind: 'ACCESSORY', description: 'Fast charger 25 W', sku: 'CHG-25', ticketNumberLabel: null, quantity: 1, unitPriceMinor: 350000, discountMinor: 0, netMinor: 350000, taxMinor: 63000, totalMinor: 413000, rateMilliPct: 18000, taxCode: 'B', warrantyDays: null, warrantyEndsOn: null, isIncludedPart: false },
  ],
  taxCodes: [
    { code: 'A', name: 'Punjab sales tax', rateMilliPct: 16000, taxClass: 'SERVICES', netMinor: 250000, taxMinor: 40000 },
    { code: 'B', name: 'GST', rateMilliPct: 18000, taxClass: 'GOODS', netMinor: 350000, taxMinor: 63000 },
  ],
  totals: { pricesIncludeTax: false, grossSubtotalMinor: 600000, discountTotalMinor: 0, orderDiscountMinor: 0, orderDiscountPercentBp: null, subtotalMinor: 600000, taxLines: [{ name: 'GST', rateMilliPct: 18000, netMinor: 350000, taxMinor: 63000 }, { name: 'Punjab sales tax', rateMilliPct: 16000, netMinor: 250000, taxMinor: 40000 }], taxTotalMinor: 103000, totalMinor: 703000 },
  tenders: [{ kind: 'SALE', method: 'OTHER', label: 'JazzCash', cardLast4: null, reference: 'JC-55120', amountMinor: 703000, tenderedMinor: null, changeMinor: null, roundingMinor: 0, at: '2026-12-23T09:30:00Z' }],
  depositsAppliedMinor: 0, paidMinor: 703000, balanceDueMinor: 0, note: null, qrUrl: null, issuedAt: '2026-12-23T09:30:00Z',
};

const usCreditNote: CreditNotePrintData = {
  document: 'credit_note', generatedAt: '2026-12-24T15:00:00Z', shop: shops.US, settings: settings('LETTER'), paper: 'FULL_PAGE', title: 'Credit note CN-00007', copy: false,
  cashierFirstName: 'Maria', registerName: 'Main register', kind: 'INVOICE', numberDisplay: 'CN-00007', barcodeValue: 'CN-00007', issuedAt: '2026-12-24T14:58:00Z',
  invoice: { numberDisplay: 'INV-00042', businessDate: '2026-12-23' }, billTo: usInvoice.billTo,
  lines: [{ description: 'Tempered glass protector', quantity: 1, netMinor: 1299, taxMinor: 107, totalMinor: 1406, rateMilliPct: 8250, taxCode: 'T' }],
  taxCodes: [{ code: 'T', name: 'Sales tax', rateMilliPct: 8250, taxClass: 'GOODS', netMinor: 1299, taxMinor: 107 }],
  netMinor: 1299, taxMinor: 107, totalMinor: 1406,
  tenders: [{ kind: 'REFUND', method: 'CASH', label: 'Cash', cardLast4: null, reference: null, amountMinor: -1406, tenderedMinor: null, changeMinor: null, roundingMinor: 0, at: '2026-12-24T14:58:00Z' }],
  balanceReducedMinor: 0, reason: 'CHANGED_MIND',
};

const gbDeposit: DepositReceiptPrintData = {
  document: 'deposit_receipt', generatedAt: '2026-12-20T10:00:00Z', shop: shops.GB, settings: settings('A4'), paper: 'THERMAL_80', title: 'Deposit receipt — not a tax invoice', copy: false,
  cashierFirstName: 'Sara', registerName: 'Main register', ticket: { numberLabel: 'T-2210', deviceLabel: 'Samsung Galaxy S23' }, customerName: 'Priya Shah',
  tender: { kind: 'DEPOSIT', method: 'CASH', label: 'Cash', cardLast4: null, reference: null, amountMinor: 2000, tenderedMinor: 2000, changeMinor: 0, roundingMinor: 0, at: '2026-12-20T09:58:00Z' },
  depositsToDateMinor: 2000, quoteTotalMinor: 6900,
};

const gbPayment: PaymentReceiptPrintData = {
  document: 'payment_receipt', generatedAt: '2026-12-28T10:00:00Z', shop: shops.GB, settings: settings('A4'), paper: 'THERMAL_80', title: 'Payment receipt', copy: true,
  cashierFirstName: 'Sara', registerName: 'Main register', invoice: { numberDisplay: 'INV-00107', totalMinor: 10798 }, billTo: gbInvoice.billTo,
  tenders: [{ kind: 'SALE', method: 'CASH', label: 'Cash', cardLast4: null, reference: null, amountMinor: 4000, tenderedMinor: 5000, changeMinor: 1000, roundingMinor: 0, at: '2026-12-28T09:59:00Z' }],
  balanceDueMinor: 0,
};

const pkZReport: ZReportPrintData = {
  document: 'z_report', generatedAt: '2026-12-23T19:00:00Z', shop: shops.PK, settings: settings('A4'), paper: 'FULL_PAGE', title: 'Z-report', copy: false,
  cashierFirstName: 'Bilal', registerName: 'Main register', live: false, sessionNumber: 41, openedAt: '2026-12-23T04:02:00Z', openedByName: 'Bilal', closedAt: '2026-12-23T13:04:00Z', closedByName: 'Ayesha',
  cashMovements: [{ kind: 'PAY_OUT', amountMinor: 50000, reasonLabel: 'Shop expense', at: '2026-12-23T09:20:00Z' }],
  report: {
    sales: { invoices: { count: 12, totalMinor: 12400000 }, voids: { count: 1, totalMinor: 250000 }, refunds: { count: 1, totalMinor: 300000 }, netSalesMinor: 11850000, discountsMinor: 350000,
      taxRows: [{ name: 'GST', rateMilliPct: 18000, netMinor: 6000000, taxMinor: 1080000 }, { name: 'Punjab sales tax', rateMilliPct: 16000, netMinor: 3000000, taxMinor: 480000 }],
      depositsTakenMinor: 500000, depositsReturnedMinor: 0 },
    tenders: [
      { method: 'CASH', otherMethodId: null, label: 'Cash', takenMinor: 5000000, refundedMinor: 300000, voidedMinor: 250000, netMinor: 4450000 },
      { method: 'OTHER', otherMethodId: 'jazzcash', label: 'JazzCash', takenMinor: 7400000, refundedMinor: 0, voidedMinor: 0, netMinor: 7400000 },
    ],
    card: { recordedMinor: 0, terminalTotalMinor: null, differenceMinor: null },
    drawer: { openingFloatMinor: 500000, openingVarianceMinor: -10000, cashSalesMinor: 4500000, cashDepositsMinor: 500000, cashRefundsMinor: 300000, cashVoidsMinor: 250000, cashRoundingMinor: 0,
      payIns: [], payOuts: [{ amountMinor: 50000, reason: 'SHOP_EXPENSE' }], expectedMinor: 4900000, countedMinor: 4890000, overShortMinor: -10000, leftInDrawerMinor: 500000, removedMinor: 4390000 },
    owed: { count: 1, totalMinor: 400000 },
  },
  closeNote: 'Short Rs 100: change error at 14:00.',
};

export interface SalesSample {
  id: string;
  paper: ReceiptPaper;
  data: SalesPrintData;
}

export const SAMPLE_SALES_DOCUMENTS: readonly SalesSample[] = [
  { id: 'invoice-us-letter', paper: 'letter', data: usInvoice },
  { id: 'receipt-us-thermal', paper: 'thermal-80mm', data: { ...usInvoice, paper: 'THERMAL_80', title: 'Receipt', copy: true } },
  { id: 'invoice-gb-a4', paper: 'a4', data: gbInvoice },
  { id: 'receipt-gb-thermal', paper: 'thermal-80mm', data: { ...gbInvoice, paper: 'THERMAL_80', title: 'VAT receipt' } },
  { id: 'invoice-pk-a4', paper: 'a4', data: pkInvoice },
  { id: 'receipt-pk-thermal-void', paper: 'thermal-80mm', data: { ...pkInvoice, paper: 'THERMAL_80', void: { at: '2026-12-23T09:34:00Z', reason: 'WRONG_ITEMS' } } },
  { id: 'credit-note-us-letter', paper: 'letter', data: usCreditNote },
  { id: 'refund-receipt-us-thermal', paper: 'thermal-80mm', data: { ...usCreditNote, paper: 'THERMAL_80', title: 'Refund receipt' } },
  { id: 'deposit-gb-thermal', paper: 'thermal-80mm', data: gbDeposit },
  { id: 'payment-gb-thermal', paper: 'thermal-80mm', data: gbPayment },
  { id: 'z-report-pk-a4', paper: 'a4', data: pkZReport },
  { id: 'x-report-pk-thermal', paper: 'thermal-80mm', data: { ...pkZReport, paper: 'THERMAL_80', title: 'X-report (not closed)', live: true, closedAt: null, closedByName: null } },
];
