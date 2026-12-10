/**
 * Print inputs. Defined here (not in @repairos/contracts) so the package stays a pure renderer; the API maps its
 * records onto these types. Every string is plain text and is HTML-escaped when rendered.
 */

/** Integer minor units (formatted here with the shop's locale/currency), or a string already formatted by the caller. */
export type Money = number | string;

/** A date: `Date` or an ISO-8601 string. Shown in the shop's time zone. */
export type DateInput = Date | string;

export interface ShopInfo {
  name: string;
  /** Street, city/postcode, … one per line. */
  addressLines: string[];
  phone?: string;
  email?: string;
  website?: string;
  /** Shown only when present, e.g. { label: 'VAT No.', value: 'GB 123 4567 89' } or { label: 'NTN', value: '1234567-8' }. */
  taxId?: { label: string; value: string } | null;
  /** PNG/JPEG/WebP data URL only (anything else, e.g. an http URL or SVG, is ignored). */
  logoDataUrl?: string | null;
  /** BCP 47 locale for numbers and dates, e.g. "en-US", "en-GB", "en-PK". */
  locale: string;
  /** ISO 4217, e.g. "USD", "GBP", "PKR". */
  currency: string;
  /** IANA time zone, e.g. "America/Chicago". */
  timeZone: string;
  /**
   * ISO 3166 country ("US", "GB", "PK"): picks the receipt title's wording ("– not an invoice" / "– not a VAT
   * invoice" / "– not a sales tax invoice"). Other or absent: "– not a tax invoice".
   */
  country?: string | null;
}

export type ChecklistResult = 'pass' | 'fail' | 'untested';

export interface ChecklistItem {
  label: string;
  result: ChecklistResult;
  note?: string | null;
}

export interface QuoteLine {
  description: string;
  /** Optional second line (part number, warranty, …). */
  detail?: string | null;
  quantity: number;
  unitPrice: Money;
  /** Line total. */
  amount: Money;
}

export interface TaxLine {
  /** e.g. "Sales tax 8.25% (parts)", "VAT 20%", "Punjab sales tax on services 16%". */
  label: string;
  amount: Money;
  /** True for tax already included in the prices (UK VAT): shown as "includes …", not added. */
  included?: boolean;
}

export interface Quote {
  lines: QuoteLine[];
  subtotal: Money;
  /** Positive amount; shown as a deduction. */
  discount?: Money | null;
  taxes: TaxLine[];
  total: Money;
  /** Deposit taken at intake. */
  deposit?: Money | null;
  balanceDue?: Money | null;
  /** "Estimate" (default) or "Quote" wording. */
  kind?: 'estimate' | 'quote';
  note?: string | null;
}

export interface IntakeReceiptInput {
  shop: ShopInfo;
  ticket: {
    /** Shown and encoded in the barcode, e.g. "1042" or "T-1042". */
    number: string;
    createdAt: DateInput;
    dueAt?: DateInput | null;
    /** Staff member who checked the device in. */
    takenBy?: string | null;
    /** e.g. "Urgent"; omitted when normal. */
    priority?: string | null;
    /** Public status page URL, printed under "Track your repair". */
    statusUrl?: string | null;
    /** Also print `statusUrl` as a QR code (the shop's `showQrCode` setting). */
    statusQrCode?: boolean;
  };
  customer: {
    name: string;
    phone?: string | null;
    email?: string | null;
  };
  device: {
    /** e.g. "Apple iPhone 14 Pro". */
    name: string;
    type?: string | null;
    color?: string | null;
    imei?: string | null;
    serial?: string | null;
    /** Never the passcode itself: only whether one is on file. */
    passcode?: 'on_file' | 'none' | 'not_provided' | null;
  };
  issues: string[];
  checklist: ChecklistItem[];
  accessories: string[];
  conditionNotes?: string | null;
  quote?: Quote | null;
  /** No quote and no estimate yet: prints "Quote to follow" in the quote section. Ignored when `quote` is set. */
  quoteToFollow?: boolean;
  /** Shop terms; blank lines separate paragraphs. */
  terms?: string | null;
  /** Version number of those terms, printed in the heading ("Terms and conditions (version 3)"). */
  termsVersion?: number | null;
  signature?: {
    /** PNG/JPEG/WebP data URL of the captured signature; a blank signature line is printed when absent. */
    imageDataUrl?: string | null;
    name?: string | null;
    signedAt?: DateInput | null;
  } | null;
  footer?: string | null;
}

export interface DeviceLabelInput {
  shop: Pick<ShopInfo, 'name' | 'locale' | 'timeZone'> & { phone?: string | null };
  ticketNumber: string;
  customerName: string;
  customerPhone?: string | null;
  deviceName: string;
  /** First reported issue, short. */
  issue?: string | null;
  dueAt?: DateInput | null;
  createdAt?: DateInput | null;
  /** Prints a small "PIN" flag so the technician knows a passcode is on file. */
  passcodeOnFile?: boolean;
  /** "Urgent" prints a bold URGENT marker next to the ticket number (PR2.1); anything else prints nothing. */
  priority?: 'Urgent' | null;
}

export type ReceiptPaper = 'thermal-80mm' | 'a4' | 'letter';
export type LabelSize = '2x1in' | '57x32mm';

export interface PaperSize {
  widthMm: number;
  /** Null for continuous roll paper. */
  heightMm: number | null;
  /** The @page size declaration used. */
  cssSize: string;
}
