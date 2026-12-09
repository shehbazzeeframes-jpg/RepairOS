/**
 * SMS segment counter (3GPP TS 23.038 / 23.040).
 *
 * - GSM-7: 160 septets in one SMS; a concatenated SMS carries a 7-octet UDH, leaving 153 septets per part.
 *   Characters of the extension table (`^ { } \ [ ~ ] | €` and form feed) take two septets (ESC + char), and an
 *   escape pair is never split across two parts.
 * - UCS-2 (any character outside GSM-7, e.g. Urdu, emoji, curly quotes): 70 UTF-16 code units in one SMS, 67 per
 *   part when concatenated; a surrogate pair (emoji) is never split across two parts.
 *
 * National language shift tables (e.g. Urdu single shift) are not used: Twilio and most gateways send UCS-2.
 */

const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXTENDED = '\f^{}\\[~]|€';

const BASIC = new Set(Array.from(GSM7_BASIC));
const EXTENDED = new Set(Array.from(GSM7_EXTENDED));

export type SmsEncoding = 'GSM-7' | 'UCS-2';

export interface SmsSegmentInfo {
  encoding: SmsEncoding;
  /** Number of SMS parts billed (0 for an empty message). */
  segments: number;
  /** Length in encoding units: septets for GSM-7 (extension chars count 2), UTF-16 code units for UCS-2. */
  units: number;
  /** User-visible characters (code points). */
  characters: number;
  /** Units one part can hold for this message (160/153 or 70/67). */
  perSegment: number;
  /** Units left in the last part before another part is needed. */
  remainingInSegment: number;
  /** Distinct characters that forced UCS-2 (empty for GSM-7), to show "replace ’ with ' to save money". */
  nonGsmCharacters: string[];
}

export const SMS_LIMITS = {
  'GSM-7': { single: 160, multi: 153 },
  'UCS-2': { single: 70, multi: 67 },
} as const;

/** Septets for one character, or null when it is not in GSM-7. */
function gsmSeptets(ch: string): 1 | 2 | null {
  if (BASIC.has(ch)) return 1;
  if (EXTENDED.has(ch)) return 2;
  return null;
}

export function isGsm7(text: string): boolean {
  for (const ch of text) if (gsmSeptets(ch) === null) return false;
  return true;
}

/** Packs per-character sizes into parts of `capacity`, never splitting one character. Returns the part sizes. */
function pack(sizes: number[], capacity: number): number[] {
  const parts: number[] = [];
  let current = 0;
  for (const size of sizes) {
    if (current + size > capacity) {
      parts.push(current);
      current = 0;
    }
    current += size;
  }
  parts.push(current);
  return parts;
}

export function countSmsSegments(text: string): SmsSegmentInfo {
  const chars = Array.from(text);
  const nonGsm = [...new Set(chars.filter((ch) => gsmSeptets(ch) === null))];
  const encoding: SmsEncoding = nonGsm.length === 0 ? 'GSM-7' : 'UCS-2';
  // UCS-2 counts UTF-16 code units: a code point above U+FFFF (emoji) is a surrogate pair = 2 units.
  const sizes = chars.map((ch) => (encoding === 'GSM-7' ? (gsmSeptets(ch) as number) : ch.length));
  const units = sizes.reduce((a, b) => a + b, 0);
  const limits = SMS_LIMITS[encoding];

  if (units === 0) {
    return { encoding, segments: 0, units, characters: 0, perSegment: limits.single, remainingInSegment: limits.single, nonGsmCharacters: [] };
  }
  if (units <= limits.single) {
    return {
      encoding,
      segments: 1,
      units,
      characters: chars.length,
      perSegment: limits.single,
      remainingInSegment: limits.single - units,
      nonGsmCharacters: nonGsm,
    };
  }
  const parts = pack(sizes, limits.multi);
  return {
    encoding,
    segments: parts.length,
    units,
    characters: chars.length,
    perSegment: limits.multi,
    remainingInSegment: limits.multi - (parts[parts.length - 1] ?? 0),
    nonGsmCharacters: nonGsm,
  };
}

const LOOKALIKES: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '′': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u2033': '"',
  '\u2013': '-',
  '\u2014': '-',
  '\u2212': '-',
  '\u2026': '...',
  '\u00A0': ' ',
  '\u2007': ' ',
  '\u202F': ' ',
  '\u2022': '-',
};

/**
 * Replaces typographic characters that force UCS-2 (curly quotes, dashes, ellipsis, no-break spaces) with GSM-7
 * equivalents. Anything else (Urdu, emoji) is left as is. Use on shop-written templates to halve SMS cost.
 */
export function toGsmFriendly(text: string): string {
  return Array.from(text, (ch) => LOOKALIKES[ch] ?? ch).join('');
}
