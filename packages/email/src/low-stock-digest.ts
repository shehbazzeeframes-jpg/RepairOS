import { emailLayout, escapeHtml, type RenderedEmail, subjectSafe } from './templates';

/**
 * Sprint 4 LS3 daily low-stock email (story §9, C31–C33; spec sprint4 §15.2). Staff operational email to active
 * Owners/Managers: two sections (negative = "Used on tickets but not in stock", then "Low stock"), up to 50 rows each
 * then "and N more", two buttons (plain app links, no tokens), and NO costs. Everything is escaped.
 */

export const LOW_STOCK_DIGEST_MAX_ROWS = 50;

export interface LowStockDigestRow {
  name: string;
  sku: string;
  onHand: number;
  /** null = no reorder point (only negative products can be listed without one, C22). */
  reorderPoint: number | null;
  onOrder: number;
  /** Preferred supplier's name, or null. */
  supplierName: string | null;
}

export interface LowStockDigestEmailInput {
  shopName: string;
  /** The shop-local date, already formatted in the shop locale ("Wednesday, 23 December 2026"). */
  dateText: string;
  /** onHand < 0, most negative first. May hold more than 50 rows (the rest is "and N more"). */
  negative: readonly LowStockDigestRow[];
  /** 0 ≤ onHand ≤ reorderPoint. */
  low: readonly LowStockDigestRow[];
  /** APP_URL without a trailing slash. */
  appUrl: string;
}

const MINUS = '\u2212';
const GREY = '#5b6475';

function signed(n: number, minus: string): string {
  return n < 0 ? `${minus}${-n}` : String(n);
}

export function lowStockDigestLinks(appUrl: string): { open: string; createPos: string; profile: string } {
  const base = appUrl.replace(/\/+$/, '');
  return {
    open: `${base}/inventory/products?stock=low`,
    createPos: `${base}/inventory/products?stock=low&createPos=1`,
    profile: `${base}/profile#email`,
  };
}

function rowHtml(r: LowStockDigestRow): string {
  const e = escapeHtml;
  const facts = [`On hand ${signed(r.onHand, MINUS)}`, r.reorderPoint === null ? 'no reorder point' : `reorder at ${r.reorderPoint}`, `on order ${r.onOrder}`];
  if (r.supplierName) facts.push(e(r.supplierName));
  return `<tr><td style="padding:8px 0;border-bottom:1px solid #e3e6eb;font-size:14px;line-height:1.4;"><strong>${e(r.name)}</strong> <span style="color:${GREY};">${e(r.sku)}</span><br><span style="color:${GREY};font-size:13px;">${facts.join(' · ')}</span></td></tr>`;
}

function sectionHtml(title: string, rows: readonly LowStockDigestRow[]): string {
  if (!rows.length) return '';
  const shown = rows.slice(0, LOW_STOCK_DIGEST_MAX_ROWS);
  const more = rows.length - shown.length;
  const moreRow = more > 0 ? `<tr><td style="padding:8px 0;font-size:13px;color:${GREY};">and ${more} more</td></tr>` : '';
  return `<h2 style="margin:20px 0 4px 0;font-size:15px;">${escapeHtml(title)} (${rows.length})</h2>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${shown.map(rowHtml).join('')}${moreRow}</table>`;
}

function rowText(r: LowStockDigestRow): string {
  const parts = [`on hand ${signed(r.onHand, '-')}`, r.reorderPoint === null ? 'no reorder point' : `reorder at ${r.reorderPoint}`, `on order ${r.onOrder}`];
  if (r.supplierName) parts.push(r.supplierName);
  return `- ${r.name} (${r.sku}): ${parts.join(', ')}`;
}

function sectionText(title: string, rows: readonly LowStockDigestRow[]): string[] {
  if (!rows.length) return [];
  const shown = rows.slice(0, LOW_STOCK_DIGEST_MAX_ROWS);
  const more = rows.length - shown.length;
  return [`${title} (${rows.length})`, ...shown.map(rowText), ...(more > 0 ? [`and ${more} more`] : []), ''];
}

export function lowStockDigestEmail(i: LowStockDigestEmailInput): RenderedEmail {
  const total = i.negative.length + i.low.length;
  const shopSubject = subjectSafe(i.shopName, 'Your shop');
  const subject = `${shopSubject}: ${total} ${total === 1 ? 'product' : 'products'} low on stock`;
  const preheader = [i.negative.length ? `${i.negative.length} used on tickets but not in stock` : null, i.low.length ? `${i.low.length} low` : null]
    .filter(Boolean)
    .join(' · ');
  const links = lowStockDigestLinks(i.appUrl);
  const e = escapeHtml;
  const bodyHtml = [
    `<p style="margin:0 0 12px 0;">Good morning,</p>`,
    `<p style="margin:0;">Here's what needs ordering at <strong>${e(i.shopName)}</strong> today (${e(i.dateText)}).</p>`,
    sectionHtml('Used on tickets but not in stock', i.negative),
    sectionHtml('Low stock', i.low),
  ]
    .filter(Boolean)
    .join('\n');
  const footerHtml = `You get this because you're an owner or manager at ${e(i.shopName)}. Turn it off in My profile → Email: <a href="${e(links.profile)}" style="color:#1f4fd1;">${e(links.profile)}</a><br>Sent by RepairOS`;
  const html = emailLayout({
    preheader,
    bodyHtml,
    buttons: [
      { label: 'Open low stock', url: links.open },
      { label: 'Create purchase orders', url: links.createPos, variant: 'secondary' },
    ],
    footerHtml,
  });
  const text = [
    'Good morning,',
    '',
    `Here's what needs ordering at ${i.shopName} today (${i.dateText}).`,
    '',
    ...sectionText('Used on tickets but not in stock', i.negative),
    ...sectionText('Low stock', i.low),
    'Open low stock:',
    links.open,
    '',
    'Create purchase orders:',
    links.createPos,
    '',
    `You get this because you're an owner or manager at ${i.shopName}. Turn it off in My profile → Email: ${links.profile}`,
    '',
    '— Sent by RepairOS',
  ].join('\n');
  return { subject, html, text };
}
