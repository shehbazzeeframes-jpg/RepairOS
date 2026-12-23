/**
 * Sprint 4 print inputs (story §6 LB1 product labels, §8 PO4 purchase orders). Like `types.ts`, defined here so the
 * package stays a pure renderer: the web maps the API's `ProductLabelsData` / `PurchaseOrderPrintData` (contracts)
 * onto these. Every string is plain text and is HTML-escaped when rendered.
 */
import type { DateInput, LabelSize } from './types';

/** Label sizes as the contracts' Settings → Receipts & printing stores them ('51x25' = 2 × 1 in). */
export type ContractLabelSize = '57x32' | '51x25';

export interface ProductLabelItem {
  /** Printed on up to 2 lines with an ellipsis. */
  name: string;
  /** Printed in text under the barcode. */
  sku: string;
  /** Code 128 value: the product barcode, else its SKU (BC1.2). Printable ASCII, 1–48 characters. */
  barcodeValue: string;
  /**
   * null/absent = "Show price" off. `amountMinor` 0 prints "Free". `suffix` from contracts `labelPriceSuffix`
   * ("excl. VAT", "+ tax", "incl. tax"), printed after the amount.
   */
  price?: { amountMinor: number; currency: string; suffix?: string | null } | null;
  /** Copies of this label, 1–100 (each copy is one page). */
  copies: number;
}

export interface ProductLabelsOptions {
  size: LabelSize | ContractLabelSize;
  /** BCP 47 locale for the price, e.g. "en-GB". Default "en-US". */
  locale?: string;
  /** Document title (browser tab / PDF name). Default "Product labels". */
  title?: string;
}

export interface PurchaseOrderDocumentInput {
  shop: {
    name: string;
    /** "US" | "GB" | "PK" (picks the tax-id wording). */
    country: string;
    currency: string;
    locale: string;
    timezone: string;
    /** PNG/JPEG/WebP data URL only (the print CSP blocks network images; the web inlines the signed logo URL). */
    logoDataUrl?: string | null;
    addressLines: string[];
    phone?: string | null;
    vatNumber?: string | null;
    ntn?: string | null;
    strn?: string | null;
  };
  /** "Purchase order PO-0007". */
  title: string;
  numberLabel: string;
  /** DRAFT prints a "DRAFT" watermark and "Draft" instead of the order date. */
  isDraft: boolean;
  orderedAt?: DateInput | null;
  /** Shop-local calendar date `YYYY-MM-DD`. */
  expectedAt?: string | null;
  supplier: {
    name: string;
    contactName?: string | null;
    email?: string | null;
    phone?: string | null;
    address?: string | null;
    /** The shop's account number with this supplier ("Our account"). */
    accountNumber?: string | null;
  };
  lines: {
    supplierSku?: string | null;
    sku: string;
    description: string;
    quantity: number;
    /** Excl. tax, integer minor units. */
    unitCostMinor: number;
    lineTotalMinor: number;
  }[];
  totalMinor: number;
  /** "Prices exclude tax" (C16). */
  taxNote: string;
  supplierNote?: string | null;
  generatedAt?: DateInput | null;
}

export interface PurchaseOrderOptions {
  paper: 'a4' | 'letter' | 'A4' | 'LETTER';
}
