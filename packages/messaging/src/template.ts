import { escapeHtml } from '@repairos/email';

/**
 * Notification template renderer: `{{variable}}` placeholders (optional inner spaces, `{{ ticketNumber }}`).
 *
 * - `escape: 'none'` for SMS/WhatsApp (plain text, nothing is escaped).
 * - `escape: 'html'` for email bodies: every substituted value is HTML-escaped (the template text itself is trusted).
 * - Only names listed in `allowed` are ever substituted. Unknown placeholders render as "" and are reported in
 *   `unknown` (a shop template cannot reach any other data). Values are looked up as own properties only, so names
 *   like `constructor` or `__proto__` never resolve to anything.
 * - Allowed names without a value (undefined/null) render as "" and are reported in `missing`.
 * No logic, loops, filters or nested paths: this is deliberately not a template language.
 */

export type TemplateEscape = 'none' | 'html';

export type TemplateValues = Readonly<Record<string, string | number | null | undefined>>;

export interface RenderTemplateOptions {
  escape: TemplateEscape;
  /** The variables this template may use (e.g. `NOTIFICATION_VARIABLES`). */
  allowed: readonly string[];
}

export interface RenderedTemplate {
  text: string;
  /** Allowed variables used by the template that had no value. */
  missing: string[];
  /** Placeholders that are not allowed variables (rendered as ""). */
  unknown: string[];
}

/**
 * Any `{{ … }}` (no braces inside, at most 64 characters) is a placeholder. Valid names are a letter followed by
 * letters, digits or underscores; anything else (`{{a.b}}`, `{{__proto__}}`, `{{ 1 + 1 }}`) can never be an allowed
 * variable, so it is reported as unknown and rendered as "" (no stray template syntax reaches a customer).
 */
const PLACEHOLDER = /\{\{([^{}]{0,64})\}\}/g;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function renderTemplate(template: string, values: TemplateValues, options: RenderTemplateOptions): RenderedTemplate {
  const allowed = new Set(options.allowed);
  const missing = new Set<string>();
  const unknown = new Set<string>();
  const text = template.replace(PLACEHOLDER, (_match, inner: string) => {
    const name = inner.trim();
    if (!NAME.test(name) || !allowed.has(name)) {
      unknown.add(name);
      return '';
    }
    const value = Object.prototype.hasOwnProperty.call(values, name) ? values[name] : undefined;
    if (value === undefined || value === null || value === '') {
      missing.add(name);
      return '';
    }
    const str = String(value);
    return options.escape === 'html' ? escapeHtml(str) : str;
  });
  return { text, missing: [...missing], unknown: [...unknown] };
}

/** Placeholder names used by a template, in order of first use. For the template editor's validation. */
export function templateVariables(template: string): string[] {
  const names = new Set<string>();
  for (const m of template.matchAll(PLACEHOLDER)) names.add((m[1] as string).trim());
  return [...names];
}

/** Placeholders that are not allowed; an empty list means the template is valid. */
export function validateTemplate(template: string, allowed: readonly string[]): { unknown: string[] } {
  const set = new Set(allowed);
  return { unknown: templateVariables(template).filter((n) => !set.has(n)) };
}

/**
 * Suggested variables for customer notifications. The API decides the final list (contracts); values are always
 * pre-formatted strings (money in the shop's currency, dates in the shop's time zone).
 */
export const NOTIFICATION_VARIABLES = [
  'customerFirstName',
  'customerName',
  'shopName',
  'shopPhone',
  'shopAddress',
  'ticketNumber',
  'deviceName',
  'status',
  'dueDate',
  'amountDue',
  'quoteTotal',
  'statusUrl',
  'approvalUrl',
] as const;
