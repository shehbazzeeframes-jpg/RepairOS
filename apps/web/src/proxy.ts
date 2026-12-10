import { NextResponse, type NextRequest } from 'next/server';
import { INTERNAL_HEADER_NAMES } from '@/lib/public-ssr';

/**
 * Runs before Next's rewrites. API calls proxied by `/api/:path*` (next.config.ts) never carry a browser's own
 * `X-RepairOS-Client-IP` / `X-RepairOS-Internal` (decision H1): only the server-side loader may send them.
 */
export function proxy(request: NextRequest) {
  const incoming = request.headers;
  if (!INTERNAL_HEADER_NAMES.some((h) => incoming.has(h))) return NextResponse.next();
  const headers = new Headers(incoming);
  for (const h of INTERNAL_HEADER_NAMES) headers.delete(h);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ['/api/:path*', '/s/:path*', '/u/:path*'],
};
