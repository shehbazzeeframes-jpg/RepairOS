import { defineConfig } from 'tsup';

export default defineConfig({
  // main.ts: long-running server (local, Docker, any VM). serverless.ts: Vercel Functions (apps/api/api/*.js).
  entry: ['src/main.ts', 'src/serverless.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  sourcemap: true,
});
