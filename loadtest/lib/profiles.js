/**
 * Load profiles (story §2.1). Rates are in HTTP requests per second; iterations/s = rate / REQUESTS_PER_ITERATION.
 * Durations can be shortened for a quick local run with DURATION (e.g. DURATION=2m); RESULTS.md records what ran.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { api, countServerError, ctxFor, json, ORIGIN, pick, SHOPS, signInAll, TARGET, thresholds, uuid, WEB } from './common.js';
import { mixed, REQUESTS_PER_ITERATION } from './journeys.js';

const ips = (n) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
const publicLatency = new Trend('public_page_ms', true);

const importPreviewMs = new Trend('import_preview_ms', true);
const importCompleteS = new Trend('import_complete_s');
const importFailed = new Counter('import_failed');

const its = (rps) => Math.max(1, Math.round(rps / REQUESTS_PER_ITERATION));
const dur = (def) => __ENV.DURATION || def;

const mixedScenario = (rps, duration, extra = {}) => ({
  executor: 'constant-arrival-rate',
  exec: 'mixedJourney',
  rate: its(rps),
  timeUnit: '1s',
  duration,
  preAllocatedVUs: Math.max(20, its(rps) * 4),
  maxVUs: Math.max(100, its(rps) * 20),
  ...extra,
});

const importScenario = (duration, every) => ({
  executor: 'constant-arrival-rate',
  exec: 'customerImport',
  rate: 1,
  timeUnit: every,
  duration,
  preAllocatedVUs: 1,
  maxVUs: 3,
});

export function buildOptions(profile) {
  const rate = Number(__ENV.RATE || 0);
  const scenarios = {
    baseline: { mix: mixedScenario(rate || 50, dur('15m')) },
    peak: { mix: mixedScenario(rate || 150, dur('15m')) },
    soak: { mix: mixedScenario(rate || 30, dur('60m')), imports: importScenario(dur('60m'), __ENV.IMPORT_EVERY || '10m') },
    // Baseline mix plus the background customer import (story §2.2: 5,000 rows per 10 minutes; IMPORT_EVERY=2m gives
    // more samples in a short run).
    import: { mix: mixedScenario(rate || 50, dur('10m')), imports: importScenario(dur('10m'), __ENV.IMPORT_EVERY || '2m') },
    spike: {
      mix: {
        executor: 'ramping-arrival-rate',
        exec: 'mixedJourney',
        startRate: its(50),
        timeUnit: '1s',
        preAllocatedVUs: its(300) * 4,
        maxVUs: its(300) * 20,
        stages: [
          { target: its(50), duration: __ENV.WARMUP || '1m' },
          { target: its(300), duration: '10s' },
          { target: its(300), duration: dur('2m') },
          { target: its(50), duration: '10s' },
          { target: its(50), duration: __ENV.COOLDOWN || '2m' },
        ],
      },
    },
    'public-burst': {
      mix: mixedScenario(50, dur('5m')),
      public: {
        executor: 'constant-arrival-rate',
        exec: 'publicPage',
        rate: rate || 100,
        timeUnit: '1s',
        duration: dur('5m'),
        preAllocatedVUs: 100,
        maxVUs: 400,
      },
    },
    // One IP above the real per-IP public page limit (60/min): 429s must appear (story §2.4, limits at real values).
    limits: {
      limit: { executor: 'constant-arrival-rate', exec: 'limitProbe', rate: 2, timeUnit: '1s', duration: '50s', preAllocatedVUs: 1, maxVUs: 1 },
    },
  }[profile];
  return {
    scenarios,
    thresholds: profile === 'limits' ? { 'checks{probe:limit}': ['rate>0.99'] } : { ...thresholds(profile), ...(scenarios.imports ? { import_failed: ['count<1'] } : {}) },
    summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
    discardResponseBodies: false,
    noConnectionReuse: false,
    setupTimeout: '300s',
  };
}

export function setup() {
  return { cookies: signInAll(), started: Date.now() };
}

export function mixedJourney(data) {
  mixed(ctxFor(data.cookies));
}

/** A customer opening their status page from a notification: 2,000 tokens, each from its own IP. */
export function publicPage() {
  const shop = pick(SHOPS);
  const token = pick(shop.tokens);
  const res = http.get(`${WEB}/s/${token}`, {
    headers: { 'X-Loadtest-Client-IP': ips(Math.floor(Math.random() * 60000)) },
    tags: { ep: 'public', name: 'GET /s/[token]' },
    timeout: '20s',
  });
  countServerError(res, 'public');
  publicLatency.add(res.timings.duration);
  check(res, { 'public ok': (r) => r.status === 200 });
}

let probes = 0;
/** 100 public-page API calls in 50 s from one client IP across several tokens: after 60 in the minute → 429. */
export function limitProbe() {
  const shop = SHOPS[0];
  const res = http.get(`${TARGET}/api/public/s/${shop.tokens[probes % shop.tokens.length]}`, {
    headers: { 'X-Loadtest-Client-IP': '10.99.99.99' },
    tags: { ep: 'limit' },
  });
  probes += 1;
  if (probes <= 55) check(res, { 'under the limit: 200': (r) => r.status === 200 }, { probe: 'limit' });
  if (probes > 65) check(res, { 'over the limit: 429': (r) => r.status === 429 }, { probe: 'limit' });
}

let importRuns = 0;
/**
 * Background (story §2.2): one 5,000-row customer import (upload + dry run, commit, wait for the batch). Small shops
 * only (the large ones carry the history the reports read), a different one each time; emails are unique per run so
 * every row is a create.
 */
export function customerImport(data) {
  const rows = Number(__ENV.IMPORT_ROWS || 5000);
  const small = SHOPS.filter((s) => !s.large);
  const shop = small[(__VU * 7 + importRuns++) % small.length];
  const ctx = { shop, cookie: data.cookies[shop.index], requests: 0 };
  const run = `${Date.now().toString(36)}${__VU}`;
  const lines = ['first_name,last_name,email,external_id'];
  for (let k = 0; k < rows; k++) lines.push(`Imp${k},Run ${run},imp-${run}-${k}@loadtest.test,IMP-${run}-${k}`);
  const started = Date.now();
  const res = http.post(
    `${TARGET}/api/imports/customers/preview`,
    { file: http.file(lines.join('\r\n') + '\r\n', 'customers.csv', 'text/csv') },
    { headers: { Origin: ORIGIN, Cookie: ctx.cookie, 'X-Shop-Id': shop.shopId }, tags: { ep: 'import', name: 'POST import preview' }, timeout: '60s' },
  );
  countServerError(res, 'import');
  importPreviewMs.add(res.timings.duration);
  const preview = res.status === 200 ? json(res) : null;
  if (!preview || preview.counts?.create !== rows) {
    importFailed.add(1, { step: 'preview' });
    console.warn(`import preview ${res.status}: ${String(res.body).slice(0, 300)}`);
    return;
  }
  const commit = api(ctx, 'POST', `/api/imports/previews/${preview.previewId}/commit`, null, 'import', { idempotencyKey: uuid(), expect: [202], name: 'POST import commit' });
  const batchId = commit.status === 202 ? json(commit)?.batchId : null;
  if (!batchId) {
    importFailed.add(1, { step: 'commit' });
    return;
  }
  let status = 'QUEUED';
  let b = null;
  while (Date.now() - started < 9 * 60_000 && ['QUEUED', 'RUNNING'].includes(status)) {
    sleep(2);
    b = json(api(ctx, 'GET', `/api/imports/${batchId}`, null, 'import', { name: 'GET import batch' }));
    status = b?.status ?? status;
  }
  importCompleteS.add((Date.now() - started) / 1000);
  const ok = status === 'COMPLETED' && b?.createdCount === rows;
  if (!ok) {
    importFailed.add(1, { step: 'batch' });
    console.warn(`import batch ${batchId} ended ${status}: ${JSON.stringify(b).slice(0, 300)}`);
  }
  check(b, { 'import completed': () => ok });
}
