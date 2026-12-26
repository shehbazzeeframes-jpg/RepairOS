import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ChangelogEntryFrontmatter,
  HELP_AREAS,
  HelpArea,
  HelpArticleFrontmatter,
  LegalPageFrontmatter,
  LegalSlug,
} from '@repairos/contracts';
import type { z } from 'zod';
import { withoutDirectiveFences } from './directives';
import { parseFrontmatter } from './frontmatter';

/**
 * Build-time loaders for the markdown content in `apps/web/content/` (story G19, G30, MK3). Server only: they read
 * the file system while Next prerenders, and every file is validated against the contracts schema, so a broken
 * article fails the build. Exported for the in-app help panel and What's new (they read the JSON routes under
 * `/help-data/`, built from these).
 */

export function contentDir(): string {
  const candidates = [
    join(process.cwd(), 'content'),
    join(process.cwd(), 'apps', 'web', 'content'),
  ];
  const dir = candidates.find((c) => existsSync(join(c, 'help')));
  if (!dir) throw new Error(`content/ not found from ${process.cwd()}`);
  return dir;
}

/** Drafts are built on dev and staging only (HC1.3). */
export function includeDraftsByDefault(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    env.NODE_ENV !== 'production' ||
    env.REPAIROS_ENV === 'staging' ||
    env.HELP_INCLUDE_DRAFTS === '1'
  );
}

function readDocs<S extends z.ZodTypeAny>(
  folder: string,
  schema: S,
): { slug: string; data: z.infer<S>; body: string }[] {
  const dir = join(contentDir(), folder);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && !f.startsWith('_') && f !== 'README.md')
    .sort()
    .map((file) => {
      const slug = file.replace(/\.md$/, '');
      const { data, body } = parseFrontmatter(readFileSync(join(dir, file), 'utf8'));
      const parsed = schema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          `content/${folder}/${file}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      return { slug, data: parsed.data as z.infer<S>, body };
    });
}

// ---------- Help ----------

export type HelpArticle = HelpArticleFrontmatter & {
  slug: string;
  /** Markdown body, frontmatter removed. */
  body: string;
  /** `#` headings of the body (shown as h2), for search and the outline. */
  headings: string[];
};

/** One search/route-map row (`/help-data/index.json`): everything but the body. */
export type HelpIndexEntry = Omit<HelpArticle, 'body'>;

function headingsOf(body: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of body.split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    const m = !fenced && /^#\s+(.+?)\s*#*$/.exec(line);
    if (m) out.push(m[1] as string);
  }
  return out;
}

export function loadHelpArticles(options: { includeDrafts?: boolean } = {}): HelpArticle[] {
  const includeDrafts = options.includeDrafts ?? includeDraftsByDefault();
  return readDocs('help', HelpArticleFrontmatter)
    .map(({ slug, data, body }) => ({ ...data, slug, body, headings: headingsOf(body) }))
    .filter((a) => includeDrafts || a.status === 'published')
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.title.localeCompare(b.title));
}

export function getHelpArticle(
  slug: string,
  options: { includeDrafts?: boolean } = {},
): HelpArticle | null {
  return loadHelpArticles(options).find((a) => a.slug === slug) ?? null;
}

export function helpIndex(articles: HelpArticle[] = loadHelpArticles()): HelpIndexEntry[] {
  return articles.map(({ body: _body, ...rest }) => rest);
}

export function articlesInArea(
  area: HelpArea,
  articles: HelpArticle[] = loadHelpArticles(),
): HelpArticle[] {
  return articles.filter((a) => a.area === area);
}

export interface HelpAreaSummary {
  area: HelpArea;
  label: string;
  purpose: string;
  count: number;
}

/** Areas in story order with their article counts (areas without articles are left out). */
export function helpAreas(articles: HelpArticle[] = loadHelpArticles()): HelpAreaSummary[] {
  return HelpArea.options
    .map((area) => ({
      area,
      ...HELP_AREAS[area],
      count: articles.filter((a) => a.area === area).length,
    }))
    .filter((a) => a.count > 0);
}

/** `frontmatter.related`, else the 3 newest others in the same area. */
export function relatedArticles(
  article: HelpArticle,
  articles: HelpArticle[] = loadHelpArticles(),
): HelpArticle[] {
  const bySlug = new Map(articles.map((a) => [a.slug, a]));
  const listed = article.related
    .map((s) => bySlug.get(s))
    .filter((a): a is HelpArticle => a !== undefined);
  if (listed.length > 0) return listed;
  return articles
    .filter((a) => a.area === article.area && a.slug !== article.slug)
    .sort((a, b) => b.updated.localeCompare(a.updated))
    .slice(0, 3);
}

/** HC2.3: app route template → article slugs (published only), for the "?" button. */
export function helpRouteMap(
  articles: HelpArticle[] = loadHelpArticles({ includeDrafts: false }),
): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const a of articles) {
    if (a.status !== 'published') continue;
    for (const r of a.routes) (map[r] ??= []).push(a.slug);
  }
  return map;
}

/** Text the client-side search matches (title, summary, headings, keywords, body). */
export function searchTextOf(article: HelpArticle): string {
  return [
    article.title,
    article.summary,
    ...article.headings,
    ...article.keywords,
    withoutDirectiveFences(article.body),
  ]
    .join(' ')
    .replace(/[#*_`>[\]()|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------- Changelog (PB2, G30) ----------

export type ChangelogEntry = ChangelogEntryFrontmatter & { id: string; body: string };

export function loadChangelog(): ChangelogEntry[] {
  return readDocs('changelog', ChangelogEntryFrontmatter)
    .map(({ slug, data, body }) => ({ ...data, id: slug, body: body.trim() }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
}

// ---------- Legal (MK3, G25) ----------

export type LegalPage = LegalPageFrontmatter & { slug: LegalSlug; body: string };

export function loadLegalPages(): LegalPage[] {
  return readDocs('legal', LegalPageFrontmatter).map(({ slug, data, body }) => {
    const s = LegalSlug.safeParse(slug);
    if (!s.success)
      throw new Error(`content/legal/${slug}.md: not one of ${LegalSlug.options.join(', ')}`);
    return { ...data, slug: s.data, body };
  });
}

export function getLegalPage(slug: string): LegalPage | null {
  return loadLegalPages().find((p) => p.slug === slug) ?? null;
}
