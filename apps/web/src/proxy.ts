import { NextResponse, type NextRequest } from 'next/server';
import { pageSecurity } from '@/lib/csp';
import { INTERNAL_HEADER_NAMES, PUBLIC_SEARCH_HEADER } from '@/lib/public-ssr';
import { publicQuery } from '@/lib/public-status';
import { isIndexable } from '@/lib/site/config';
import { SITE_PREFIX, hasSessionCookie, isSitePath, requestRegion, siteRewritePath } from '@/lib/site/variant';

/**
 * Runs before Next's rewrites, on every request except static assets (see `config.matcher`).
 * - `/api/*` (proxied to the API by next.config.ts) never carries a browser's own `X-RepairOS-Client-IP` /
 *   `X-RepairOS-Internal` (decision H1): only the server-side loader may send them. The API sets its own headers.
 *   No page ever receives them either.
 * - Sprint 7 site (G23, U4): `/` without a session cookie, `/features`, `/pricing`, `/early-access`, `/legal/*` and
 *   `/help/*` are rewritten to their prebuilt variant (signed in or out × pricing region). The cookie's presence is
 *   all that is read; the app's own auth check still decides access. Site responses get `noindex` until the site
 *   is public (G24). Direct requests for the internal `/site/*` paths are 404.
 * - Every page gets a CSP (Sprint 7 S8, review SEC-05; `pageSecurity` in lib/csp.ts), chosen for the page actually
 *   rendered (the rewrite target): a per-request nonce for the app and the public pages (Next reads the nonce from
 *   the request's CSP header and puts it on its scripts), a no-nonce policy for the prebuilt site variants. Video
 *   frames (youtube-nocookie, Vimeo) are allowed on `/help/*` only (U10, S8.2); app pages send `frame-src 'none'`. Report-Only until CSP_MODE=enforce; `/s/*` and `/u/*` are always
 *   enforced. The other security headers (HSTS, nosniff, Referrer-Policy, X-Frame-Options, Permissions-Policy) come
 *   from next.config.ts `headers()`, for every path.
 */
export function proxy(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;
  const incoming = request.headers;

  if (pathname.startsWith('/api/') || pathname === '/api') {
    if (!INTERNAL_HEADER_NAMES.some((h) => incoming.has(h))) return NextResponse.next();
    return NextResponse.next({ request: { headers: cleanHeaders(incoming) } });
  }
  if (pathname === SITE_PREFIX || pathname.startsWith(`${SITE_PREFIX}/`)) {
    return NextResponse.rewrite(new URL('/__not-found', request.url), { status: 404 });
  }

  const headers = cleanHeaders(incoming);
  const signedIn = hasSessionCookie(request.cookies.getAll().map((c) => c.name));
  if (isSitePath(pathname) && !(pathname === '/' && signedIn)) {
    const region = requestRegion(searchParams.get('region'), incoming.get('x-vercel-ip-country'));
    const target = request.nextUrl.clone();
    target.pathname = siteRewritePath(pathname, { signedIn, region });
    const response = securePage(request, headers, target);
    if (!isIndexable()) response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return response;
  }
  return securePage(request, headers);
}

function cleanHeaders(incoming: Headers): Headers {
  const headers = new Headers(incoming);
  for (const h of INTERNAL_HEADER_NAMES) headers.delete(h);
  return headers;
}

/**
 * The page response with its CSP. `requestHeaders` are the (already cleaned) headers passed to the render;
 * `rewriteTo` is the U4 rewrite target, if any (the CSP follows the target).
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
