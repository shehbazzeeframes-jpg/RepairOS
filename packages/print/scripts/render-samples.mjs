// Renders the sample receipts and labels (src/samples.ts) to PNG and PDF in docs/screens/sprint3/print-samples/.
// Uses the preinstalled Playwright Chromium (never runs `playwright install`). Run: pnpm --filter @repairos/print samples
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PAPER_SIZES, renderDeviceLabel, renderIntakeReceipt, SAMPLE_LABELS, SAMPLE_RECEIPTS } from '../dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', '..', '..', 'docs', 'screens', 'sprint3', 'print-samples');
const MM_TO_PX = 96 / 25.4;

/** A hand-drawn-looking signature as a PNG data URL (what the web signature pad will produce). */
async function signaturePng(page) {
  await page.setViewportSize({ width: 320, height: 100 });
  await page.setContent(
    `<html><body style="margin:0;background:transparent"><svg id="s" width="320" height="100" xmlns="http://www.w3.org/2000/svg">
<path d="M14 70 C 30 20, 46 20, 40 62 S 60 86, 74 46 C 80 30, 88 32, 86 58 C 85 72, 98 70, 108 50 C 116 36, 122 40, 120 60 C 119 74, 134 72, 146 52 C 154 40, 160 46, 158 62 C 170 40, 186 36, 190 58 C 193 74, 208 64, 222 48 C 236 34, 250 44, 244 60 C 262 52, 284 46, 306 40" fill="none" stroke="#1b2a6b" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M60 80 C 120 74, 200 72, 290 66" fill="none" stroke="#1b2a6b" stroke-width="2" stroke-linecap="round"/></svg></body></html>`,
  );
  const png = await page.locator('#s').screenshot({ omitBackground: true });
  return `data:image/png;base64,${png.toString('base64')}`;
}

/** What the print flow does for thermal paper: measure the roll, then print one page of exactly that length. */
async function rollLength(browser, html) {
  const page = await browser.newPage({ viewport: { width: Math.round(80 * MM_TO_PX), height: 800 } });
  await page.emulateMedia({ media: 'print' });
  await page.setContent(html);
  const px = await page.locator('.roll').evaluate((el) => el.getBoundingClientRect().height);
  await page.close();
  return px / MM_TO_PX;
}

async function capture(browser, id, html, paper, scale) {
  const size = PAPER_SIZES[paper];
  const width = Math.round(size.widthMm * MM_TO_PX);
  // Labels: exactly one label. Receipts: the whole document (fullPage).
  const height = size.heightMm && size.heightMm < 50 ? Math.round(size.heightMm * MM_TO_PX) : 200;
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale });
  const page = await context.newPage();
  await page.emulateMedia({ media: 'print' });
  await page.setContent(html, { waitUntil: 'load' });
  const png = await page.screenshot({ fullPage: height === 200 });
  if (height === 200) {
    const contentPx = await page.evaluate(() => document.body.scrollHeight);
    process.stdout.write(`  ${id}: content ${(contentPx / MM_TO_PX).toFixed(1)} mm (page ${size.heightMm ?? 'roll'} mm)\n`);
  }
  await writeFile(join(outDir, `${id}.png`), png);
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
  await writeFile(join(outDir, `${id}.pdf`), pdf);
  await context.close();
  process.stdout.write(`wrote ${id}.png and ${id}.pdf\n`);
}

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const signature = await signaturePng(page);
  await page.close();
  for (const s of SAMPLE_RECEIPTS) {
    // US and UK customers signed on the tablet; the PK sample prints a blank line to sign on paper.
    const input = s.id.startsWith('pk') ? s.input : { ...s.input, signature: { ...s.input.signature, imageDataUrl: signature } };
    let thermalLengthMm;
    if (s.paper === 'thermal-80mm') thermalLengthMm = await rollLength(browser, renderIntakeReceipt(input, { paper: s.paper }));
    await capture(browser, s.id, renderIntakeReceipt(input, { paper: s.paper, thermalLengthMm }), s.paper, s.paper === 'thermal-80mm' ? 3 : 2);
  }
  for (const s of SAMPLE_LABELS) {
    await capture(browser, s.id, renderDeviceLabel(s.input, { size: s.size }), s.size, 6);
  }
} finally {
  await browser.close();
}
