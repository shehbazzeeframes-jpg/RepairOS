import { MessagingSendError } from './provider';

export interface HttpResult {
  status: number;
  ok: boolean;
  json: unknown;
}

/** fetch with a timeout; network errors and timeouts become retryable PROVIDER_UNAVAILABLE errors. */
export async function requestJson(
  fetchFn: typeof fetch,
  provider: string,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<HttpResult> {
  let res: Response;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new MessagingSendError(
      `${provider} request failed: ${err instanceof Error ? err.message : String(err)}`,
      'PROVIDER_UNAVAILABLE',
      { provider },
    );
  }
  const json: unknown = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, json };
}

/**
 * WhatsApp template parameters may not contain new lines, tabs or more than four consecutive spaces (Meta error
 * 132018; Twilio rejects them too). Customer-entered values (device names, notes) are flattened here.
 */
export function sanitizeTemplateParam(value: string): string {
  const flat = value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return flat === '' ? '-' : flat;
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined);
