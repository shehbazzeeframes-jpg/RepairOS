/**
 * Load profiles (story §2.1). Rates are in HTTP requests per second; iterations/s = rate / REQUESTS_PER_ITERATION.
 * Durations can be shortened for a quick local run with DURATION (e.g. DURATION=2m); RESULTS.md records what ran.
 */
import http from 'k6/http';
import { check } from 'k6';
import { Trend } from 'k6/metrics';
import { ctxFor, pick, SHOPS, serverErrors, signInAll, TARGET, thresholds, WEB } from './common.js';
import { mixed, REQUESTS_PER_ITERATION } from './journeys.js';

const ips = (n) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
const publicLatency = new Trend('public_page_ms', true);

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

export function buildOptions(profile) {
  const rate = Number(__ENV.RATE || 0);
  const scenarios = {
    baseline: { mix: mixedScenario(rate || 50, dur('15m')) },
    peak: { mix: mixedScenario(rate || 150, dur('15m')) },
    soak: { mix: mixedScenario(rate || 30, dur('60m')) },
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
    thresholds: profile === 'limits' ? { 'checks{probe:limit}': ['rate>0.99'] } : thresholds(profile),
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
  serverErrors.add(res.status === 0 || res.status >= 500);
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
