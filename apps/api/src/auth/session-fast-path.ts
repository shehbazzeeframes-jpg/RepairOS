/**
 * PERF-01 / BF3: the per-request session check without Better Auth's `getSession` on the routine path.
 *
 * Better Auth's `getSession` reads the session and then the user (two statements, two pool checkouts) and the guard then
 * read the memberships in a third transaction. Here the signed session cookie is verified in process (the same HMAC-SHA256
 * over the token that better-call's `getSignedCookie` checks, with Better Auth's own secret and cookie names) and the
 * session, user and memberships are read in one batch transaction (`sessionWithMemberships`, @repairos/db).
 *
 * Anything that is not the routine case returns null, and the guard then calls Better Auth exactly as before, so its
 * behaviour stays the single source of truth for: no or badly signed cookie, a stale `session_data` cookie to clear,
 * unknown or expired session (Better Auth deletes it and clears the cookie), and a session due for its sliding-expiry
 * refresh (Better Auth updates it and sets the cookie). The fast path never writes and never sets a cookie.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { type SessionAuth, sessionWithMemberships, type PrismaClient } from '@repairos/db';
import type { BetterAuthOptions } from 'better-auth';
import type { Auth } from './auth';

interface FastPathConfig {
  secret: string;
  sessionCookie: string;
  sessionDataCookie: string;
  dontRememberCookie: string;
  expiresInSec: number;
  updateAgeSec: number;
  refreshDisabled: boolean;
  /** Options this path does not mirror: when set, always use Better Auth. */
  unsupported: boolean;
}

const configs = new WeakMap<object, Promise<FastPathConfig>>();

function fastPathConfig(auth: Auth): Promise<FastPathConfig> {
  let found = configs.get(auth);
  if (!found) {
    found = auth.$context.then((ctx) => {
      const options = ctx.options as BetterAuthOptions;
      const session = options.session ?? {};
      return {
        secret: ctx.secret,
        sessionCookie: ctx.authCookies.sessionToken.name,
        sessionDataCookie: ctx.authCookies.sessionData.name,
        dontRememberCookie: ctx.authCookies.dontRememberToken.name,
        expiresInSec: ctx.sessionConfig.expiresIn,
        updateAgeSec: ctx.sessionConfig.updateAge,
        refreshDisabled: session.disableSessionRefresh === true,
        // Cookie cache, deferred refresh and secondary storage change what getSession does: not mirrored here.
        unsupported: session.cookieCache?.enabled === true || session.deferSessionRefresh === true || !!options.secondaryStorage,
      };
    });
    configs.set(auth, found);
  }
  return found;
}

/** better-call's cookie parsing: first occurrence of a name wins, optional quotes, URI-decoded when valid. */
export function parseCookieHeader(header: string): Map<string, string> {
  const out = new Map<string, string>();
  let index = 0;
  while (index < header.length) {
    const eq = header.indexOf('=', index);
    if (eq === -1) break;
    let end = header.indexOf(';', index);
    if (end === -1) end = header.length;
    else if (end < eq) {
      index = header.lastIndexOf(';', eq - 1) + 1;
      continue;
    }
    const key = header.slice(index, eq).trim();
    if (!out.has(key)) {
      let value = header.slice(eq + 1, end).trim();
      if (value.codePointAt(0) === 34) value = value.slice(1, -1);
      out.set(key, tryDecode(value));
    }
    index = end + 1;
  }
  return out;
}

function tryDecode(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `<value>.<base64 HMAC-SHA256(value)>` → value when the signature matches (better-call `getSignedCookie`). */
export function verifySignedCookie(raw: string | undefined, secret: string): string | null {
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot < 1) return null;
  const value = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  if (signature.length !== 44 || !signature.endsWith('=')) return null;
  // Canonical base64 only (stricter than atob; anything else falls back to Better Auth).
  const expected = Buffer.from(createHmac('sha256', secret).update(value).digest('base64'));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return value;
}

/**
 * The session, its user and memberships when this request is the routine case (valid signed cookie, live session, not
 * due for a refresh); null means "ask Better Auth".
 */
export async function fastSession(auth: Auth, base: PrismaClient, headers: IncomingHttpHeaders, now = Date.now()): Promise<SessionAuth | null> {
  const header = headers.cookie;
  if (typeof header !== 'string' || header.length === 0) return null;
  const cfg = await fastPathConfig(auth);
  if (cfg.unsupported) return null;
  const cookies = parseCookieHeader(header);
  // getSession clears a session_data cookie when the cache is off: let it.
  if (cookies.has(cfg.sessionDataCookie)) return null;
  const token = verifySignedCookie(cookies.get(cfg.sessionCookie), cfg.secret);
  if (!token) return null;
  const found = await sessionWithMemberships(base, token);
  if (!found) return null;
  const expiresAt = found.session.expiresAt.getTime();
  if (!(expiresAt > now)) return null;
  // Better Auth skips the sliding refresh for "don't remember me" sessions (a validly signed dont_remember cookie).
  const dontRemember = verifySignedCookie(cookies.get(cfg.dontRememberCookie), cfg.secret) !== null;
  const dueForRefresh = expiresAt - cfg.expiresInSec * 1000 + cfg.updateAgeSec * 1000 <= now;
  if (dueForRefresh && !dontRemember && !cfg.refreshDisabled) return null;
  return found;
}
