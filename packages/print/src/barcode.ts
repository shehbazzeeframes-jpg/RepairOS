import { toSVG } from 'bwip-js';
import { escapeHtml } from './format';

/** Code 128 can encode printable ASCII; ticket numbers are short ASCII ids. */
const CODE128_TEXT = /^[\x20-\x7e]{1,48}$/;

/** Code 128 needs a quiet zone of at least 10 modules on each side. */
export const QUIET_ZONE_MODULES = 10;

export interface BarcodeOptions {
  /** Bar height. */
  heightMm: number;
  /** Width available for barcode plus both quiet zones. */
  availableWidthMm: number;
  /** Preferred narrow-bar (module) width; shrunk to fit, never below `minModuleMm`. Default 0.4 mm (≈ 3 dots at 203 dpi). */
  moduleMm?: number;
  /** Default 0.25 mm (2 dots at 203 dpi, the smallest thermal printers resolve reliably). */
  minModuleMm?: number;
  /** Horizontal placement inside the available width. Default center. */
  align?: 'center' | 'right';
}

export interface Code128 {
  /** Inline HTML: a sized wrapper with `data-barcode-value` and the SVG inside. */
  html: string;
  modules: number;
  moduleMm: number;
  widthMm: number;
}

/**
 * Inline Code 128 barcode as SVG (bwip-js, no fonts or external resources). It is sized from the module count
 * so bars stay printable and a ≥10-module quiet zone is left on both sides (bars stretched across a whole label
 * would leave no quiet zone and scan badly). The wrapper carries the encoded value in `data-barcode-value`; the
 * human-readable number is printed separately by the templates.
 */
export function code128(value: string, options: BarcodeOptions): Code128 {
  if (!CODE128_TEXT.test(value)) throw new Error('Barcode value must be 1-48 printable ASCII characters');
  const raw = toSVG({ bcid: 'code128', text: value, height: options.heightMm, scale: 1, includetext: false, paddingwidth: 0, paddingheight: 0 });
  const modules = Number(/viewBox="0 0 (\d+(?:\.\d+)?) /.exec(raw)?.[1] ?? 0);
  if (!modules) throw new Error('bwip-js returned an SVG without a viewBox');
  const fit = options.availableWidthMm / (modules + 2 * QUIET_ZONE_MODULES);
  const moduleMm = Math.max(options.minModuleMm ?? 0.25, Math.min(options.moduleMm ?? 0.4, fit));
  const widthMm = Math.round(modules * moduleMm * 100) / 100;
  const svg = raw.replace('<svg ', '<svg preserveAspectRatio="none" shape-rendering="crispEdges" aria-hidden="true" ').trim();
  const margin = options.align === 'right' ? `margin:0 0 0 auto;padding-left:${QUIET_ZONE_MODULES * moduleMm}mm` : 'margin:0 auto';
  const html = `<div class="barcode" data-barcode-value="${escapeHtml(value)}" role="img" aria-label="Barcode ${escapeHtml(value)}" style="width:${widthMm}mm;height:${options.heightMm}mm;${margin};box-sizing:content-box">${svg}</div>`;
  return { html, modules, moduleMm, widthMm };
}
