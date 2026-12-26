'use client';

/*
 * In-app help (spec sprint7 §0.2, §5): the build-time help JSON (app/help-data, built by lib/content/load.ts) and the
 * route → article map it carries (published articles only, HC2.3).
 */

import { ChangelogFile, HelpVideo, type ChangelogEntry, type CountryCode, type Role } from '@repairos/contracts';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { routeTemplate } from './support';

export const HELP_DATA_PATHS = {
  index: '/help-data/index.json',
  article: (slug: string) => `/help-data/articles/${encodeURIComponent(slug)}`,
  changelog: '/help-data/changelog.json',
} as const;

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
export const HelpIndex = z.object({
  articles: z.array(HelpIndexEntry),
  /** Route template → published article slugs. */
  routes: z.record(z.string(), z.array(z.string())).default({}),
});
export type HelpIndex = z.infer<typeof HelpIndex>;

export const HelpArticle = HelpIndexEntry.extend({
  body: z.string(),
  video: HelpVideo.nullable().optional(),
  related: z.array(z.object({ slug: z.string(), title: z.string(), summary: z.string().optional() })).default([]),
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

/** Published articles for this page's route template, from the build's route map (story 4.6: drafts get no "?"). */
export function articlesForRoute(index: HelpIndex, pathname: string): HelpIndexEntry[] {
  const slugs = index.routes[routeTemplate(pathname)] ?? [];
  return slugs
    .map((slug) => index.articles.find((a) => a.slug === slug && a.status === 'published'))
    .filter((a): a is HelpIndexEntry => a !== undefined);
}

export function useRouteHelp(pathname: string): HelpIndexEntry[] {
  const index = useHelpIndex();
  return index.data ? articlesForRoute(index.data, pathname) : [];
}

/** `/help/{slug}?market=GB` (U11, U12: in-app links carry the shop's market and open in a new tab). */
export function helpHref(slug: string, market: CountryCode | string, extra = ''): string {
  return `/help/${encodeURIComponent(slug)}?market=${encodeURIComponent(market)}${extra}`;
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
