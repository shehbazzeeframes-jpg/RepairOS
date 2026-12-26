'use client';

/*
 * In-app help (spec sprint7 §0.2, §5): the build-time help JSON and the route → article map.
 *
 * The help markdown loaders belong to the help-center build (feat/s7-site). Until they merge, the app reads the
 * compiled JSON from the paths below, in the shapes of contract ask 18 (`help-index.json` entries and one JSON per
 * article). At merge, point `HELP_DATA_PATHS` at the site build's output (or import its route map directly).
 */

import { ChangelogFile, type ChangelogEntry, type CountryCode, type Role } from '@repairos/contracts';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { routeTemplate } from './support';

export const HELP_DATA_PATHS = {
  index: '/help-data/index.json',
  article: (slug: string) => `/help-data/articles/${encodeURIComponent(slug)}.json`,
  changelog: '/help-data/changelog.json',
} as const;

export const HelpVideo = z.object({
  provider: z.enum(['youtube', 'vimeo', 'none']),
  id: z.string().optional(),
  title: z.string(),
  durationSec: z.number().int().optional(),
  poster: z.string().optional(),
});
export type HelpVideo = z.infer<typeof HelpVideo>;

export const HelpIndexEntry = z.object({
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  area: z.string(),
  roles: z.array(z.string()).default([]),
  markets: z.array(z.string()).default([]),
  /** Route templates the article explains ("/tickets/[id]"). */
  routes: z.array(z.string()).default([]),
  updated: z.string().optional(),
  status: z.enum(['draft', 'published']).default('published'),
});
export type HelpIndexEntry = z.infer<typeof HelpIndexEntry>;
export const HelpIndex = z.object({ articles: z.array(HelpIndexEntry) });

export const HelpArticle = HelpIndexEntry.extend({
  body: z.string(),
  video: HelpVideo.nullable().optional(),
  related: z.array(z.object({ slug: z.string(), title: z.string() })).default([]),
});
export type HelpArticle = z.infer<typeof HelpArticle>;

async function getJson<T>(path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
  const res = await fetch(path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Couldn't load ${path} (${res.status})`);
  return schema.parse(await res.json());
}

/** The index is part of the build: fetched once per tab. Drafts never get a "?" (story 4.6 edge). */
export function useHelpIndex() {
  return useQuery({
    queryKey: ['help', 'index'],
    queryFn: () => getJson(HELP_DATA_PATHS.index, HelpIndex),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });
}

export function useHelpArticle(slug: string | null) {
  return useQuery({
    queryKey: ['help', 'article', slug],
    queryFn: () => getJson(HELP_DATA_PATHS.article(slug!), HelpArticle),
    enabled: !!slug,
    staleTime: Infinity,
    retry: false,
  });
}

/** Published articles whose `routes` contain this page's template. */
export function articlesForRoute(index: readonly HelpIndexEntry[], pathname: string): HelpIndexEntry[] {
  const template = routeTemplate(pathname);
  return index.filter((a) => a.status === 'published' && a.routes.includes(template));
}

export function useRouteHelp(pathname: string): HelpIndexEntry[] {
  const index = useHelpIndex();
  return index.data ? articlesForRoute(index.data.articles, pathname) : [];
}

/** `/help/{slug}?market=GB` (U11, U12: in-app links carry the shop's market and open in a new tab). */
export function helpHref(slug: string, market: CountryCode | string, extra = ''): string {
  return `/help/${encodeURIComponent(slug)}?market=${encodeURIComponent(market)}${extra}`;
}

// ---------- market blocks ----------

/**
 * Keeps only the shop's market in `:::market GB … :::` blocks (the panel shows one market, §5.2) and turns the other
 * callout fences (`:::note`, `:::warning`, `:::details Title`) into plain markdown the Markdown component renders.
 */
export function marketMarkdown(body: string, market: string): string {
  const lines = body.split('\n');
  const out: string[] = [];
  let skipping = false;
  let inBlock = false;
  for (const line of lines) {
    const open = /^:::\s*market\s+([A-Z, ]+)\s*$/.exec(line);
    if (open) {
      inBlock = true;
      skipping = !open[1]!.split(/[ ,]+/).includes(market);
      continue;
    }
    const other = /^:::\s*(note|warning|details)\s*(.*)$/.exec(line);
    if (other) {
      inBlock = true;
      skipping = false;
      out.push(other[1] === 'details' ? `**${other[2] || 'Details'}**` : `> **${other[1] === 'note' ? 'Note' : 'Warning'}:**`);
      continue;
    }
    if (/^:::\s*$/.test(line) && inBlock) {
      inBlock = false;
      skipping = false;
      continue;
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n');
}

// ---------- changelog and announcements (§5.4, §10.2) ----------

export function useChangelog() {
  return useQuery({
    queryKey: ['help', 'changelog'],
    queryFn: () => getJson(HELP_DATA_PATHS.changelog, ChangelogFile),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });
}

/** Entries for my role (no `roles` = everyone), newest first. */
export function entriesForRole(entries: readonly ChangelogEntry[], role: Role | null): ChangelogEntry[] {
  return entries
    .filter((e) => !e.roles?.length || (role !== null && e.roles.includes(role)))
    .sort((a, b) => (a.date === b.date ? b.id.localeCompare(a.id) : b.date.localeCompare(a.date)));
}

/** Newer than `lastSeenChangelogAt` (never seen: all of them). */
export function isUnseen(e: ChangelogEntry, lastSeenAt: string | null | undefined): boolean {
  if (!lastSeenAt) return true;
  return e.date > lastSeenAt.slice(0, 10);
}

/** §10.2: banner entries whose window contains `now`, for my role, not dismissed. Warning first, then newest. */
export function activeAnnouncements(entries: readonly ChangelogEntry[], role: Role | null, dismissed: readonly string[], now: number): ChangelogEntry[] {
  return entriesForRole(entries, role)
    .filter((e) => e.banner && e.startsAt && e.endsAt && Date.parse(e.startsAt) <= now && now < Date.parse(e.endsAt) && !dismissed.includes(e.id))
    .sort((a, b) => (a.severity === b.severity ? Date.parse(b.startsAt!) - Date.parse(a.startsAt!) : a.severity === 'warning' ? -1 : 1));
}
