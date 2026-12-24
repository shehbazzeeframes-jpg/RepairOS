import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PAPER_SIZES, renderSalesDocument, SAMPLE_SALES_DOCUMENTS } from './index';

/**
 * Sprint 5 documents in the preinstalled Playwright Chromium: nothing overflows the 72 mm thermal column or the page
 * width, amounts never wrap (PR1.3), and nothing is fetched (CSP: data: images only).
 */

const MM_TO_PX = 96 / 25.4;
const SHOTS = process.env.PRINT_SHOTS_DIR;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

describe('sales documents render cleanly', () => {
  for (const s of SAMPLE_SALES_DOCUMENTS) {
    it(s.id, async () => {
      const size = PAPER_SIZES[s.paper];
      const width = Math.round(size.widthMm * MM_TO_PX);
      const context = await browser.newContext({ viewport: { width, height: Math.round((size.heightMm ?? 297) * MM_TO_PX) } });
      const page = await context.newPage();
      const requests: string[] = [];
      await page.route('**/*', async (route) => {
        requests.push(route.request().url());
        await route.abort();
      });
      await page.emulateMedia({ media: 'print' });
      await page.setContent(renderSalesDocument(s.data, { paper: s.paper }));
      const r = await page.evaluate(() => {
        const doc = document.documentElement;
        const amounts = [...document.querySelectorAll('.amt')].filter((el) => el.textContent?.trim());
        const wrapped = amounts.filter((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return range.getClientRects().length > 1;
        }).length;
        return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, wrapped };
      });
      expect(r.scrollWidth).toBeLessThanOrEqual(r.clientWidth + 1);
      expect(r.wrapped).toBe(0);
      expect(requests).toEqual([]);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${s.id}.png`, fullPage: true });
      await context.close();
    });
  }
});
