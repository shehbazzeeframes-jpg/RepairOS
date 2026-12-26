/*
 * Build-time readers for `apps/web/content/{help,changelog}/*.md` (story G19, PB2), served as static JSON under
 * `/help-data/*` for the in-app help panel and What's new. The help-center build (feat/s7-site) owns the full help
 * loader (search index, market plugin, build tests); at merge this file defers to it. Frontmatter is a small YAML
 * subset: `key: value`, `key: [a, b]`, `- item` lists and one level of nested maps.
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export type Front = Record<string, unknown>;

function scalar(raw: string): unknown {
  const v = raw.trim();
  if (v === '') return '';
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v.startsWith('[') && v.endsWith(']'))
    return v
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => String(scalar(s)));
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  return v;
}

/** `---\nfrontmatter\n---\nbody` → `{ front, body }`. */
export function parseFrontmatter(source: string): { front: Front; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!m) return { front: {}, body: source };
  const front: Front = {};
  let key: string | null = null;
  for (const line of m[1]!.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && key) {
      const list = Array.isArray(front[key]) ? (front[key] as unknown[]) : [];
      list.push(scalar(item[1]!));
      front[key] = list;
      continue;
    }
    const nested = /^\s+([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (nested && key) {
      const obj = front[key] && typeof front[key] === 'object' && !Array.isArray(front[key]) ? (front[key] as Front) : {};
      obj[nested[1]!] = scalar(nested[2]!);
      front[key] = obj;
      continue;
    }
    const top = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (top) {
      key = top[1]!;
      front[key] = top[2]!.trim() === '' ? undefined : scalar(top[2]!);
    }
  }
  return { front, body: m[2]!.trim() };
}

const CONTENT_DIR = path.join(process.cwd(), 'content');

export async function readContentDir(dir: 'help' | 'changelog'): Promise<{ id: string; front: Front; body: string }[]> {
  let names: string[];
  try {
    names = (await readdir(path.join(CONTENT_DIR, dir))).filter((n) => n.endsWith('.md') && !n.startsWith('_'));
  } catch {
    return [];
  }
  const files = await Promise.all(
    names.sort().map(async (n) => ({ id: n.replace(/\.md$/, ''), ...parseFrontmatter(await readFile(path.join(CONTENT_DIR, dir, n), 'utf8')) })),
  );
  return files;
}

/** Drafts are left out of production builds (G19). */
export const includeDrafts = () => process.env.REPAIROS_ENV === 'staging' || process.env.NODE_ENV !== 'production';
