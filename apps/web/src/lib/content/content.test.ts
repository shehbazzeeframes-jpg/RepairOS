import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { HelpArea, LEGAL_MARKER_PATTERN, LegalSlug } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { listDirectives } from './directives';
import { parseFrontmatter } from './frontmatter';
import {
  contentDir,
  helpAreas,
  helpRouteMap,
  loadChangelog,
  loadHelpArticles,
  loadLegalPages,
} from './load';

/**
 * Build tests for the content in `apps/web/content` (HC1.3, HC1.5, HC2.3, U16). They run in `pnpm test`, so a bad
 * article, a route that doesn't exist or a legal placeholder on a published page fails CI before the build.
 */

const APP_DIR = join(__dirname, '..', '..', 'app');

/** App route templates from the page files under `src/app/(main)` (route groups dropped; the site variants excluded). */
function appRouteManifest(): Set<string> {
  const routes = new Set<string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name === 'page.tsx') {
        const segments = relative(APP_DIR, dir)
          .split(sep)
          .filter((s) => s !== '' && !/^\(.*\)$/.test(s));
        if (segments[0] === 'site') continue;
        routes.add(`/${segments.join('/')}`);
      }
    }
  };
  walk(APP_DIR);
  return routes;
}

/**
 * Routes from Sprint 7 features being built on other branches (imports, account security). Articles about them are
 * drafts; remove an entry once its page is merged (the test then checks it for real).
 */
const PENDING_ROUTES = new Set([
  '/customers/import',
  '/tickets/import',
  '/settings/imports',
  '/settings/imports/[batchId]',
  '/profile/security',
]);

/** Story HC1.6 launch articles + PB5.4. */
const LAUNCH_SLUGS = [
  'getting-started-in-15-minutes',
  'set-up-tax',
  'build-your-price-list',
  'invite-your-team-and-roles',
  'check-in-a-device',
  'statuses-and-automatic-messages',
  'status-page-and-quote-approval',
  'printing-receipts-and-labels',
  'barcode-scanners',
  'products-stock-and-stock-takes',
  'purchase-orders',
  'checkout-split-payments-and-refunds',
  'opening-and-closing-the-register',
  'reports-and-csv-export',
  'trial-subscription-and-read-only',
  'import-customers-and-devices',
  'import-open-repairs',
  'import-products-and-services',
  'customer-data-requests',
  'two-step-verification-and-sessions',
  'messaging-email-sms-and-whatsapp',
  'repairos-is-down',
];

const all = loadHelpArticles({ includeDrafts: true });
const published = loadHelpArticles({ includeDrafts: false });

describe('help content', () => {
  it('parses every article against the contract (loading throws otherwise)', () => {
    expect(all.length).toBeGreaterThanOrEqual(LAUNCH_SLUGS.length);
  });

  it('has every launch article', () => {
    const slugs = new Set(all.map((a) => a.slug));
    expect(LAUNCH_SLUGS.filter((s) => !slugs.has(s))).toEqual([]);
  });

  it('uses lowercase-dash slugs', () => {
    for (const a of all) expect(a.slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it('names only app routes that exist (HC2.3)', () => {
    const manifest = appRouteManifest();
    const missing = all.flatMap((a) =>
      a.routes
        .filter((r) => !manifest.has(r) && !PENDING_ROUTES.has(r))
        .map((r) => `${a.slug}: ${r}`),
    );
    expect(missing).toEqual([]);
  });

  it('keeps pending routes out of published articles', () => {
    const leaked = published.flatMap((a) =>
      a.routes.filter((r) => PENDING_ROUTES.has(r)).map((r) => `${a.slug}: ${r}`),
    );
    expect(leaked).toEqual([]);
  });

  it('gives the go/no-go pages a "?" article', () => {
    const map = helpRouteMap(published);
    for (const route of ['/tickets/new', '/tickets/[id]', '/sales', '/sales/register'])
      expect(map[route]?.length).toBeGreaterThan(0);
  });

  it('gives every image alt text (HC1.5)', () => {
    const bad = all.flatMap((a) => {
      const empty = [...a.body.matchAll(/!\[\s*\]\(/g)].map(
        () => `${a.slug}: markdown image without alt`,
      );
      const html = [...a.body.matchAll(/<img\b(?![^>]*\balt="[^"]+")[^>]*>/g)].map(
        () => `${a.slug}: <img> without alt`,
      );
      return [...empty, ...html];
    });
    expect(bad).toEqual([]);
  });

  it('only links to articles that exist, and never from a published article to a draft', () => {
    const bySlug = new Map(all.map((a) => [a.slug, a]));
    const bad: string[] = [];
    for (const a of all) {
      for (const m of a.body.matchAll(/\]\(\/help\/([a-z0-9-]+)/g)) {
        const target = bySlug.get(m[1] as string);
        if (!target) bad.push(`${a.slug} → ${m[1]} (missing)`);
        else if (a.status === 'published' && target.status === 'draft')
          bad.push(`${a.slug} → ${m[1]} (draft)`);
      }
      for (const r of a.related) if (!bySlug.has(r)) bad.push(`${a.slug} related ${r} (missing)`);
    }
    expect(bad).toEqual([]);
  });

  it('uses market blocks only in articles that list those markets, with closed fences', () => {
    for (const a of all) {
      for (const d of listDirectives(a.body)) {
        if (d.kind === 'market') expect(a.markets, a.slug).toContain(d.arg);
      }
      const opens = (a.body.match(/^:::\w+/gm) ?? []).length;
      const closes = (a.body.match(/^:::\s*$/gm) ?? []).length;
      expect(closes, `${a.slug}: unclosed :::`).toBe(opens);
    }
  });

  it('starts headings at # (rendered as h2) and keeps one level of nesting', () => {
    for (const a of all) {
      expect(a.headings.length, `${a.slug} has no # headings`).toBeGreaterThan(0);
      expect(a.body, a.slug).not.toMatch(/^###\s/m);
    }
  });

  it('covers every help area with a published article', () => {
    const covered = new Set(helpAreas(published).map((a) => a.area));
    expect(HelpArea.options.filter((a) => !covered.has(a))).toEqual([]);
  });
});

describe('changelog', () => {
  it('parses every entry and sorts newest first', () => {
    const entries = loadChangelog();
    expect(entries.length).toBeGreaterThan(0);
    const dates = entries.map((e) => e.date);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it('links only to help articles that exist', () => {
    const slugs = new Set(all.map((a) => a.slug));
    for (const e of loadChangelog()) if (e.help) expect(slugs.has(e.help), e.id).toBe(true);
  });
});

describe('legal pages (U16)', () => {
  const pages = loadLegalPages();
  it('has every legal page', () => {
    expect(pages.map((p) => p.slug).sort()).toEqual([...LegalSlug.options].sort());
  });

  it('has no [LEGAL: …] placeholder on a published page', () => {
    const bad = pages.filter(
      (p) => p.status === 'published' && new RegExp(LEGAL_MARKER_PATTERN.source).test(p.body),
    );
    expect(bad.map((p) => p.slug)).toEqual([]);
  });
});

describe('frontmatter parser', () => {
  it('parses scalars, arrays and one nested map', () => {
    const { data, body } = parseFrontmatter(
      [
        '---',
        'title: "A: b"',
        'order: 3',
        'flag: true',
        'list: [a, "b c"]',
        'video:',
        '  provider: none',
        '  title: Hi',
        '---',
        '',
        'Body',
      ].join('\n'),
    );
    expect(data).toEqual({
      title: 'A: b',
      order: 3,
      flag: true,
      list: ['a', 'b c'],
      video: { provider: 'none', title: 'Hi' },
    });
    expect(body.trim()).toBe('Body');
  });

  it('returns no data without frontmatter (the schema then rejects the file)', () => {
    expect(parseFrontmatter('# No frontmatter').data).toEqual({});
  });

  it('rejects YAML it does not understand', () => {
    expect(() => parseFrontmatter(['---', 'a:', '  - b', '---'].join('\n'))).toThrow();
  });

  it('finds the content folder', () => {
    expect(contentDir()).toMatch(/content$/);
  });
});
