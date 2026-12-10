/**
 * Review M2: was a failed `fetch` a clear failure BEFORE the request reached the provider (safe to retry), or could the
 * provider have received it (timeout or reset after the request was written: resending may duplicate the message)?
 *
 * Only errors that prove no connection was made count as pre-send: DNS failures, connection refused/unreachable,
 * the connect timeout, TLS certificate errors and invalid URLs. Everything else — `AbortSignal.timeout` firing,
 * `ECONNRESET`, "other side closed", body/headers timeouts, unknown errors — is ambiguous.
 */
const PRE_SEND_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_FAIL',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_INVALID_URL',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export type FetchFailureKind = 'pre_send' | 'interrupted';

function codesOf(err: unknown, depth = 0): string[] {
  if (!err || typeof err !== 'object' || depth > 4) return [];
  const e = err as { code?: unknown; cause?: unknown; errors?: unknown };
  const own = typeof e.code === 'string' ? [e.code] : [];
  const nested = Array.isArray(e.errors) ? e.errors.flatMap((x) => codesOf(x, depth + 1)) : [];
  return [...own, ...codesOf(e.cause, depth + 1), ...nested];
}

export function fetchFailureKind(err: unknown): FetchFailureKind {
  const codes = codesOf(err);
  return codes.length > 0 && codes.every((c) => PRE_SEND_CODES.has(c)) ? 'pre_send' : 'interrupted';
}
