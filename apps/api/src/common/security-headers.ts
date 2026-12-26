import type { HelmetOptions } from 'helmet';

/**
 * Sprint 7 S8 / review SEC-05: response headers of the API. Every API response is JSON or a file download (photos,
 * CSV, ZIP), never a page, so the CSP is "nothing may load or run" plus `sandbox`: an uploaded file opened directly
 * can't run script on our origin (S6.2). Public routes add `PUBLIC_RESPONSE_HEADERS` on top (no-store, noindex).
 */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox";

/** Same list as the web app (story S8.1); the API itself never uses these features. */
export const PERMISSIONS_POLICY = 'camera=(self), microphone=(), geolocation=(), payment=()';

export function apiSecurityHeaders(nodeEnv: string): HelmetOptions {
  const production = nodeEnv !== 'development' && nodeEnv !== 'test';
  return {
    contentSecurityPolicy: { useDefaults: false, directives: { 'default-src': ["'none'"], 'frame-ancestors': ["'none'"], 'base-uri': ["'none'"], 'form-action': ["'none'"], sandbox: [] } },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    // HSTS only where the API is served over https for real (production builds, incl. staging).
    strictTransportSecurity: production ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    xContentTypeOptions: true,
  };
}
