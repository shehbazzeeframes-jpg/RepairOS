import { NextResponse, type NextRequest } from 'next/server';
import { newNonce, publicCsp } from '@/lib/csp';
import { INTERNAL_HEADER_NAMES, PUBLIC_SEARCH_HEADER } from '@/lib/public-ssr';
import { publicQuery } from '@/lib/public-status';

/**
 * Runs before Next's rewrites.
 * - `/api/*` (proxied to the API by next.config.ts) never carries a browser's own `X-RepairOS-Client-IP` /
 *   `X-RepairOS-Internal` (decision H1): only the server-side loader may send them.
 * - `/s/*` and `/u/*` (public pages) get a per-request nonce CSP (review M6). Next reads the nonce from the
 *   request's CSP header and puts it on its scripts; the pages are dynamically rendered.
 */
export function proxy(request: NextRequest) {
  const incoming = request.headers;
  const isPublicPage = /^\/[su]\//.test(request.nextUrl.pathname);
  if (!isPublicPage && !INTERNAL_HEADER_NAMES.some((h) => incoming.has(h))) return NextResponse.next();
  const headers = new Headers(incoming);
  for (const h of INTERNAL_HEADER_NAMES) headers.delete(h);
  if (!isPublicPage) return NextResponse.next({ request: { headers } });

  const csp = publicCsp(newNonce(), { dev: process.env.NODE_ENV === 'development' });
  headers.set('Content-Security-Policy', csp);
  const sp = request.nextUrl.searchParams;
  headers.set(PUBLIC_SEARCH_HEADER, publicQuery({ v: sp.get('v'), q: sp.get('q') }));
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: ['/api/:path*', '/s/:path*', '/u/:path*'],
};
