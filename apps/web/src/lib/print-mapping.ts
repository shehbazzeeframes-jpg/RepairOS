/**
 * Print preview (spec sprint3 §7.2): the API's `PrintData` (contracts) → `@repairos/print` inputs.
 * Pure; images (logo, signature) are passed in as data URLs because the print HTML blocks every
 * network fetch with its own CSP (packages/print README).
 */
import {
  type DeviceLabelData,
  type IntakeReceiptData,
  type PrintDocument,
  type PrintFormat,
  type ReceiptFormat,
  type PaperSize,
  type LabelSize as ContractLabelSize,
} from '@repairos/contracts';
import type {
  ChecklistItem,
  DeviceLabelInput,
  IntakeReceiptInput,
  LabelSize,
  Quote,
  ReceiptPaper,
} from '@repairos/print';
import { grossSubtotalOf, rateLabel } from './totals';

export interface PrintImages {
  logoDataUrl?: string | null;
  signatureDataUrl?: string | null;
}

/** What the receipt says about the passcode (never the passcode itself). */
export function passcodeState(lockSummary: string): 'on_file' | 'none' | 'not_provided' {
  if (/given/i.test(lockSummary)) return 'on_file';
  if (/not shared/i.test(lockSummary)) return 'not_provided';
  return 'none';
}

export function checklistFor(c: IntakeReceiptData['checklist']): ChecklistItem[] {
  const out: ChecklistItem[] = c.failed.map((label) => ({ label, result: 'fail' }));
  if (c.allPassed) out.push({ label: 'All checks passed', result: 'pass' });
  else if (c.passedCount > 0) out.push({ label: `${c.passedCount} ${c.passedCount === 1 ? 'check' : 'checks'} passed`, result: 'pass' });
  if (c.untestedCount > 0) out.push({ label: `${c.untestedCount} not tested`, result: 'untested' });
  return out;
}

export function taxIdFor(shop: IntakeReceiptData['shop']): { label: string; value: string } | null {
  if (shop.vatNumber) return { label: 'VAT No.', value: shop.vatNumber };
  const pk = [shop.ntn ? `NTN ${shop.ntn}` : null, shop.strn ? `STRN ${shop.strn}` : null].filter(Boolean);
  if (pk.length) return { label: 'Tax IDs', value: pk.join(' · ') };
  return null;
}

/** lines → itemised quote; estimate → "Estimated total"; none → null (the receipt prints "Quote to follow"). */
export function quoteFor(q: IntakeReceiptData['quote'], locale: string): Quote | null {
  if (q.source === 'lines' && q.totals) {
    const t = q.totals;
    return {
      kind: 'quote',
      lines: q.lines.map((l) => ({
        description: l.parentItemId ? `↳ ${l.description}` : l.description,
        detail:
          [
            l.chargeMode === 'INCLUDED' ? 'Included' : null,
            l.discountMinor ? 'Discount applied' : null,
            l.warrantyDays ? `${l.warrantyDays}-day warranty` : null,
          ]
            .filter(Boolean)
            .join(' · ') || null,
        quantity: l.quantity,
        unitPrice: l.unitPriceMinor,
        amount: l.totalMinor,
      })),
      // M1: the same rows as the Quote panel (`totalsRows`): gross subtotal, discount, tax per rate (or
      // "Includes …" after the total for inclusive prices), total. The print template orders them.
      subtotal: grossSubtotalOf(t),
      discount: t.discountTotalMinor > 0 ? t.discountTotalMinor : null,
      taxes: t.taxLines.map((r) => ({
        label: rateLabel(r, locale),
        amount: r.taxMinor,
        included: t.pricesIncludeTax,
      })),
      total: t.totalMinor,
    };
  }
  if (q.source === 'estimate' && q.estimate) {
    const a = q.estimate.amountMinor;
    return {
      kind: 'estimate',
      lines: [{ description: 'Estimate (approximate)', quantity: 1, unitPrice: a, amount: a }],
      subtotal: a,
      taxes: [],
      total: a,
      note: 'You approve an itemised quote before we start.',
    };
  }
  return null;
}

export const PRINT_FORMAT_TO_PAPER: Partial<Record<PrintFormat, ReceiptPaper>> = {
  THERMAL_80: 'thermal-80mm',
  A4: 'a4',
  LETTER: 'letter',
};
export const LABEL_SIZE_TO_PRINT: Record<ContractLabelSize, LabelSize> = { '57x32': '57x32mm', '51x25': '2x1in' };

export function receiptInput(d: IntakeReceiptData, images: PrintImages = {}): IntakeReceiptInput {
  const s = d.shop;
  return {
    shop: {
      name: s.name,
      addressLines: s.addressLines,
      phone: s.phone ?? undefined,
      taxId: taxIdFor(s),
      logoDataUrl: images.logoDataUrl ?? null,
      locale: s.locale,
      currency: s.currency,
      timeZone: s.timezone,
      country: s.country,
    },
    ticket: {
      number: d.ticket.numberLabel,
      createdAt: d.ticket.checkedInAt,
      dueAt: d.ticket.dueAt,
      takenBy: d.ticket.staffFirstName,
      priority: d.ticket.priority === 'URGENT' ? 'Urgent' : null,
      statusUrl: d.statusUrl,
      // PR1.3: QR to the status page ("Track your repair") when the shop prints one.
      statusQrCode: d.settings.showQrCode && !!d.statusUrl,
    },
    customer: { name: d.customer.displayName, phone: d.customer.erased ? null : d.customer.primaryPhone },
    device: {
      name: `${d.device.brand} ${d.device.model}`.trim(),
      color: d.device.colour,
      imei: d.device.identifierKind === 'IMEI' ? d.device.identifierLast4 : null,
      serial: d.device.identifierKind === 'SERIAL' ? d.device.identifierLast4 : null,
      passcode: passcodeState(d.device.lockSummary),
    },
    issues: d.issues,
    checklist: checklistFor(d.checklist),
    accessories: d.accessories,
    conditionNotes: [d.description, d.conditionNotes].filter(Boolean).join('\n') || null,
    quote: quoteFor(d.quote, s.locale),
    quoteToFollow: d.quote.source === 'none' || quoteFor(d.quote, s.locale) === null,
    terms: d.terms?.body ?? null,
    termsVersion: d.terms?.number ?? null,
    signature: d.signature
      ? { imageDataUrl: images.signatureDataUrl ?? null, name: d.signature.signerName, signedAt: d.signature.signedAt }
      : null,
    footer: d.settings.receiptFooter,
  };
}

export function labelInput(d: DeviceLabelData): DeviceLabelInput {
  return {
    shop: { name: d.shop.name, locale: d.shop.locale, timeZone: d.shop.timezone },
    ticketNumber: d.ticket.numberLabel,
    customerName: d.customerShortName,
    deviceName: d.deviceLabel,
    dueAt: d.ticket.dueAt,
    priority: d.ticket.priority === 'URGENT' ? 'Urgent' : null,
  };
}

/** The receipt format for a print: the `?format=` asked for, else this browser's last, else the shop default. */
export function receiptFormatFor(
  asked: string | null,
  remembered: string | null,
  settings: { defaultReceiptFormat: ReceiptFormat; paperSize: PaperSize },
): PrintFormat {
  const fullPage: PrintFormat = settings.paperSize === 'LETTER' ? 'LETTER' : 'A4';
  const norm = (v: string | null): PrintFormat | null =>
    v === 'THERMAL_80' ? 'THERMAL_80' : v === 'A4' || v === 'LETTER' || v === 'FULL_PAGE' ? fullPage : null;
  return norm(asked) ?? norm(remembered) ?? (settings.defaultReceiptFormat === 'THERMAL_80' ? 'THERMAL_80' : fullPage);
}

export function labelFormatFor(size: ContractLabelSize): PrintFormat {
  return size === '57x32' ? 'LABEL_57x32' : 'LABEL_51x25';
}

/** CSS px of the `.roll` element → mm (96 px per inch), rounded up, within the renderer's 50..3000. */
export function thermalLengthMm(heightPx: number): number {
  return Math.min(3000, Math.max(50, Math.ceil((heightPx * 25.4) / 96) + 2));
}

export const PRINT_TITLES: Record<PrintDocument, string> = {
  intake_receipt: 'Intake receipt',
  device_label: 'Device label',
  invoice: 'Invoice',
  credit_note: 'Credit note',
  deposit_receipt: 'Deposit receipt',
  payment_receipt: 'Payment receipt',
  z_report: 'Z-report',
};
