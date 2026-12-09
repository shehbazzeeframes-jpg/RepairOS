import {
  type SmsCount,
  SMS_MAX_SEGMENTS,
  SMS_SEGMENT_WARNING,
  TEMPLATE_VARIABLE_INFO,
  type TemplateVariable,
  variablesAllowedIn,
} from '@repairos/contracts';
import { countSmsSegments, renderTemplate, toGsmFriendly } from '@repairos/messaging';

/**
 * Shop templates use dotted variables (`{{customer.firstName}}`, contracts TEMPLATE_VARIABLES). Rendering goes through
 * `renderTemplate` of @repairos/messaging (own-property lookup, unknown names render ""), with each dotted name mapped
 * to an underscore name the package accepts.
 */

export type TemplateValues = Partial<Record<TemplateVariable, string | null>>;

export type TemplateProblem = { position: number; reason: 'UNBALANCED_BRACES' | 'UNKNOWN_VARIABLE' | 'NOT_ALLOWED_HERE'; variable?: string };

const ALL_VARIABLES = Object.keys(TEMPLATE_VARIABLE_INFO) as TemplateVariable[];
const flat = (name: string) => name.replace(/\./g, '_');

/** First problem of a template text (position = index of the offending `{{` / `}}`), or null when valid. */
export function validateTemplateText(text: string, key: string): TemplateProblem | null {
  const allowed = new Set<string>(variablesAllowedIn(key));
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{{', i);
    const close = text.indexOf('}}', i);
    if (open === -1 && close === -1) return null;
    if (open === -1 || (close !== -1 && close < open)) return { position: close, reason: 'UNBALANCED_BRACES' };
    const end = text.indexOf('}}', open + 2);
    const nextOpen = text.indexOf('{{', open + 2);
    if (end === -1 || (nextOpen !== -1 && nextOpen < end)) return { position: open, reason: 'UNBALANCED_BRACES' };
    const name = text.slice(open + 2, end).trim();
    if (!(ALL_VARIABLES as string[]).includes(name)) return { position: open, reason: 'UNKNOWN_VARIABLE', variable: name };
    if (!allowed.has(name)) return { position: open, reason: 'NOT_ALLOWED_HERE', variable: name };
    i = end + 2;
  }
  return null;
}

export function templateProblemMessage(p: TemplateProblem): string {
  switch (p.reason) {
    case 'UNBALANCED_BRACES':
      return `Check the braces at character ${p.position + 1}: variables look like {{customer.firstName}}`;
    case 'UNKNOWN_VARIABLE':
      return `Unknown variable {{${p.variable}}} at character ${p.position + 1}`;
    case 'NOT_ALLOWED_HERE':
      return `{{${p.variable}}} can only be used in the Quote ready template`;
  }
}

/**
 * Renders a (validated) template. Variables without a value use their contracts fallback ("there", "device",
 * "closed today", or ""). `html` escapes substituted values for email bodies.
 */
export function renderText(text: string, values: TemplateValues, escape: 'none' | 'html' = 'none'): string {
  const mapped = text.replace(/\{\{\s*([A-Za-z.]{1,64})\s*\}\}/g, (_m, name: string) => `{{${flat(name)}}}`);
  const flatValues: Record<string, string> = {};
  for (const v of ALL_VARIABLES) {
    const value = values[v];
    flatValues[flat(v)] = value === undefined || value === null || value === '' ? TEMPLATE_VARIABLE_INFO[v].fallback : value;
  }
  const out = renderTemplate(mapped, flatValues, { escape, allowed: ALL_VARIABLES.map(flat) });
  // Collapse the double spaces an empty variable leaves behind ("is  ready").
  return out.text.replace(/[ \t]{2,}/g, ' ').replace(/ +([.,!?])/g, '$1').trim();
}

const LOOKALIKE_REPLACEMENTS = new Set(['‘', '’', '‚', '′', '“', '”', '„', '″', '–', '—', '−', '…', ' ', ' ', ' ', '•']);

/** `countSmsSegments` of @repairos/messaging mapped to the contract's `SmsCount` ('GSM-7' → 'GSM7', 'UCS-2' → 'UCS2'). */
export function smsCount(text: string): SmsCount {
  const info = countSmsSegments(text);
  const unicodeCharacters: NonNullable<SmsCount['unicodeCharacters']> = [];
  let index = 0;
  for (const ch of Array.from(text)) {
    if (info.nonGsmCharacters.includes(ch)) {
      unicodeCharacters.push({ char: ch, index, replacement: LOOKALIKE_REPLACEMENTS.has(ch) ? toGsmFriendly(ch) : null });
    }
    index += ch.length;
  }
  return {
    segments: info.segments,
    encoding: info.encoding === 'GSM-7' ? 'GSM7' : 'UCS2',
    characters: info.characters,
    perSegment: info.perSegment,
    unicodeCharacters,
    overWarning: info.segments > SMS_SEGMENT_WARNING,
    overMax: info.segments > SMS_MAX_SEGMENTS,
  };
}
