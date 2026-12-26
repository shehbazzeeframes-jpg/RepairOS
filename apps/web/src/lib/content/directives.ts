/**
 * `:::` blocks in help and legal markdown (spec sprint7 §0.1 HelpArticleBody, §4.4):
 *
 *   :::market GB            one market's steps (US | GB | PK), shown under "In the UK"
 *   :::note / :::warning    a callout
 *   :::details Printer offline   a closed disclosure for long troubleshooting sections
 *   ...markdown...
 *   :::
 *
 * Blocks don't nest: a block ends at the first line that is exactly `:::`.
 */
export type DirectiveKind = 'market' | 'note' | 'warning' | 'details';

export interface Directive {
  kind: DirectiveKind;
  /** The market code for `market`, the title for `details`, '' otherwise. */
  arg: string;
  body: string;
  /** Exclusive end offset in the source (after the closing line and its newline). */
  end: number;
}

const OPEN = /^:::(market|note|warning|details)(?:[ \t]+([^\n]*?))?[ \t]*\r?\n/;
const CLOSE = /^:::[ \t]*(?:\r?\n|$)/m;
const MARKETS = new Set(['US', 'GB', 'PK']);

/** The directive starting exactly at `offset` (which must be a line start), or null. */
export function matchDirective(source: string, offset = 0, end = source.length): Directive | null {
  if (offset > 0 && source[offset - 1] !== '\n') return null;
  const visible = source.slice(offset, end);
  const open = OPEN.exec(visible);
  if (!open) return null;
  const kind = open[1] as DirectiveKind;
  const arg = (open[2] ?? '').trim();
  if (kind === 'market' && !MARKETS.has(arg)) return null;
  if (kind === 'details' && arg === '') return null;
  const rest = visible.slice(open[0].length);
  const close = CLOSE.exec(rest);
  if (!close) return null;
  const body = rest.slice(0, close.index).replace(/\s+$/, '');
  return { kind, arg, body, end: offset + open[0].length + close.index + close[0].length };
}

/** Every directive in a document, in order (for build checks and search text). */
export function listDirectives(source: string): Directive[] {
  const out: Directive[] = [];
  let i = 0;
  while (i < source.length) {
    const d = matchDirective(source, i);
    if (d) {
      out.push(d);
      i = d.end;
      continue;
    }
    const next = source.indexOf('\n', i);
    if (next === -1) break;
    i = next + 1;
  }
  return out;
}

/** The markets a document has `:::market` blocks for. */
export function marketsIn(source: string): string[] {
  return [
    ...new Set(
      listDirectives(source)
        .filter((d) => d.kind === 'market')
        .map((d) => d.arg),
    ),
  ];
}

/** Markdown without directive fences (bodies kept), for search text. */
export function withoutDirectiveFences(source: string): string {
  return source.replace(/^:::[^\n]*$/gm, '');
}
