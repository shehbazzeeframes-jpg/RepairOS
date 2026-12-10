/**
 * The web server's own API calls (server-side render of the public page) go to the stand-in in `ssr-api.mjs`.
 * Tests script its answer per token and read back the headers the web server sent.
 */
const PORT = Number(process.env.E2E_PORT ?? 3100);
export const SSR_API_PORT = Number(process.env.E2E_SSR_API_PORT ?? PORT + 1);
/** 32+ characters: `next start` runs with NODE_ENV=production, where the web (like the API) refuses shorter ones. */
export const SSR_SECRET = 'e2e-internal-ssr-secret-0123456789abcdef';
const base = `http://127.0.0.1:${SSR_API_PORT}`;

/** The next server-side GET /api/public/s/<token> answers `status` with `body`. */
export async function scriptSsr(token: string, status: number, body: unknown): Promise<void> {
  const res = await fetch(`${base}/__ssr/${token}`, { method: 'PUT', body: JSON.stringify({ status, body }) });
  if (!res.ok) throw new Error(`ssr-api: ${res.status}`);
}

/** Requests the web server made for `token` since it was scripted. */
export async function ssrRequests(token: string): Promise<{ url: string; headers: Record<string, string> }[]> {
  const res = await fetch(`${base}/__ssr/${token}`);
  return ((await res.json()) as { requests: { url: string; headers: Record<string, string> }[] }).requests;
}

/** A fresh valid-looking token (22 chars) so parallel tests never share a script. */
export function ssrToken(seed: string): string {
  return `${seed.replace(/[^A-Za-z0-9]/g, '')}${Math.random().toString(36).slice(2)}xxxxxxxxxxxxxxxxxxxxxx`.slice(0, 22);
}
