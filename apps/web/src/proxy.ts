import { NextResponse, type NextRequest } from 'next/server';
import { pageSecurity } from '@/lib/csp';
import { INTERNAL_HEADER_NAMES, PUBLIC_SEARCH_HEADER } from '@/lib/public-ssr';
import { publicQuery } from '@/lib/public-status';

/**
 * Runs before Next's rewrites, on every request except static assets (see `config.matcher`).
 * - `/api/*` (proxied to the API by next.config.ts) never carries a browser's own `X-RepairOS-Client-IP` /
 *   `X-RepairOS-Internal` (decision H1): only the server-side loader may send them. The API sets its own headers.
 * - Every page gets a CSP (Sprint 7 S8, review SEC-05; `pageSecurity` in lib/csp.ts): a per-request nonce for the app
 *   and the public pages (Next reads the nonce from the request's CSP header and puts it on its scripts), a
 *   no-nonce policy for prebuilt pages. Report-Only until CSP_MODE=enforce; `/s/*` and `/u/*` are always enforced.
 *   The other security headers (HSTS, nosniff, Referrer-Policy, X-Frame-Options, Permissions-Policy) come from
 *   next.config.ts `headers()`.
 *
 * Tech lead U4: when the site work rewrites `/` and site pages to prebuilt variants, build the rewrite target first and
 * pass it as `rewriteTo`: the CSP is chosen for the page that is actually rendered.
 */
export function proxy(request: NextRequest) {
  const incoming = request.headers;
  const path = request.nextUrl.pathname;
  const headers = new Headers(incoming);
  for (const h of INTERNAL_HEADER_NAMES) headers.delete(h);

  if (path.startsWith('/api/') || path === '/api') {
    if (!INTERNAL_HEADER_NAMES.some((h) => incoming.has(h))) return NextResponse.next();
    return NextResponse.next({ request: { headers } });
  }
  return securePage(request, headers);
}

/**
 * The page response with its CSP. `requestHeaders` are the (already cleaned) headers passed to the render;
 * `rewriteTo` is the U4 rewrite target, if any.
 */
export function securePage(request: NextRequest, requestHeaders: Headers, rewriteTo?: URL): NextResponse {
  const target = rewriteTo?.pathname ?? request.nextUrl.pathname;
  const sec = pageSecurity(target);
  // Next looks for the nonce in either CSP request header; the request side is never sent to the browser.
  if (sec.nonce) requestHeaders.set('Content-Security-Policy', sec.policy);
  if (sec.kind === 'public') {
    const sp = request.nextUrl.searchParams;
    requestHeaders.set(PUBLIC_SEARCH_HEADER, publicQuery({ v: sp.get('v'), q: sp.get('q') }));
  }
  const init = { request: { headers: requestHeaders } };
  const response = rewriteTo ? NextResponse.rewrite(rewriteTo, init) : NextResponse.next(init);
  response.headers.set(sec.header, sec.policy);
  return response;
}

export const config = {
  // Everything but build assets and files with an extension in /public (images, robots.txt, favicon…).
  matcher: ['/((?!_next/static|_next/image|favicon\\.ico|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp|avif|txt|xml|webmanifest|woff2?)$).*)'],
};
