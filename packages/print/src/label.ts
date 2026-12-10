import { code128 } from './barcode';
import { htmlDocument, langOf } from './document';
import { escapeHtml as e, formatShortDate } from './format';
import type { DeviceLabelInput, LabelSize } from './types';

/**
 * Device label (stuck on the device or its bag). Every text line is a single line with an ellipsis, so long names
 * can never push the barcode off the label.
 */
const LABEL_CSS: Record<LabelSize, string> = {
  '2x1in': `
.label{width:50.8mm;height:25.4mm;padding:1.3mm 2.2mm 1.1mm;display:flex;flex-direction:column;overflow:hidden}
.top{display:flex;justify-content:space-between;align-items:baseline;gap:1.5mm}
.no{font-size:10.5pt;font-weight:800;line-height:1.05}
.due{font-size:6.4pt;font-weight:700;white-space:nowrap}
.bc{margin:.7mm 0 .6mm}
.line{font-size:6.6pt;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cust{font-weight:700}
.issue,.shop{display:none}
.pin{font-size:5.6pt;font-weight:800;border:.6pt solid #000;border-radius:.6mm;padding:0 .6mm;margin-left:1mm;vertical-align:.3mm}
.urgent{font-size:6pt;font-weight:800;background:#000;color:#fff;border-radius:.6mm;padding:0 .7mm;margin-left:1mm;vertical-align:.3mm;letter-spacing:.04em}
`,
  '57x32mm': `
.label{width:57mm;height:32mm;padding:1.6mm 2.6mm 1.3mm;display:flex;flex-direction:column;overflow:hidden}
.top{display:flex;justify-content:space-between;align-items:baseline;gap:2mm}
.no{font-size:12pt;font-weight:800;line-height:1.05}
.due{font-size:7pt;font-weight:700;white-space:nowrap}
.bc{margin:.9mm 0 .8mm}
.line{font-size:7.2pt;line-height:1.22;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cust{font-weight:700}
.shop{font-size:5.8pt;margin-top:auto;color:#000;text-transform:uppercase;letter-spacing:.05em}
.pin{font-size:6pt;font-weight:800;border:.6pt solid #000;border-radius:.6mm;padding:0 .7mm;margin-left:1mm;vertical-align:.3mm}
.urgent{font-size:6.6pt;font-weight:800;background:#000;color:#fff;border-radius:.6mm;padding:0 .8mm;margin-left:1mm;vertical-align:.3mm;letter-spacing:.04em}
`,
};

const BARCODE: Record<LabelSize, { heightMm: number; availableWidthMm: number; moduleMm: number }> = {
  '2x1in': { heightMm: 6.6, availableWidthMm: 46.4, moduleMm: 0.45 },
  '57x32mm': { heightMm: 8, availableWidthMm: 51.8, moduleMm: 0.45 },
};

const SCREEN_CSS = `@media screen{html{background:#e6e8ec}.label{background:#fff;margin:24px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}}`;

export function renderDeviceLabel(input: DeviceLabelInput, options: { size: LabelSize }): string {
  const { locale, timeZone } = input.shop;
  const due = input.dueAt ? `Due ${formatShortDate(input.dueAt, locale, timeZone)}` : input.createdAt ? `In ${formatShortDate(input.createdAt, locale, timeZone)}` : '';
  const pin = input.passcodeOnFile ? '<span class="pin">PIN</span>' : '';
  // PR2.1: technicians pick urgent devices off the shelf by this marker (inverted so it stands out).
  const urgent = input.priority === 'Urgent' ? '<span class="urgent">URGENT</span>' : '';
  const customer = [input.customerName, input.customerPhone].filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => e(v)).join(' · ');
  const body = `<div class="label">
<div class="top"><span class="no">#${e(input.ticketNumber)}${urgent}${pin}</span><span class="due">${e(due)}</span></div>
<div class="bc">${code128(input.ticketNumber, BARCODE[options.size]).html}</div>
<div class="line cust">${customer}</div>
<div class="line dev">${e(input.deviceName)}</div>
${input.issue ? `<div class="line issue">${e(input.issue)}</div>` : ''}
<div class="line shop">${e(input.shop.name)}</div>
</div>`;
  return htmlDocument({
    title: `Label – Ticket #${input.ticketNumber}`,
    lang: langOf(locale),
    paper: options.size,
    css: `body{font-size:7pt}${LABEL_CSS[options.size]}${SCREEN_CSS}`,
    body,
  });
}
