import type { OptKeyword } from './provider';

/** Carrier/CTIA standard keywords (the same set Twilio's Advanced Opt-Out handles by default). */
export const OPT_OUT_KEYWORDS = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'] as const;
export const OPT_IN_KEYWORDS = ['START', 'UNSTOP'] as const;
export const HELP_KEYWORDS = ['HELP'] as const;

const MAP = new Map<string, OptKeyword>([
  ...OPT_OUT_KEYWORDS.map((k) => [k, 'opt_out'] as const),
  ...OPT_IN_KEYWORDS.map((k) => [k, 'opt_in'] as const),
  ...HELP_KEYWORDS.map((k) => [k, 'help'] as const),
]);

/**
 * Detects an opt-out / opt-in / help keyword. The whole message must be the keyword (like carriers and Twilio do):
 * "stop", " Stop ", "S T O P", "STOP." and "Stop all" match; "please stop texting me" and "don't stop" do not, so a
 * normal reply never unsubscribes anyone by accident. Case-insensitive; all whitespace (including no-break and
 * zero-width) and surrounding punctuation are ignored.
 */
export function detectOptKeyword(body: string | null | undefined): OptKeyword | null {
  if (!body) return null;
  const normalized = body
    .normalize('NFKC')
    .replace(/[\s\u200B-\u200D\u2060\uFEFF]+/g, '')
    .replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '')
    .toUpperCase();
  return MAP.get(normalized) ?? null;
}
