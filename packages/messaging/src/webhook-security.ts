import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getHeader, rawBodyString, type WebhookRequest } from './provider';

/** Constant-time string comparison (different lengths compare false without leaking where they differ). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

// ---------------------------------------------------------------- Twilio

export type FormParams = Record<string, string | string[]>;

/** Parses an application/x-www-form-urlencoded body; repeated keys become arrays. */
export function parseFormBody(body: string): FormParams {
  const out: FormParams = {};
  for (const [key, value] of new URLSearchParams(body)) {
    const prev = out[key];
    if (prev === undefined) out[key] = value;
    else out[key] = Array.isArray(prev) ? [...prev, value] : [prev, value];
  }
  return out;
}

/**
 * Twilio's documented algorithm ("Validating requests are coming from Twilio"): take the full URL Twilio called
 * (with query string); for form POSTs, append each POST parameter name followed by its value, sorted by name
 * (repeated names: each value, sorted); HMAC-SHA1 with the account Auth Token; base64.
 */
export function computeTwilioSignature(authToken: string, url: string, params: FormParams = {}): string {
  let data = url;
  for (const key of Object.keys(params).sort()) {
    const value = params[key] as string | string[];
    const values = Array.isArray(value) ? [...value].sort() : [value];
    for (const v of values) data += key + v;
  }
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

/** The URL with its default port removed and added (Twilio may sign either form; its SDK accepts both). */
function portVariants(url: string): string[] {
  // Parsed by hand: WHATWG URL drops a default port, and we must keep the string exactly as signed.
  const m = /^(https?):\/\/([^/?#:]+)(?::(\d+))?(.*)$/i.exec(url);
  if (!m) return [url];
  const [, scheme, host, port, rest] = m as unknown as [string, string, string, string | undefined, string];
  const defaultPort = scheme.toLowerCase() === 'https' ? '443' : '80';
  const variants = new Set<string>([url]);
  if (port === undefined) variants.add(`${scheme}://${host}:${defaultPort}${rest}`);
  else if (port === defaultPort) variants.add(`${scheme}://${host}${rest}`);
  return [...variants];
}

export interface TwilioSignatureInput {
  authToken: string;
  /** X-Twilio-Signature header. */
  signature: string | undefined;
  /** The exact public URL configured at Twilio, including any query string. */
  url: string;
  /** Raw request body. */
  rawBody: string;
  /** Content type of the request ("application/x-www-form-urlencoded" for SMS/WhatsApp callbacks). */
  contentType?: string;
}

/**
 * Validates `X-Twilio-Signature`. Form-encoded bodies are signed with their parameters; JSON bodies (some newer
 * Twilio products) are signed over the URL only, and the URL's `bodySHA256` query parameter must equal the hex
 * SHA-256 of the raw body.
 */
export function validateTwilioSignature(input: TwilioSignatureInput): boolean {
  if (!input.authToken || !input.signature) return false;
  const isForm = !input.contentType || input.contentType.toLowerCase().includes('application/x-www-form-urlencoded');
  let bodyHash: string | null = null;
  try {
    bodyHash = new URL(input.url).searchParams.get('bodySHA256');
  } catch {
    return false;
  }

  let params: FormParams = {};
  if (bodyHash !== null) {
    const actual = createHash('sha256').update(input.rawBody, 'utf8').digest('hex');
    if (!safeEqual(actual, bodyHash.toLowerCase())) return false;
  } else if (isForm) {
    params = parseFormBody(input.rawBody);
  } else {
    return false;
  }
  return portVariants(input.url).some((url) => safeEqual(computeTwilioSignature(input.authToken, url, params), input.signature as string));
}

export function validateTwilioRequest(authToken: string, request: WebhookRequest): boolean {
  return validateTwilioSignature({
    authToken,
    signature: getHeader(request, 'x-twilio-signature'),
    url: request.url,
    rawBody: rawBodyString(request),
    contentType: getHeader(request, 'content-type'),
  });
}

// ---------------------------------------------------------------- Meta (WhatsApp Cloud API)

/** `sha256=` + hex HMAC-SHA256 of the raw body with the Meta App Secret (Graph API webhooks "Validating payloads"). */
export function computeMetaSignature(appSecret: string, rawBody: string | Buffer): string {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

/**
 * Validates `X-Hub-Signature-256`. Must run on the raw bytes as received: re-serialised JSON changes escaping
 * (Meta escapes non-ASCII and "/" as \uXXXX / \/) and fails the check.
 */
export function validateMetaSignature(appSecret: string, rawBody: string | Buffer, header: string | undefined): boolean {
  if (!appSecret || !header) return false;
  const expected = computeMetaSignature(appSecret, rawBody);
  return safeEqual(expected, header.trim().toLowerCase());
}

export function validateMetaRequest(appSecret: string, request: WebhookRequest): boolean {
  return validateMetaSignature(appSecret, request.rawBody, getHeader(request, 'x-hub-signature-256'));
}

/**
 * Meta's webhook verification handshake (GET `?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`).
 * Returns the challenge to echo back with 200 (text/plain), or null → respond 403.
 */
export function handleMetaVerification(
  query: URLSearchParams | Record<string, string | string[] | undefined>,
  verifyToken: string,
): string | null {
  const get = (key: string): string | undefined => {
    if (query instanceof URLSearchParams) return query.get(key) ?? undefined;
    const v = query[key];
    return Array.isArray(v) ? v[0] : v;
  };
  const mode = get('hub.mode');
  const token = get('hub.verify_token');
  const challenge = get('hub.challenge');
  if (!verifyToken || mode !== 'subscribe' || !token || challenge === undefined) return null;
  if (!safeEqual(token, verifyToken)) return null;
  // Echo only a plain token (Meta sends digits) so this can never reflect markup.
  return /^[A-Za-z0-9_-]{1,128}$/.test(challenge) ? challenge : null;
}
