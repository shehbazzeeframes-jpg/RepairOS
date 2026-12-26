import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { proxy } from '../proxy';
import { appCsp, cspMode, newNonce, pageKind, pageSecurity, publicCsp, staticCsp, storageImgSources } from './csp';

describe('public pages CSP (M6)', () => {
  it('nonce scripts, strict-dynamic, no framing, no base, same-origin forms', () => {
    const csp = publicCsp('abc123', { imgSources: ['https://files.example'] });
    expect(csp.split('; ')).toEqual([
      "default-src 'self'",
      "script-src 'self' 'nonce-abc123' 'strict-dynamic'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https://files.example",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ]);
    expect(publicCsp('n', { dev: true, imgSources: [] })).toContain("'strict-dynamic' 'unsafe-eval'");
  });

  it('img-src names the storage hosts from the env', () => {
    expect(storageImgSources({ STORAGE_PUBLIC_BASE_URL: 'https://cdn.example.com/files/x' })).toEqual(['https://cdn.example.com']);
    expect(storageImgSources({ STORAGE_PROVIDER: 's3', S3_BUCKET: 'repairos', R2_ACCOUNT_ID: 'acc1' })).toEqual([
      'https://acc1.r2.cloudflarestorage.com',
      'https://repairos.acc1.r2.cloudflarestorage.com',
    ]);
    expect(storageImgSources({ STORAGE_PROVIDER: 's3', S3_BUCKET: 'repairos', S3_REGION: 'eu-west-2' })).toEqual([
      'https://repairos.s3.amazonaws.com',
      'https://repairos.s3.eu-west-2.amazonaws.com',
    ]);
    expect(storageImgSources({ STORAGE_PUBLIC_BASE_URL: "javascript:alert(1)" })).toEqual([]);
    expect(storageImgSources({})).toEqual([]);
  });

  it('a fresh nonce per request', () => {
    expect(newNonce()).not.toBe(newNonce());
    expect(newNonce()).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it('proxy.ts sets the CSP on /s/* and /u/* responses and passes it to the render; not elsewhere', () => {
    for (const path of ['/s/AbCdEfGhIjKlMnOpQrStUv', '/u/AbCdEfGhIjKlMnOpQrStUv']) {
      const res = proxy(new NextRequest(`http://localhost${path}`));
      const csp = res.headers.get('content-security-policy');
      expect(csp).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
      expect(res.headers.get('x-middleware-request-content-security-policy')).toBe(csp);
    }
    expect(proxy(new NextRequest('http://localhost/api/tickets')).headers.get('content-security-policy')).toBeNull();
  });
});

describe('Sprint 7 S8: CSP on every page (SEC-05)', () => {
  const DSN = 'https://pub123@o9.ingest.de.sentry.io/77';

  it('classifies pages: public tokens, prebuilt site/help/legal, everything else is the app', () => {
    expect(pageKind('/s/AbCdEfGhIjKlMnOpQrStUv')).toBe('public');
    expect(pageKind('/u/x')).toBe('public');
    for (const p of ['/help', '/help/import-customers', '/legal/terms', '/pricing']) expect(pageKind(p)).toBe('static');
    for (const p of ['/', '/tickets/abc', '/print/invoices/1', '/sign-in', '/helpdesk', '/settings/general']) expect(pageKind(p)).toBe('app');
  });

  it('app policy: nonce + strict-dynamic, blob/data images, Sentry + PostHog connect, no frames (U10: videos on /help only), lock-down', () => {
    const csp = appCsp('n1', { imgSources: [], connectSources: ['https://o9.ingest.de.sentry.io', 'https://eu.i.posthog.com'], reportUri: 'https://r.example/x' });
    expect(csp.split('; ')).toEqual([
      "default-src 'self'",
      "script-src 'self' 'nonce-n1' 'strict-dynamic'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' blob: data:",
      "font-src 'self' data:",
      "connect-src 'self' https://o9.ingest.de.sentry.io https://eu.i.posthog.com",
      "frame-src 'none'",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      'report-uri https://r.example/x',
    ]);
    expect(csp).not.toContain('unsafe-eval');
  });

  it('static policy: no nonce, no third-party connect, frames only on /help', () => {
    expect(staticCsp({})).toContain("script-src 'self' 'unsafe-inline'");
    expect(staticCsp({})).toContain("connect-src 'self';");
    expect(staticCsp({})).toContain("frame-src 'none'");
    expect(staticCsp({ videos: true })).toContain('frame-src https://www.youtube-nocookie.com https://player.vimeo.com');
  });

  it('report-only by default, enforced with CSP_MODE=enforce; public pages always enforced', () => {
    expect(cspMode({})).toBe('report-only');
    expect(cspMode({ CSP_MODE: 'enforce' })).toBe('enforce');
    expect(pageSecurity('/tickets', {}).header).toBe('Content-Security-Policy-Report-Only');
    expect(pageSecurity('/tickets', { CSP_MODE: 'enforce' }).header).toBe('Content-Security-Policy');
    expect(pageSecurity('/s/AbCdEfGhIjKlMnOpQrStUv', {}).header).toBe('Content-Security-Policy');
  });

  it('reports go to Sentry for the sampled share only; Sentry/PostHog hosts only on app pages', () => {
    const env = { NEXT_PUBLIC_SENTRY_DSN: DSN, NEXT_PUBLIC_POSTHOG_KEY: 'phc_x', CSP_REPORT_SAMPLE_RATE: '0.1' };
    expect(pageSecurity('/tickets', env, () => 0.05).policy).toContain('report-uri https://o9.ingest.de.sentry.io/api/77/security/?sentry_key=pub123');
    expect(pageSecurity('/tickets', env, () => 0.5).policy).not.toContain('report-uri');
    expect(pageSecurity('/tickets', env).policy).toContain('connect-src \'self\' https://o9.ingest.de.sentry.io https://eu.i.posthog.com');
    const site = pageSecurity('/pricing', env, () => 0).policy;
    expect(site).not.toContain('posthog');
    expect(site).toContain('report-uri');
    expect(pageSecurity('/tickets', {}).policy).toContain("connect-src 'self';");
  });

  it('proxy: app pages get a nonce policy passed to the render; prebuilt pages none; /api untouched', () => {
    const app = proxy(new NextRequest('http://localhost/tickets'));
    const policy = app.headers.get('content-security-policy-report-only');
    expect(policy).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
    expect(app.headers.get('x-middleware-request-content-security-policy')).toBe(policy);
    const help = proxy(new NextRequest('http://localhost/help/getting-started'));
    expect(help.headers.get('content-security-policy-report-only')).toContain("'unsafe-inline'");
    expect(help.headers.get('x-middleware-request-content-security-policy')).toBeNull();
    const api = proxy(new NextRequest('http://localhost/api/tickets', { headers: { 'x-repairos-internal': 'forged' } }));
    expect(api.headers.get('content-security-policy')).toBeNull();
    expect(api.headers.get('content-security-policy-report-only')).toBeNull();
    expect(api.headers.get('x-middleware-request-x-repairos-internal')).toBeNull();
  });

  it('U4 + U10: rewritten site pages carry the static CSP of the page they render; help keeps video frames; /site/* is 404', () => {
    const help = proxy(new NextRequest('http://localhost/help/check-in-a-device'));
    expect(help.headers.get('x-middleware-rewrite')).toContain('/site/out-us/help/check-in-a-device');
    const helpPolicy = help.headers.get('content-security-policy-report-only') ?? '';
    expect(helpPolicy).toContain('frame-src https://www.youtube-nocookie.com https://player.vimeo.com');
    expect(help.headers.get('x-robots-tag')).toContain('noindex');
    for (const path of ['/', '/pricing?region=uk', '/early-access', '/legal/terms', '/features']) {
      const res = proxy(new NextRequest(`http://localhost${path}`));
      expect(res.headers.get('x-middleware-rewrite'), path).toContain('/site/out-');
      const policy = res.headers.get('content-security-policy-report-only') ?? '';
      expect(policy, path).toContain("frame-ancestors 'none'");
      expect(policy, path).toContain("frame-src 'none'");
    }
    // OBS-2: app pages (which host the in-app help panel) never allow the video providers; /help/* does, signed in
    // or out. Other prebuilt pages allow no frames.
    for (const path of ['/tickets', '/customers/import', '/profile/security', '/', '/helpdesk']) {
      const policy = pageSecurity(path, { CSP_MODE: 'enforce' }).policy;
      if (pageKind(path) !== 'app') continue;
      expect(policy, path).toContain("frame-src 'none'");
      expect(policy, path).not.toMatch(/youtube|vimeo/);
    }
    const signedInHelp = proxy(new NextRequest('http://localhost/help/check-in-a-device', { headers: { cookie: 'repairos.session_token=x' } }));
    expect(signedInHelp.headers.get('x-middleware-rewrite')).toContain('/site/in-');
    expect(signedInHelp.headers.get('content-security-policy-report-only')).toContain('frame-src https://www.youtube-nocookie.com https://player.vimeo.com');
    expect(pageSecurity('/site/in-us/pricing', {}).policy).toContain("frame-src 'none'");
    const enforced = pageSecurity('/site/in-us/help/x', { CSP_MODE: 'enforce' });
    expect(enforced.header).toBe('Content-Security-Policy');
    expect(enforced.policy).toContain('player.vimeo.com');
    expect(proxy(new NextRequest('http://localhost/site/out-us/pricing')).status).toBe(404);
    const signedInHome = proxy(new NextRequest('http://localhost/', { headers: { cookie: 'repairos.session_token=x' } }));
    expect(signedInHome.headers.get('x-middleware-rewrite')).toBeNull();
    expect(signedInHome.headers.get('content-security-policy-report-only')).toMatch(/'nonce-/);
  });
});
