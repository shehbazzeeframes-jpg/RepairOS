import type { NextConfig } from 'next';

// Next bakes rewrite destinations in at build time, so API_URL must be set when building.
const apiUrl = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // e2e builds into its own folder (with a dead API_URL) so it never replaces the normal build.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  transpilePackages: ['@repairos/contracts'],
  // Several root layouts ((main), s/[token], u/[token]): unmatched URLs use app/global-not-found.tsx.
  experimental: { globalNotFound: true },
  // Public status and unsubscribe pages (SEC1.5): never cached, never indexed, no referrer.
  async headers() {
    const headers = [
      { key: 'Cache-Control', value: 'no-store' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
    ];
    return [
      { source: '/s/:token', headers },
      { source: '/u/:token', headers },
    ];
  },
  async rewrites() {
    // The browser only ever talks to this origin, so Better Auth cookies stay first-party.
    return [{ source: '/api/:path*', destination: `${apiUrl}/api/:path*` }];
  },
};

export default nextConfig;
