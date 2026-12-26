import { NextResponse, type NextRequest } from 'next/server';
import { newNonce, publicCsp } from '@/lib/csp';
import { INTERNAL_HEADER_NAMES, PUBLIC_SEARCH_HEADER } from '@/lib/public-ssr';
import { publicQuery } from '@/lib/public-status';
import { isIndexable } from '@/lib/site/config';
import {
  SITE_PREFIX,
  hasSessionCookie,
  isSitePath,
  requestRegion,
  siteRewritePath,
} from '@/lib/site/variant';

/**
 * Runs before Next's rewrites.
 * - `/api/*` (proxied to the API by next.config.ts) never carries a browser's own `X-RepairOS-Client-IP` /
 *   `X-RepairOS-Internal` (decision H1): only the server-side loader may send them.
 * - `/s/*` and `/u/*` (public pages) get a per-request nonce CSP (review M6). Next reads the nonce from the
 *   request's CSP header and puts it on its scripts; the pages are dynamically rendered.
 * - Sprint 7 site (G23, U4): `/` without a session cookie, `/features`, `/pricing`, `/early-access`, `/legal/*` and
 *   `/help/*` are rewritten to their prebuilt variant (signed in or out × pricing region). The cookie's presence is
 *   all that is read; the app's own auth check still decides access. Site responses get `noindex` until the site
 *   is public (G24). Direct requests for the internal `/site/*` paths are 404.
 */
export function proxy(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;
  if (pathname === SITE_PREFIX || pathname.startsWith(`${SITE_PREFIX}/`)) {
    return NextResponse.rewrite(new URL('/__not-found', request.url), { status: 404 });
  }
  const signedIn = hasSessionCookie(request.cookies.getAll().map((c) => c.name));
  if (isSitePath(pathname) && !(pathname === '/' && signedIn)) {
    const region = requestRegion(
      searchParams.get('region'),
      request.headers.get('x-vercel-ip-country'),
    );
    const target = request.nextUrl.clone();
    target.pathname = siteRewritePath(pathname, { signedIn, region });
    const response = NextResponse.rewrite(target);
    if (!isIndexable()) response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return response;
  }

  const incoming = request.headers;
  const isPublicPage = /^\/[su]\//.test(pathname);
  if (!isPublicPage && !INTERNAL_HEADER_NAMES.some((h) => incoming.has(h)))
    return NextResponse.next();
  const headers = new Headers(incoming);
  for (const h of INTERNAL_HEADER_NAMES) headers.delete(h);
  if (!isPublicPage) return NextResponse.next({ request: { headers } });

  const csp = publicCsp(newNonce(), { dev: process.env.NODE_ENV === 'development' });
  headers.set('Content-Security-Policy', csp);
  headers.set(
    PUBLIC_SEARCH_HEADER,
    publicQuery({ v: sp(searchParams, 'v'), q: sp(searchParams, 'q') }),
  );
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

function sp(params: URLSearchParams, key: string): string | null {
  return params.get(key);
}

export const config = {
  matcher: [
    '/api/:path*',
    '/s/:path*',
    '/u/:path*',
    '/',
    '/features',
    '/pricing',
    '/early-access',
    '/legal/:path*',
    '/help',
    '/help/:path*',
    '/site',
    '/site/:path*',
  ],
};
