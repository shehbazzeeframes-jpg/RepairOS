/**
 * Content Security Policy for the public pages /s/* and /u/* (review M6). A fresh nonce per request; Next adds it to
 * its own scripts (it reads the nonce from the request's CSP header), and 'strict-dynamic' lets those load the rest.
 *
 * style-src keeps 'unsafe-inline': Astryx's `Theme` injects its theme rules in a runtime <style> element (no nonce
 * support) and its components set inline `style` attributes (layout tokens), which a nonce can't cover. Scripts,
 * where XSS matters, stay nonce-only.
 */

const origin = (raw: string | undefined): string | null => {
  const v = raw?.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
};

/**
 * Where signed photo and logo URLs point (same variables as `@repairos/storage`): STORAGE_PUBLIC_BASE_URL; for S3/R2
 * the endpoint and its virtual-hosted bucket host; AWS S3 without an endpoint, the bucket's AWS hosts. Local-disk
 * files are served through this app's own `/api` (covered by 'self').
 */
export function storageImgSources(env: Record<string, string | undefined> = process.env): string[] {
  const out = new Set<string>();
  const base = origin(env.STORAGE_PUBLIC_BASE_URL);
  if (base) out.add(base);
  const bucket = env.S3_BUCKET?.trim();
  const account = env.R2_ACCOUNT_ID?.trim();
  const endpoint = origin(env.S3_ENDPOINT) ?? (account ? `https://${account}.r2.cloudflarestorage.com` : null);
  if (endpoint) {
    out.add(endpoint);
    if (bucket && /^[a-z0-9.-]+$/.test(bucket)) {
      const u = new URL(endpoint);
      out.add(`${u.protocol}//${bucket}.${u.host}`);
    }
  } else if (env.STORAGE_PROVIDER?.trim().toLowerCase() === 's3' && bucket && /^[a-z0-9.-]+$/.test(bucket)) {
    const region = env.S3_REGION?.trim();
    out.add(`https://${bucket}.s3.amazonaws.com`);
    if (region && region !== 'auto' && /^[a-z0-9-]+$/.test(region)) out.add(`https://${bucket}.s3.${region}.amazonaws.com`);
  }
  return [...out];
}

export function publicCsp(nonce: string, opts: { dev?: boolean; imgSources?: string[] } = {}): string {
  const img = ["'self'", 'data:', ...(opts.imgSources ?? storageImgSources())].join(' ');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${opts.dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${img}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

/** 128 random bits, base64. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
