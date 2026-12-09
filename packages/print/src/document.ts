import { escapeHtml } from './format';
import type { LabelSize, PaperSize, ReceiptPaper } from './types';

export const PAPER_SIZES: Record<ReceiptPaper | LabelSize, PaperSize> = {
  'thermal-80mm': { widthMm: 80, heightMm: null, cssSize: '80mm 297mm' },
  a4: { widthMm: 210, heightMm: 297, cssSize: 'A4' },
  letter: { widthMm: 215.9, heightMm: 279.4, cssSize: 'letter' },
  '2x1in': { widthMm: 50.8, heightMm: 25.4, cssSize: '2in 1in' },
  '57x32mm': { widthMm: 57, heightMm: 32, cssSize: '57mm 32mm' },
};

/**
 * Blocks every network fetch even if a bug ever let a URL through: styles inline, images only from data: URLs.
 * The print pages need no scripts.
 */
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'";

export const FONT_STACK = `"Helvetica Neue", Helvetica, Arial, "Liberation Sans", "DejaVu Sans", sans-serif`;

export const BASE_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#fff;color:#000}
body{font-family:${FONT_STACK};-webkit-print-color-adjust:exact;print-color-adjust:exact;-webkit-font-smoothing:antialiased}
p{margin:0}
table{border-collapse:collapse;width:100%}
.barcode svg{display:block;width:100%;height:100%}
.num{font-variant-numeric:tabular-nums}
`;

/** A complete, self-contained HTML document: inline CSS, @page size, CSP meta, no external resources. */
export function htmlDocument(opts: { title: string; lang: string; paper: ReceiptPaper | LabelSize; css: string; body: string; pageSize?: string }): string {
  const size = PAPER_SIZES[opts.paper];
  return `<!doctype html>
<html lang="${escapeHtml(opts.lang)}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(opts.title)}</title>
<style>
@page{size:${opts.pageSize ?? size.cssSize};margin:0}
${BASE_CSS}
${opts.css}
</style>
</head>
<body class="paper-${opts.paper}">
${opts.body}
</body>
</html>
`;
}

/** Locale → html lang (language part only is fine for hyphenation and screen readers). */
export const langOf = (locale: string): string => locale.split('-')[0] || 'en';
