import type { Page } from '@playwright/test';

/** Draws a zig-zag on the signature pad inside `scope` (same stroke as the Sprint 3 tests). */
export async function signPad(page: Page, scope: ReturnType<Page['getByRole']>) {
  await page.waitForTimeout(300); // let the dialog finish opening before measuring the pad
  const box = (await scope.locator('canvas').boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(box.x + 20 + i * 35, box.y + 20 + (i % 2) * 100, { steps: 4 });
  await page.mouse.up();
}
