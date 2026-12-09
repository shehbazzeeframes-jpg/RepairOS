import type { OptKeyword } from './provider';

/** Carrier/CTIA standard keywords (the same set Twilio's Advanced Opt-Out handles by default). */
export const OPT_OUT_KEYWORDS = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'REVOKE'] as const;
export const OPT_IN_KEYWORDS = ['START', 'UNSTOP', 'YES'] as const;
export const HELP_KEYWORDS = ['HELP', 'INFO'] as const;
/** WhatsApp honours only these as opt-out (§6.4.4); START/UNSTOP re-enable. */
export const WHATSAPP_OPT_OUT_KEYWORDS = ['STOP', 'UNSUBSCRIBE'] as const;

const MAP = new Map<string, OptKeyword>([
  ...OPT_OUT_KEYWORDS.map((k) => [k, 'opt_out'] as const),
  ...OPT_IN_KEYWORDS.map((k) => [k, 'opt_in'] as const),
  ...HELP_KEYWORDS.map((k) => [k, 'help'] as const),
]);

/** Carrier keyword set per channel (Sprint 3 OP1): SMS = CTIA set (+ OPTOUT, REVOKE / YES / INFO); WhatsApp = STOP,
 * UNSUBSCRIBE / START, UNSTOP only (no HELP auto-reply, and "yes" is an ordinary reply there). */
export function detectChannelKeyword(channel: 'sms' | 'whatsapp', body: string | null | undefined): OptKeyword | null {
  const k = detectOptKeyword(body);
  if (channel === 'sms' || k === null) return k;
  const word = normalizeKeyword(body ?? '');
  if (k === 'opt_out') return (WHATSAPP_OPT_OUT_KEYWORDS as readonly string[]).includes(word) ? 'opt_out' : null;
  if (k === 'opt_in') return word === 'START' || word === 'UNSTOP' ? 'opt_in' : null;
  return null;
}

function normalizeKeyword(body: string): string {
  return body
    .normalize('NFKC')
    .replace(/[\s\u200B-\u200D\u2060\uFEFF]+/g, '')
    .replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '')
    .toUpperCase();
}

/**
 * Detects an opt-out / opt-in / help keyword. The whole message must be the keyword (like carriers and Twilio do):
 * "stop", " Stop ", "S T O P", "STOP." and "Stop all" match; "please stop texting me" and "don't stop" do not, so a
 * normal reply never unsubscribes anyone by accident. Case-insensitive; all whitespace (including no-break and
 * zero-width) and surrounding punctuation are ignored.
 */
export function detectOptKeyword(body: string | null | undefined): OptKeyword | null {
  if (!body) return null;
  return MAP.get(normalizeKeyword(body)) ?? null;
}
