/**
 * Frontmatter for the repo's markdown content (help articles, changelog, legal pages). A deliberately small YAML
 * subset, so no YAML dependency: `key: value` scalars (quoted or bare strings, integers, true/false), inline arrays
 * `[a, "b, c"]`, and one level of nested maps by two-space indentation. Anything else throws, so a typo fails the
 * build instead of shipping a page with missing metadata.
 */

export type FrontmatterValue =
  string | number | boolean | FrontmatterValue[] | { [key: string]: FrontmatterValue };
export type FrontmatterData = Record<string, FrontmatterValue>;

export interface ParsedDocument {
  data: FrontmatterData;
  body: string;
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function unquote(raw: string): string {
  const s = raw.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    const inner = s.slice(1, -1);
    return s.startsWith('"')
      ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, "'");
  }
  return s;
}

function splitArray(inner: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      out.push(current);
      current = '';
    } else current += ch;
  }
  if (quote) throw new Error(`Unclosed quote in [${inner}]`);
  if (current.trim() !== '' || out.length > 0) out.push(current);
  return out.map((s) => s.trim()).filter((s) => s !== '');
}

export function parseScalar(raw: string): FrontmatterValue {
  const s = raw.trim();
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) throw new Error(`Unclosed array: ${s}`);
    return splitArray(s.slice(1, -1)).map((item) => parseScalar(item));
  }
  if (s.startsWith('"') || s.startsWith("'")) return unquote(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

/** Split `---` frontmatter from the markdown body and parse it. A document without frontmatter has `data: {}`. */
export function parseFrontmatter(source: string): ParsedDocument {
  const text = source.replace(/^\uFEFF/, '');
  const match = FENCE.exec(text);
  if (!match) return { data: {}, body: text };
  const data: FrontmatterData = {};
  let nested: { key: string; map: Record<string, FrontmatterValue> } | null = null;
  const lines = (match[1] ?? '').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim() === '' || line.trimStart().startsWith('#')) return;
    const indented = /^ {2}\S/.test(line);
    const kv = /^\s*([A-Za-z][A-Za-z0-9_]*):(?:\s+(.*))?$/.exec(line);
    if (!kv) throw new Error(`Frontmatter line ${index + 1} is not "key: value": ${line}`);
    const key = kv[1] as string;
    const value = kv[2];
    if (indented) {
      if (!nested)
        throw new Error(`Frontmatter line ${index + 1} is indented without a parent key`);
      if (value === undefined || value === '')
        throw new Error(`Frontmatter line ${index + 1}: nesting is one level only`);
      nested.map[key] = parseScalar(value);
      return;
    }
    if (/^\s/.test(line))
      throw new Error(`Frontmatter line ${index + 1}: indent nested keys by two spaces`);
    if (value === undefined || value === '') {
      nested = { key, map: {} };
      data[key] = nested.map;
      return;
    }
    nested = null;
    data[key] = parseScalar(value);
  });
  return { data, body: text.slice(match[0].length) };
}
