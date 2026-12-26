import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ANALYTICS_EVENT_NAMES } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { posthogOptions, track } from './analytics';
import { browserSentryOptions } from './sentry-browser';

const SRC = join(__dirname, '..');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('product analytics privacy (PB4)', () => {
  it('PostHog: no autocapture, no recording, memory persistence, no IP, no external scripts or flags', () => {
    expect(posthogOptions()).toMatchObject({
      autocapture: false,
      capture_pageview: false,
      capture_pageleave: false,
      disable_session_recording: true,
      persistence: 'memory',
      disable_persistence: true,
      ip: false,
      disable_external_dependency_loading: true,
      advanced_disable_flags: true,
      mask_all_text: true,
    });
    const sent = posthogOptions().before_send({ event: 'x', properties: { $current_url: 'https://app/tickets/abc?q=jane', path: '/tickets/[id]' } });
    expect(sent?.properties).toEqual({ path: '/tickets/[id]' });
  });

  it('track() drops unknown properties and events (never sent)', () => {
    // @ts-expect-error amount is not an allowed property
    expect(track('checkout_completed', { tenderCount: 1, amount: 100 })).toBe(false);
    // @ts-expect-error not a listed event
    expect(track('customer_viewed', {})).toBe(false);
  });

  it('every track() call site uses a listed event; nothing calls PostHog or the browser SDK directly', () => {
    const allowed = new Set<string>(ANALYTICS_EVENT_NAMES);
    for (const file of files(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\btrack\(\s*(['"`])([^'"`]+)\1/g)) expect(allowed.has(m[2]!), `${file}: ${m[2]}`).toBe(true);
      if (!file.endsWith(join('lib', 'analytics.ts'))) expect(text, file).not.toMatch(/from 'posthog-js'|import\('posthog-js'\)|posthog\.capture/);
      if (!file.endsWith(join('lib', 'sentry-browser.ts'))) expect(text, file).not.toMatch(/@sentry\/browser/);
    }
  });

  it('the SDKs load only from the signed-in (app) layout, never public, print-only or marketing layouts', () => {
    const users = files(join(SRC, 'app')).filter((f) => /<Telemetry\b/.test(readFileSync(f, 'utf8')));
    expect(users.map((f) => f.slice(SRC.length))).toEqual([join('/app', '(main)', '(app)', 'layout.tsx')]);
  });
});

describe('browser Sentry privacy (PB3.2)', () => {
  it('strict data collection, no traces, scrubbing hooks', () => {
    const o = browserSentryOptions('https://k@o1.ingest.sentry.io/1');
    expect(o.dataCollection).toMatchObject({ userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false });
    expect(o.tracesSampleRate).toBe(0);
    const e = o.beforeSend({ message: 'failed for jane@example.com', request: { url: '/customers?q=jane', headers: { cookie: 'x' } } });
    expect(JSON.stringify(e)).not.toMatch(/jane|cookie/);
  });
});
