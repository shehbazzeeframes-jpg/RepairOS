# Load test (Sprint 7 §2)

k6 scripts with weighted user journeys, arrival-rate executors and the story's pass criteria as k6 thresholds: a
failing measure makes `k6 run` exit non-zero (99). Everything runs in Docker; k6 is the `grafana/k6` image, so the
repo has no k6 dependency. Latest numbers: [RESULTS.md](RESULTS.md).

**Never point this at staging or production.** The scripts refuse any target that is not `localhost` or a host of the
local Docker stack (`lt-lb`, `lt-web`, …). The only exception is the one-off staging smoke in story §2.4, which needs
`LOADTEST_I_KNOW=staging-smoke`, at most 5 req/s, the tech lead present, and load-test shops created for it and
deleted afterwards. The seed script has the same guard and also refuses any database other than `repairos_loadtest`.

## What starts

`docker compose --profile loadtest` (see `docker-compose.yml`) starts a separate stack that never touches your dev
database or Redis:

| Service | What | Host port |
|---|---|---|
| `lt-postgres` | Postgres 16, `LT_PG_CPUS` (2) / `LT_PG_MEM` (4 GB), slow statements (> 500 ms) and lock waits logged | 55432 |
| `lt-pgbouncer` | PgBouncer 1.26 in **transaction mode** (like Neon's pooler), pool 40 | 56432 |
| `lt-redis` | Redis 7 (rate limits, queues) | 56379 |
| `lt-api1`, `lt-api2` | two production API builds (`apps/api/dist`), 1 CPU / 768 MB each, so shared Redis limits are exercised | – |
| `lt-worker` | the BullMQ worker (notifications, digests) | – |
| `lt-web` | the web app (`next start`) for the public status page | – |
| `lt-lb` | nginx: `:54080` round-robins the two APIs, `:54081` is the web app | 54080, 54081 |

The API env is `loadtest/config/api.env`. Its values are fixed throwaway values for this local stack and are not
secrets (they are allow-listed in `.gitleaks.toml`). Auth and shop-creation limits are raised there **only**. The
`limits` profile checks that the public-page per-IP limit still answers 429 at its real value. nginx turns k6's
`X-Loadtest-Client-IP` header into `X-Forwarded-For` (with `TRUST_PROXY=1`), so the public burst comes from 60,000
simulated phones rather than one IP.

## Run it (about 10 minutes the first time)

```bash
pnpm loadtest:build          # pnpm build + a web build pointed at lt-lb (apps/web/.next-loadtest)
pnpm loadtest:up             # databases → migrations + app role (loadtest:migrate) → APIs, worker, web, nginx
pnpm loadtest:seed           # 100 shops (10 large: 5,000 customers / 10,000 tickets each), 2,000 status tokens; ~3 min
pnpm loadtest:run baseline   # or peak | spike | public-burst | soak | limits
pnpm loadtest:down           # stop and delete the stack and its volume
```

- Shorter runs: `DURATION=3m pnpm loadtest:run peak`. Other rates: `RATE=20 pnpm loadtest:run baseline`
  (requests/s). Script problems: `LOADTEST_DEBUG=1` logs every unexpected 4xx and 409.
- The seed **empties the load-test database first** (it keeps the migrations), and you can rerun it with
  `--shops`, `--large`, `--tickets`, `--tokens`, `--large-customers` or `--large-tickets`. Fixtures (emails, ids, status
  tokens) go to `loadtest/.data/fixtures.json`, which is gitignored.
- Summaries go to `loadtest/results/<profile>-<time>.json` (gitignored). Copy the numbers into RESULTS.md.
- After recreating API containers, restart `lt-lb` (`docker compose restart lt-lb`): nginx resolves upstream IPs
  once at start and will otherwise send everything to one API.

## Profiles (story §2.1)

| Script | Load | Default duration |
|---|---|---|
| `scenarios/baseline.js` | 50 req/s mixed | 15 min |
| `scenarios/peak.js` | 150 req/s mixed | 15 min |
| `scenarios/spike.js` | 50 → 300 req/s for 2 min → 50 | about 5 min |
| `scenarios/public-burst.js` | 100 req/s on `/s/[token]` across 2,000 tokens, plus 50 req/s mixed | 5 min |
| `scenarios/soak.js` | 30 req/s mixed | 60 min |
| `scenarios/limits.js` | 2 req/s from one IP for 50 s on the public page API: the first 55 are 200, after 65 they are 429 | 50 s |

Mix (`lib/journeys.js`, §2.2): front desk 40 % (search, customer, check-in with Idempotency-Key, where 1 in 10
double-submits and must return the same ticket, then list and intake print data), technician 25 % (queue, ticket,
status change, part line through `itemsVersion`, note), checkout 15 % (check-in, line, Ready, preview, cash + card
checkout, invoice print data; 1 in 20 refunds a line), owner 15 % (dashboard, 31-day report, CSV export, a 366-day
report in about 1 in 25 journeys), background 5 % (status change that plans a notification). The weekly 5,000-row
import is not in the mix yet (the import API is being built this sprint).

## Pass criteria (k6 thresholds, `lib/common.js`)

`http_req_duration` p95 by endpoint tag: list, detail, search, dashboard and status under 300 ms; check-in and
checkout under 400 ms; 31-day report under 300 ms; 366-day report under 1,000 ms; public page under 200 ms (public
burst). Fewer than 0.1 % `server_errors` (5xx, timeouts and refused connections). Zero `conflicts_409` with code
`CONFLICT` (the API's "retries gave up" answer). Optimistic-concurrency 409s such as `ITEMS_VERSION_CHANGED` are
expected when two simulated technicians edit the same ticket, so they don't count.

Checked by hand after a run (not yet automated): the Sprint 4 stock integrity check, payments adding up per
invoice, and the slow-query log (`docker compose logs lt-api1 | grep ALERT`).

## CI

`.github/workflows/loadtest.yml` is manual (`workflow_dispatch`) and runs a short Baseline on a GitHub runner, which
is too small for Peak (story §2.4). It is never triggered by a push.
