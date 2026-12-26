import { defineConfig, devices } from '@playwright/test';
import { SSR_API_PORT, SSR_SECRET } from './tests/support/ssr';

const PORT = Number(process.env.E2E_PORT ?? 3100);
const baseURL = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`;

/**
 * Every browser /api/** call is mocked with page.route (see tests/support/mock-api.ts), so the
 * web app runs on its own. API_URL points at a stand-in (tests/support/ssr-api.mjs) that answers
 * only what a test scripted for the server-side public page load, and 502 to everything else, so
 * an unmocked call still fails loudly.
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL,
    trace: 'off',
    deviceScaleFactor: 1,
    // Astryx skips its enter/exit animations, so clicks never race a moving popover (BK2).
    reducedMotion: 'reduce',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: /screenshots\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
      },
    },
    {
      name: 'screenshots',
      testMatch: /screenshots\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], deviceScaleFactor: 1 },
    },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : [
        {
          command: `node tests/support/ssr-api.mjs ${SSR_API_PORT}`,
          url: `http://127.0.0.1:${SSR_API_PORT}/__health`,
          reuseExistingServer: !process.env.CI,
          timeout: 10_000,
        },
        {
          command: `pnpm --filter @repairos/web build && pnpm --filter @repairos/web exec next start --port ${PORT}`,
          url: `${baseURL}/sign-in`,
          reuseExistingServer: !process.env.CI,
          timeout: 240_000,
          env: {
            API_URL: `http://127.0.0.1:${SSR_API_PORT}`,
            INTERNAL_SSR_SECRET: SSR_SECRET,
            // Signed photo URLs in the mocks; allowed by the public pages' CSP img-src.
            STORAGE_PUBLIC_BASE_URL: 'https://files.test',
            NEXT_DIST_DIR: '.next-e2e',
            NEXT_TELEMETRY_DISABLED: '1',
            // The dev outbox page is a 404 in production builds; the e2e build opts in.
            NEXT_PUBLIC_DEV_OUTBOX: '1',
            // Sprint 7 S8: every mocked spec (incl. print documents) runs under the ENFORCED page CSP, so a script
            // or style the policy would block fails a test instead of only filing a report in production.
            CSP_MODE: 'enforce',
          },
        },
      ],
});
