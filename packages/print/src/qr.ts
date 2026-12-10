import { toSVG } from 'bwip-js';
import { escapeHtml } from './format';

/** A QR code needs a quiet zone of 4 modules on each side. */
export const QR_QUIET_ZONE_MODULES = 4;

export interface QrCode {
  /** Inline HTML: a sized wrapper with `data-qr-value` and the SVG inside. */
  html: string;
  /** Modules per side (symbol only, without the quiet zone). */
  modules: number;
  moduleMm: number;
}

/** Status links are short http(s) URLs; anything else is refused rather than encoded. */
const QR_TEXT = /^https?:\/\/[\x21-\x7e]{1,300}$/;

/**
 * Inline QR code (bwip-js `qrcode`, its default error correction M) as SVG, no fonts or external resources. `sizeMm` is the
 * symbol plus its 4-module quiet zone; the module size is derived from it (≥ 0.33 mm, readable by phone cameras
 * from a 203 dpi thermal print). The wrapper carries the encoded value in `data-qr-value`.
 */
export function qrCode(value: string, options: { sizeMm: number }): QrCode {
  if (!QR_TEXT.test(value)) throw new Error('QR value must be an http(s) URL of printable ASCII');
  const raw = toSVG({ bcid: 'qrcode', text: value, scale: 1, paddingwidth: 0, paddingheight: 0 });
  const units = Number(/viewBox="0 0 (\d+) /.exec(raw)?.[1] ?? 0);
  if (!units) throw new Error('bwip-js returned an SVG without a viewBox');
  // A QR symbol is 21 + 4k modules (odd); bwip-js draws 2 SVG units per module at scale 1.
  const modules = units % 2 === 1 ? units : units / 2;
  const moduleMm = Math.round((options.sizeMm / (modules + 2 * QR_QUIET_ZONE_MODULES)) * 1000) / 1000;
  const pad = QR_QUIET_ZONE_MODULES * moduleMm;
  const svg = raw.replace('<svg ', '<svg shape-rendering="crispEdges" aria-hidden="true" ').trim();
  const html = `<div class="qr" data-qr-value="${escapeHtml(value)}" role="img" aria-label="QR code: ${escapeHtml(value)}" style="width:${options.sizeMm}mm;height:${options.sizeMm}mm;padding:${pad}mm;box-sizing:border-box;flex:none">${svg}</div>`;
  return { html, modules, moduleMm };
}
