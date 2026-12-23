import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PAPER_SIZES, renderProductLabels, renderPurchaseOrder, SAMPLE_PRODUCT_LABELS, SAMPLE_PURCHASE_ORDERS, type LabelSize, type ReceiptPaper } from './index';

/**
 * Sprint 4 templates in the preinstalled Playwright Chromium: product labels print one label per page without
 * overflow in both sizes; purchase orders print on A4/Letter, a long order flows onto more pages, nothing is fetched.
 */

const MM_TO_PX = 96 / 25.4;
const PT_PER_MM = 72 / 25.4;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

async function measure(html: string, paper: ReceiptPaper | LabelSize) {
  const size = PAPER_SIZES[paper];
  const width = Math.round(size.widthMm * MM_TO_PX);
  const height = Math.round((size.heightMm ?? 297) * MM_TO_PX);
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const requests: string[] = [];
  await page.route('**/*', async (route) => {
    requests.push(route.request().url());
    await route.abort();
  });
  await page.emulateMedia({ media: 'print' });
  await page.setContent(html, { waitUntil: 'load' });
  const result = await page.evaluate(
    ({ w, h, labels }) => {
      const overflowX: string[] = [];
      const overflowY: string[] = [];
      const boxes = labels ? Array.from(document.querySelectorAll('.plabel')) : [];
      for (const el of Array.from(document.body.querySelectorAll('*'))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const name = `${el.tagName.toLowerCase()}.${(el.getAttribute('class') ?? '').replace(/\s+/g, '.')}`;
        if (el.closest('.watermark')) continue;
        if (r.right > w + 0.5 || r.left < -0.5) overflowX.push(`${name} ${Math.round(r.left)}..${Math.round(r.right)} > ${w}`);
        if (labels) {
          // every element must stay inside its own label box
          const box = el.closest('.plabel');
          if (box && el !== box) {
            const b = box.getBoundingClientRect();
            if (r.bottom > b.bottom + 0.5) overflowY.push(`${name} bottom ${Math.round(r.bottom)} > ${Math.round(b.bottom)}`);
          }
        }
      }
      for (const b of boxes) if (Math.abs(b.getBoundingClientRect().height - h) > 1) overflowY.push(`label height ${b.getBoundingClientRect().height} != ${h}`);
      return { overflowX, overflowY };
    },
    { w: width, h: height, labels: size.heightMm !== null && size.heightMm < 50 },
  );
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
  await context.close();
  return { ...result, requests, pdf };
}

function pdfPages(pdf: Buffer): { count: number; widthMm: number; heightMm: number } {
  const text = pdf.toString('latin1');
  const count = (text.match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;
  const box = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(text);
  return { count, widthMm: Number(box?.[1]) / PT_PER_MM, heightMm: Number(box?.[2]) / PT_PER_MM };
}

describe.each(SAMPLE_PRODUCT_LABELS)('product labels $id in Chromium', ({ items, size, locale }) => {
  it('one label per page, exact label size, nothing overflows', async () => {
    const m = await measure(renderProductLabels(items, { size, locale }), size);
    expect(m.requests).toEqual([]);
    expect(m.overflowX).toEqual([]);
    expect(m.overflowY).toEqual([]);
    const p = pdfPages(m.pdf);
    expect(p.count).toBe(items.reduce((n, i) => n + i.copies, 0));
    expect(p.widthMm).toBeCloseTo(PAPER_SIZES[size].widthMm, 0);
    expect(p.heightMm).toBeCloseTo(PAPER_SIZES[size].heightMm as number, 0);
  });
});

describe('product labels: long names never push the barcode off the label', () => {
  const long = 'Supercalifragilistic expialidocious replacement screen assembly with frame and adhesive '.repeat(3);
  it.each(['2x1in', '57x32mm'] as const)('%s', async (size) => {
    const m = await measure(
      renderProductLabels([{ name: long, sku: 'P-1234567890-LONG-SKU-TEXT-HERE', barcodeValue: 'P-12345', price: { amountMinor: 99999900, currency: 'PKR', suffix: '+ tax' }, copies: 1 }], { size, locale: 'en-PK' }),
      size,
    );
    expect(m.overflowX).toEqual([]);
    expect(m.overflowY).toEqual([]);
  });
});

describe.each(SAMPLE_PURCHASE_ORDERS)('purchase order $id in Chromium', ({ input, paper }) => {
  it('prints on one page of the right size without overflow or requests', async () => {
    const m = await measure(renderPurchaseOrder(input, { paper }), paper);
    expect(m.requests).toEqual([]);
    expect(m.overflowX).toEqual([]);
    const p = pdfPages(m.pdf);
    expect(p.count).toBe(1);
    expect(p.widthMm).toBeCloseTo(PAPER_SIZES[paper].widthMm, 0);
    expect(p.heightMm).toBeCloseTo(PAPER_SIZES[paper].heightMm as number, 0);
  });
});

describe('purchase order with 200 lines', () => {
  it('flows onto several pages without overflowing the width', async () => {
    const base = SAMPLE_PURCHASE_ORDERS[0]!.input;
    const lines = Array.from({ length: 200 }, (_, i) => ({
      supplierSku: `SUP-${i}-WITH-A-LONG-SUPPLIER-CODE`,
      sku: `P-${String(i).padStart(5, '0')}`,
      description: `Replacement part number ${i} with a fairly long description that wraps`,
      quantity: 99_999,
      unitCostMinor: 99_999_99,
      lineTotalMinor: 99_999 * 99_999_99,
    }));
    const m = await measure(renderPurchaseOrder({ ...base, lines, totalMinor: lines.reduce((n, l) => n + l.lineTotalMinor, 0) }, { paper: 'a4' }), 'a4');
    expect(m.overflowX).toEqual([]);
    expect(pdfPages(m.pdf).count).toBeGreaterThan(3);
  });
});
