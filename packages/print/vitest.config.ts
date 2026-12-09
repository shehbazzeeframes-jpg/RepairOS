import { defineConfig } from 'vitest/config';

// Browser tests launch Chromium; give them room on slow CI machines.
export default defineConfig({ test: { testTimeout: 60_000, hookTimeout: 60_000 } });
