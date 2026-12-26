/**
 * Help center search (HC1.1, spec §4.2): client-side over a build-time index, no external service. Every word of the
 * query must appear somewhere; title hits rank above headings/keywords/summary, which rank above body text.
 */
export interface HelpSearchEntry {
  slug: string;
  title: string;
  summary: string;
  area: string;
  areaLabel: string;
  /** Headings and keywords. */
  terms: string;
  /** Plain body text. */
  text: string;
}

export const HELP_SEARCH_MIN_LENGTH = 2;

function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function searchHelp(entries: readonly HelpSearchEntry[], query: string): HelpSearchEntry[] {
  const words = norm(query)
    .split(/[^a-z0-9£$]+/)
    .filter((w) => w.length > 0);
  if (norm(query).trim().length < HELP_SEARCH_MIN_LENGTH || words.length === 0) return [];
  const scored: { entry: HelpSearchEntry; score: number }[] = [];
  for (const entry of entries) {
    const title = norm(entry.title);
    const mid = norm(`${entry.summary} ${entry.terms} ${entry.areaLabel}`);
    const body = norm(entry.text);
    let score = 0;
    let all = true;
    for (const w of words) {
      const s =
        (title.includes(w) ? 6 : 0) + (mid.includes(w) ? 3 : 0) + (body.includes(w) ? 1 : 0);
      if (s === 0) {
        all = false;
        break;
      }
      score += s;
    }
    if (all) scored.push({ entry, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title))
    .map((s) => s.entry);
}
