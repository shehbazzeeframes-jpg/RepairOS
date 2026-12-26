import type { NextConfig } from 'next';

// Next bakes rewrite destinations in at build time, so API_URL must be set when building.
const apiUrl = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // e2e builds into its own folder (with a dead API_URL) so it never replaces the normal build.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  transpilePackages: ['@repairos/contracts'],
  // Sprint 7 §6.3: the Node Sentry SDK (OpenTelemetry inside) runs unbundled on the server.
  serverExternalPackages: ['@sentry/node', '@repairos/observability'],
  // Several root layouts ((main), s/[token], u/[token]): unmatched URLs use app/global-not-found.tsx.
  experimental: { globalNotFound: true },
  // Sprint 7 S8 / SEC-05: security headers on every response (the CSP itself is per request, from proxy.ts). Later
  // entries win for the same key, so the public pages' stricter Referrer-Policy below overrides the default.
  // Public status and unsubscribe pages (SEC1.5): never cached, never indexed, no referrer.
  async headers() {
    const everyResponse = [
      // `next build` runs with NODE_ENV=production; browsers ignore HSTS on plain-http localhost.
      ...(process.env.NODE_ENV === 'production' ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }] : []),
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(), payment=()' },
    ];
    const headers = [
      { key: 'Cache-Control', value: 'no-store' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
    ];
    return [
      { source: '/:path*', headers: everyResponse },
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
