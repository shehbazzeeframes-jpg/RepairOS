/**
 * Count copy (QA BUG-S7QA-04): "1 row" / "2 rows", chosen with `Intl.PluralRules` rather than `n === 1`.
 * The UI copy is English in every market (en-US, en-GB, en-PK), so the rules are English; the number itself is
 * formatted in the shop's locale ("12,370").
 */

const rulesCache = new Map<string, Intl.PluralRules>();

function rulesFor(locale: string): Intl.PluralRules {
  let rules = rulesCache.get(locale);
  if (!rules) {
    let resolved: Intl.PluralRules;
    try {
      resolved = new Intl.PluralRules(locale);
    } catch {
      resolved = new Intl.PluralRules('en');
    }
    rules = resolved;
    rulesCache.set(locale, rules);
  }
  return rules;
}

/** The noun alone for a count: pluralNoun(1, 'row') → "row", pluralNoun(3, 'row') → "rows". */
export function pluralNoun(count: number, one: string, locale = 'en', other = `${one}s`): string {
  return rulesFor(locale).select(count) === 'one' ? one : other;
}

/**
 * The formatted count and its noun: countLabel(1, 'customer') → "1 customer", countLabel(12370, 'row', 'en-GB') →
 * "12,370 rows". Irregular plurals pass `other`: countLabel(2, 'open repair', loc) works, countLabel(n, 'person',
 * loc, 'people') too.
 */
export function countLabel(count: number, one: string, locale = 'en', other = `${one}s`): string {
  let formatted: string;
  try {
    formatted = new Intl.NumberFormat(locale).format(count);
  } catch {
    formatted = new Intl.NumberFormat('en').format(count);
  }
  return `${formatted} ${pluralNoun(count, one, locale, other)}`;
}
