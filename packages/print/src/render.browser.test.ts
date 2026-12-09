import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PAPER_SIZES, renderDeviceLabel, renderIntakeReceipt, SAMPLE_LABELS, SAMPLE_RECEIPTS, type IntakeReceiptInput, type LabelSize, type ReceiptPaper } from './index';

/**
 * Renders every template in the preinstalled Playwright Chromium (never `playwright install`) and checks the
 * printed page size, that nothing overflows the page width (labels: nor the height), that no request leaves the
 * page, and the page count of the PDFs.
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

interface Measured {
  pdf: Buffer;
  requests: string[];
  overflowX: string[];
  overflowY: string[];
  scrollWidth: number;
  /** Height of the thermal roll content in mm (0 for other papers). */
  rollMm: number;
}

async function measure(html: string, paper: ReceiptPaper | LabelSize): Promise<Measured> {
  const size = PAPER_SIZES[paper];
  const width = Math.round(size.widthMm * MM_TO_PX);
  const height = size.heightMm ? Math.round(size.heightMm * MM_TO_PX) : 1000;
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
    ({ w, h, checkY }) => {
      const overflowX: string[] = [];
      const overflowY: string[] = [];
      for (const el of Array.from(document.body.querySelectorAll('*'))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const name = `${el.tagName.toLowerCase()}.${(el.getAttribute('class') ?? '').replace(/\s+/g, '.')}`;
        if (r.right > w + 0.5 || r.left < -0.5) overflowX.push(`${name} ${Math.round(r.left)}..${Math.round(r.right)} > ${w}`);
        if (checkY && r.bottom > h + 0.5) overflowY.push(`${name} bottom ${Math.round(r.bottom)} > ${h}`);
      }
      const roll = document.querySelector('.roll');
      return { overflowX, overflowY, scrollWidth: document.documentElement.scrollWidth, rollPx: roll ? roll.getBoundingClientRect().height : 0 };
    },
    { w: width, h: height, checkY: size.heightMm !== null && size.heightMm < 50 },
  );
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
  await context.close();
  const { rollPx, ...rest } = result;
  return { pdf, requests, ...rest, rollMm: rollPx / MM_TO_PX };
}

function pdfPages(pdf: Buffer): { count: number; widthMm: number; heightMm: number } {
  const text = pdf.toString('latin1');
  const count = (text.match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;
  const box = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(text);
  return { count, widthMm: Number(box?.[1]) / PT_PER_MM, heightMm: Number(box?.[2]) / PT_PER_MM };
}

describe.each(SAMPLE_RECEIPTS)('receipt $id in Chromium', ({ input, paper }) => {
  it('prints on the right page size, on one page, without overflow or network requests', async () => {
    let m = await measure(renderIntakeReceipt(input, { paper }), paper);
    let expectedHeight = PAPER_SIZES[paper].heightMm ?? 297;
    if (paper === 'thermal-80mm') {
      // The print flow: measure the roll once, then print with that page length (one continuous page).
      expectedHeight = Math.ceil(m.rollMm);
      m = await measure(renderIntakeReceipt(input, { paper, thermalLengthMm: m.rollMm }), paper);
    }
    expect(m.requests).toEqual([]);
    expect(m.overflowX).toEqual([]);
    expect(m.scrollWidth).toBeLessThanOrEqual(Math.round(PAPER_SIZES[paper].widthMm * MM_TO_PX));
    const pages = pdfPages(m.pdf);
    expect(pages.widthMm).toBeCloseTo(PAPER_SIZES[paper].widthMm, 0);
    expect(pages.heightMm).toBeCloseTo(expectedHeight, 0);
    expect(pages.count).toBe(1);
  });
});

describe.each(SAMPLE_LABELS)('label $id in Chromium', ({ input, size }) => {
  it('fits exactly one label', async () => {
    const m = await measure(renderDeviceLabel(input, { size }), size);
    expect(m.requests).toEqual([]);
    expect(m.overflowX).toEqual([]);
    expect(m.overflowY).toEqual([]);
    const pages = pdfPages(m.pdf);
    expect(pages.count).toBe(1);
    expect(pages.widthMm).toBeCloseTo(PAPER_SIZES[size].widthMm, 0);
    expect(pages.heightMm).toBeCloseTo(PAPER_SIZES[size].heightMm as number, 0);
  });
});

describe('stress: long, unbroken user text never widens the page', () => {
  const long = 'Supercalifragilisticexpialidocious'.repeat(6);
  const base = SAMPLE_RECEIPTS[2]!.input;
  const input: IntakeReceiptInput = {
    ...base,
    shop: { ...base.shop, name: long, addressLines: [long], phone: long },
    customer: { name: long, phone: long, email: `${long}@example.com` },
    device: { ...base.device, name: long, imei: long },
    issues: [long],
    checklist: [{ label: long, result: 'fail', note: long }],
    accessories: [long],
    conditionNotes: long,
    terms: long,
    footer: long,
    quote: { ...(base.quote as NonNullable<IntakeReceiptInput['quote']>), lines: [{ description: long, detail: long, quantity: 12, unitPrice: 99999900, amount: 1199998800 }] },
  };

  it.each(['thermal-80mm', 'a4', 'letter'] as const)('%s', async (paper) => {
    const m = await measure(renderIntakeReceipt(input, { paper }), paper);
    expect(m.overflowX).toEqual([]);
  });

  it.each(['2x1in', '57x32mm'] as const)('label %s', async (size) => {
    const m = await measure(
      renderDeviceLabel({ ...SAMPLE_LABELS[0]!.input, ticketNumber: 'T-1234567', customerName: long, deviceName: long, issue: long, shop: { ...SAMPLE_LABELS[0]!.input.shop, name: long } }, { size }),
      size,
    );
    expect(m.overflowX).toEqual([]);
    expect(m.overflowY).toEqual([]);
  });

  it('an injected external image is blocked and never requested', async () => {
    const html = renderIntakeReceipt(base, { paper: 'a4' }).replace('</body>', '<img src="https://tracker.example/p.png"></body>');
    const m = await measure(html, 'a4');
    // CSP (img-src data:) stops the fetch before it reaches the network.
    expect(m.requests).toEqual([]);
  });
});
