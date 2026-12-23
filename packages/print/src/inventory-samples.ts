import type { ProductLabelItem, PurchaseOrderDocumentInput } from './inventory-types';
import type { LabelSize } from './types';

/** Sprint 4 sample inputs (snapshot tests, browser tests and the samples script). One per market. */

export const SAMPLE_PRODUCT_LABELS: { id: string; size: LabelSize; locale: string; items: ProductLabelItem[] }[] = [
  {
    id: 'us-57x32-accessory-price',
    size: '57x32mm',
    locale: 'en-US',
    items: [{ name: 'USB-C to Lightning cable 1 m (braided, MFi certified)', sku: 'A-00012', barcodeValue: '0194252707234', price: { amountMinor: 1999, currency: 'USD', suffix: null }, copies: 2 }],
  },
  {
    id: 'uk-2x1-part-sku-excl-vat',
    size: '2x1in',
    locale: 'en-GB',
    items: [
      { name: 'iPhone 13 screen (OLED)', sku: 'P-00042', barcodeValue: 'P-00042', price: { amountMinor: 12999, currency: 'GBP', suffix: 'excl. VAT' }, copies: 1 },
      { name: 'Screen adhesive strips', sku: 'P-00043', barcodeValue: 'P-00043', price: { amountMinor: 0, currency: 'GBP', suffix: 'excl. VAT' }, copies: 1 },
    ],
  },
  {
    id: 'pk-2x1-plus-tax-and-too-long',
    size: '2x1in',
    locale: 'en-PK',
    items: [
      { name: 'Samsung A52 battery', sku: 'P-00007', barcodeValue: '8801643740122', price: { amountMinor: 250000, currency: 'PKR', suffix: '+ tax' }, copies: 1 },
      { name: 'Grey-market charging port flex', sku: 'P-00008', barcodeValue: 'SUPPLIER-LONG-CODE-ABCDEFGHIJKLMNOP-0001', price: null, copies: 1 },
    ],
  },
];

const line = (supplierSku: string | null, sku: string, description: string, quantity: number, unitCostMinor: number) => ({
  supplierSku,
  sku,
  description,
  quantity,
  unitCostMinor,
  lineTotalMinor: quantity * unitCostMinor,
});

const usLines = [line('MS-IP13-OLED', 'P-00042', 'iPhone 13 screen (OLED)', 5, 5800), line(null, 'P-00051', 'iPhone 12 battery', 10, 1450), line('MS-USBC', 'A-00012', 'USB-C cable 1 m', 20, 210)];
const ukLines = [line('IFX-13', 'P-00042', 'iPhone 13 screen (OLED)', 3, 4900), line('IFX-ADH', 'P-00043', 'Screen adhesive strips (pack of 50)', 2, 899)];
const pkLines = [line(null, 'P-00007', 'Samsung A52 battery', 6, 180000), line('HF-PORT', 'P-00008', 'Charging port flex', 12, 35000)];
const sum = (ls: { lineTotalMinor: number }[]) => ls.reduce((n, l) => n + l.lineTotalMinor, 0);

export const SAMPLE_PURCHASE_ORDERS: { id: string; paper: 'a4' | 'letter'; input: PurchaseOrderDocumentInput }[] = [
  {
    id: 'us-letter-ordered',
    paper: 'letter',
    input: {
      shop: { name: 'Demo Phone Repair', country: 'US', currency: 'USD', locale: 'en-US', timezone: 'America/Chicago', addressLines: ['1200 Main St', 'Austin, TX 78701'], phone: '+1 512 555 0100' },
      title: 'Purchase order PO-0007',
      numberLabel: 'PO-0007',
      isDraft: false,
      orderedAt: '2026-12-21T15:30:00Z',
      expectedAt: '2026-12-28',
      supplier: { name: 'Mobile Sentrix', contactName: 'Order desk', email: 'orders@example.com', phone: '+1 555 0102', address: '1 Parts Way\nTampa, FL 33601', accountNumber: 'ACCT-4471' },
      lines: usLines,
      totalMinor: sum(usLines),
      taxNote: 'Prices exclude tax',
      supplierNote: 'Please ship with tracking.\nCall before delivery after 4 pm.',
      generatedAt: '2026-12-22T10:00:00Z',
    },
  },
  {
    id: 'uk-a4-draft',
    paper: 'a4',
    input: {
      shop: { name: 'Fix It Repairs', country: 'GB', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London', addressLines: ['12 High Street', 'Leeds LS1 4AB'], phone: '+44 113 496 0000', vatNumber: 'GB 123 4567 89' },
      title: 'Purchase order PO-0012',
      numberLabel: 'PO-0012',
      isDraft: true,
      orderedAt: null,
      expectedAt: null,
      supplier: { name: 'iFixParts UK', contactName: null, email: null, phone: null, address: null, accountNumber: null },
      lines: ukLines,
      totalMinor: sum(ukLines),
      taxNote: 'Prices exclude tax',
      supplierNote: null,
    },
  },
  {
    id: 'pk-a4-ordered',
    paper: 'a4',
    input: {
      shop: { name: 'Karachi Mobile Clinic', country: 'PK', currency: 'PKR', locale: 'en-PK', timezone: 'Asia/Karachi', addressLines: ['Shop 4, Saddar', 'Karachi'], phone: '+92 21 1234567', ntn: '1234567-8', strn: '17-00-1234-567-89' },
      title: 'Purchase order PO-0003',
      numberLabel: 'PO-0003',
      isDraft: false,
      orderedAt: '2026-12-20T06:00:00Z',
      expectedAt: '2026-12-24',
      supplier: { name: 'Hall Road Traders', contactName: 'Imran', email: null, phone: '+92 42 1234567', address: 'Hall Road, Lahore', accountNumber: null },
      lines: pkLines,
      totalMinor: sum(pkLines),
      taxNote: 'Prices exclude tax',
      supplierNote: null,
    },
  },
];
