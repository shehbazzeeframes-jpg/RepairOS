# Load test results

## Run 2: 2026-12-26, after PERF-01/PERF-02 (DevOps, local Docker)

**Verdict: Baseline FAIL on the Run 1 configuration, PASS on all but one budget after a pool-size fix; Peak, Public
burst, Spike and Soak FAIL.** PERF-01 removed the per-query connection churn. With the Run 1 pool settings (Prisma
`connection_limit=30` per API, 60 in total, over PgBouncer's 40), the stack still collapsed under Baseline after 6 to
11 minutes. With `connection_limit=10` (20 in total), a fresh 15-minute Baseline ran with **0 errors, no pool waits,
and every p95 in budget except checkout (424 ms against 400 ms)**. That is now the default of the load-test stack.
Peak still fails, because a 4-vCPU box runs out of CPU at about **85 served req/s**. The launch gate G11 (Baseline passes
with ≥ 3× headroom) is **not met yet**: checkout misses by 24 ms, and this box has about 1.7× headroom over Baseline.

### Setup

| | |
|---|---|
| Code | `integration/sprint7` at 59df3ac (PERF-01 request-scoped transactions, session fast path, dashboard 20 statements, PERF-02 503), production builds |
| Machine | Same as Run 1: 4 vCPU, 15 GB, one box for k6, APIs, worker, web, nginx, PgBouncer and Postgres. Same container limits |
| Data | Same seed as Run 1 (100 shops, 10 large with 5,000 customers and 10,000 closed tickets each, 2,000 status tokens); private database `repairos_s7lt`, Redis db 2. Seeding took 99 to 237 s. **Reseeded before every run** except Baseline 2 (see "Data growth") |
| Durations | **Full length** this time: Baseline and Peak 15 min, Public burst 5 min, Spike about 5 min, Soak **15 min** (story: 60) with the 5,000-row import every 10 min. Experiments: 15-min Baselines, 5-min Peaks |
| Pooling | Run 1 config: PgBouncer transaction mode, `default_pool_size` 40, Prisma `pgbouncer=true&connection_limit=30` per API. Experiments below change only the pool size and the number of API processes |
| Observability | New in the harness: 503 / other 5xx / timeouts counted separately, PrismaService counters via the inspector (`counters.sh`), `pg_stat_statements`, PgBouncer `SHOW POOLS` and `pg_stat_activity` every 5 s, k6 per-request CSV, `cpu-profile.sh`, `checks.sh` |

### Results on the Run 1 configuration (p95 ms; target in brackets)

| Endpoint class | Baseline 1 | Baseline 2 (grown data) | Peak 150 | Public burst | Spike 50→300→50 | Soak 30 (15 min) |
|---|---|---|---|---|---|---|
| list (300) | 1,252 | 5,012 | 20,001 | 4,851 | 5,020 | 3,387 |
| detail (300) | 1,433 | 5,419 | 20,001 | 5,071 | 5,107 | 3,651 |
| search (300) | 1,533 | 5,573 | 20,002 | 5,184 | 5,192 | 3,711 |
| dashboard (300) | 1,962 | 6,573 | 20,002 | 5,727 | 5,807 | 4,887 |
| status change (300) | 2,526 | 8,877 | 20,001 | 7,862 | 7,556 | 6,205 |
| check-in (400) | 3,070 | 9,681 | 20,001 | 8,490 | 7,820 | 6,816 |
| checkout (400) | 2,736 | 8,482 | 7,968 | 7,502 | 6,337 | 7,639 |
| 31-day report (300) | 1,283 | 5,307 | 20,001 | 5,142 | 5,790 | 3,710 |
| 366-day report (1,000) | **902** | 5,513 | 20,003 | 5,244 | 6,018 | 4,335 |
| public page `/s/[token]` (200) | | | | 20,001 (timeouts) | | |
| **5xx + timeouts (< 0.1 %)** | **0 %** | 6.1 % | 71.9 % | 30.0 % | 47.5 % | 0.45 % |
| of which 503 / other 5xx / timeouts | 0 / 0 / 0 | 2,332 / 29 / 0 | 45,998 / 2,296 / 6,136 | 3,686 / 340 / 2,736 | 15,735 / 0 / 0 | 53 / 63 / 0 |
| achieved req/s | 48.6 | 41.5 | 79.8 | 68.7 | 99.7 | 27.6 |
| `CONFLICT` 409s (0) | 0 | 0 | 0 | 0 | 0 | 0 |
| k6 exit | 99 | 99 | 99 | 99 | 99 | 99 |

Bold = meets its target. The medians tell the real story: in Baseline 1, list was 26 ms, check-in 116 ms and dashboard
78 ms. Minutes before the collapse met nearly every budget (Baseline 2 minute 3: list 74, detail 110, dashboard 194,
check-in 329, checkout 488). The p95s come from the collapse.

**How it fails (all runs on this configuration):** the stack is healthy, then tips into a stall it doesn't leave while
load lasts. Baseline 1 stalled from minute 11 to 13 and recovered. Baseline 2 stalled from minute 8 to the end. In
Soak, p95 crept up from 112 ms (minute 2) to 1.1 s (minute 9) and 8.4 s (minute 13). During a stall:

- PgBouncer `SHOW POOLS`: all 40 server connections active, about 20 clients waiting (`cl_waiting` max 21).
- `pg_stat_activity`: 37 to 40 sessions `idle in transaction (ClientRead)`, transactions 0.5 to 3.6 s old, with fast
  statements and 17 ms or more between them. Postgres is waiting on the API, not the other way round.
- CPU drops (APIs about 35 %, Postgres about 50 % of a core), and CFS throttling of the APIs doesn't rise. Nothing is
  CPU-bound.
- Row-lock waits over 500 ms (logged): `shop_ticket_settings` (the per-shop ticket number, `nextTicketNumber`) and
  `products` (stock). The mean of the `nextNumber` UPDATE went from 2.7 ms (Baseline 1) to 20 ms (Baseline 2). That is
  lock wait behind other check-ins of the same shop, whose transactions stay open longer during the stall.
- Postgres statement time (`pg_stat_statements`): 227 s in Baseline 1 and 635 s in Baseline 2 over 900 s, for the
  same request rate.

**What is ruled out:**

- **A request needing a second connection while it holds a transaction.** With `connection_limit=1` per API, the whole
  mix ran at about 5 req/s with medians of 20 to 140 ms and nothing near the 2 s `maxWait`.
- **API process CPU.** At 30 req/s the main thread was 80 % idle (`cpu-profile.sh`; `@prisma/client` was the biggest
  busy share). With 4 API processes (pool 15 each, still 60 in total), Baseline collapsed at minute 7 anyway: 3.5 %
  errors, APIs at 25 % CPU each.
- **CPU throttling**: about 7 throttled periods a minute per API in steady state, and none extra during stalls.
- **PERF-01 regressions**: `standaloneOps` stayed at 0 in every run except 3 in Soak (from the import worker).

### The configuration fix: fewer pooled connections

| Config (Baseline 50, 15 min, fresh seed) | Errors | 503 / other 5xx | Pool waits (`BEGIN` > 200 ms) | p95 list / detail / search / dashboard / status / check-in / checkout / r31 / r366 | Postgres statement time |
|---|---|---|---|---|---|
| 2 APIs × `connection_limit=30` (Run 1 config) | 0 % (B1) / 6.1 % (B2) | 0 / 0 and 2,332 / 29 | 2,895 / 24,650 | see above | 227 / 635 s |
| 4 APIs × 15 | 3.5 % | 1,385 / 6 | 21,833 | 4,483 / 4,754 / 4,876 / 5,697 / 7,757 / 8,277 / 8,714 / 4,636 / 5,073 | 665 s |
| **2 APIs × 10** | **0 %** | **0 / 0** | **0** | **93 / 137 / 164 / 259 / 284 / 369** / 424 / **118 / 221** | **140 s** |

With 20 connections over PgBouncer's 40, PgBouncer never queued (`cl_waiting` 0 for 15 minutes, at most 16 sessions
in a transaction). Every minute had a p95 under 800 ms, with 0 dropped iterations, 48.9 req/s achieved, and only 2
slow-query alerts. Excess requests now wait in Prisma's own queue, where they hold no transaction and no row lock.
Fewer concurrent transactions also made each one shorter: the ticket-list statement's mean went from 10 ms to 1.4 ms.
Postgres did a fifth of the work for the same requests. This matches `packages/db/PERF.md` (a bigger pool made p95
worse on this box). Prisma's own default on 4 vCPUs would have been 9; the explicit 30 in `loadtest/config/api.env`
was the misconfiguration.

Peak on the fixed config (5 min):

| Config (Peak 150, 5 min, fresh seed) | Errors | 503 / other 5xx / timeouts | Served req/s | p95 (ms) | CPU (% of a core) |
|---|---|---|---|---|---|
| 2 APIs × 30 (15 min, above) | 71.9 % | 45,998 / 2,296 / 6,136 | about 22 | 20,000 (timeouts) | APIs 26, Postgres 33 |
| 2 APIs × 10 | 24.6 % | 9,047 / **0 / 0** | **about 84** | 4,100 to 6,500 | APIs **80** (max 96), Postgres 108 |
| 4 APIs × 5 | 22.7 % | 8,336 / 0 / 0 | about 87 | 4,100 to 6,300 | APIs 4 × 49, Postgres 102 |

Overload is now clean: only 503s with `Retry-After`, no 500s, no timeouts, and no PgBouncer queue. **What limits
throughput now is CPU per request on a box that shares 4 vCPUs between everything:** about 23 ms of API CPU and 12 ms
of Postgres CPU per served request. That saturates at about 85 req/s here, and doubling the API processes added only 3
req/s because the box was full. Peak (150 req/s) needs about twice this CPU (separate machines for the database and
the APIs, as in production) or a lower cost per request (below).

### Before → after (Baseline, 50 req/s)

| | Run 1 (fresh stack) | Run 2, Run 1 config | Run 2, pool 10 |
|---|---|---|---|
| 5xx + timeouts | 1.3 % | 0 % (B1), 6.1 % (B2) | **0 %** |
| 500s on pool exhaustion | 4,021 "Unable to start a transaction" (15 min, recorded run) | 29 (B2); the rest answer **503** | 0 |
| p95 list / dashboard / check-in | 6,820 / 7,660 / 9,970 | 1,252 / 1,962 / 3,070 (B1) | **93 / 259 / 369** |
| achieved req/s | 33 | 48.6 | 48.9 |
| PgBouncer | 40 active, 19 waiting | 40 active, up to 21 waiting during stalls | at most 16 in a transaction, 0 waiting |
| `ALERT slow-query sql=BEGIN` | 7,557 (15 min) | 2,895 (B1), 24,650 (B2) | **0** |
| round trips / statements / transactions per request | dashboard 113 statement phases, detail 93 (one transaction per query) | **27.9 / 18.7 / 2.49** (mix average), `standaloneOps` 0 | same |
| CPU (% of a core) | APIs 12–29, Postgres 8–18 | APIs 52, Postgres 67 (B1) | APIs 56, Postgres 75 |
| Peak 150: errors / served req/s | 71.9 % / about 12 | 71.9 % / about 22 | 24.6 % / about 84 (5 min) |

### Other scenarios

- **Public burst: FAIL.** 30.0 % errors (Run 1: 34.4 %), the public page timing out (p95 20 s), 68.7 req/s achieved
  (Run 1: 46). It ran on the Run 1 pool configuration; it was not rerun on pool 10 for lack of time. The public page
  goes web SSR → API → the same database pool, so it shares the collapse.
- **Spike: FAIL as expected** at 300 req/s: 47.5 % errors, **all 503** (0 other 5xx, 0 timeouts). It recovered within
  about 2 minutes after the spike (minute 5 median 137 ms).
- **Soak (15 of 60 min, 30 req/s, with imports): FAIL.** 0.45 % errors (53 × 503, 63 × 500), with the slow climb
  described above. The second import started at minute 10 and its chunk transaction (500 rows, thousands of sequential
  statements) stayed open for up to 95 s. That was not the trigger (latency was already climbing), but it made the
  stall worse. Soak was not rerun on pool 10; it is the first run to repeat, at full length (60 min, API memory).
- **Import (new journey `customerImport`, profiles `soak` and `import`): PASS on a healthy stack.** 5,000 rows in
  58.5 s (preview p95 1.2 s, commit 202, the batch `COMPLETED` with 5,000 created and 0 errors) while 30 req/s ran,
  with no effect on the mix. `import_failed` 0. Under the Soak stall, the second batch reached 4,500 of 5,000 rows by
  the end of the run.
- **Limits** was not rerun (it passed in Run 1; nothing in the rate limits changed).

### Post-run correctness (`loadtest/checks.sh`, now automated)

After Baseline 1 and after the pool-10 Baseline: **0 problems** for the stock ledger (SL2), invoice lines against
totals, SALE payments against `paidMinor`, refunds against refunded/credited and REFUND payments, balance due, and
gapless invoice numbers (1,318 to 1,393 invoices, 60 to 66 refunds). No duplicate check-ins for a repeated
Idempotency-Key, and no `CONFLICT` 409s in any run. **Notification lag** (outbox `createdAt` → `processedAt`): p95
75 to 89 s and max 93 to 107 s, 0 pending over 2 minutes, 0 with errors. That is within the story's 2 minutes, but
close: the worker drains it in batches.

### Findings (for the tech lead and backend; not changed here: `apps/api` and `packages/db` are outside DevOps)

**PERF-06 (S1, config, fixed in the load-test stack; needs a production decision): pool oversubscription collapses the
stack.** Evidence above: Prisma `connection_limit` 30 per API (60 over 40 PgBouncer server connections) causes a
metastable stall at 30 to 50 req/s. 10 per API passes Baseline. *Action:* in staging and production, set
`connection_limit` explicitly so that (number of API + worker instances) × `connection_limit` ≤ the pooler's server
pool, with about 10 per 1-vCPU process. On Vercel functions each instance has its own pool, so 1 to 3 per instance
there. Documented in `.env.example`. The production value needs the tech lead's go-ahead; nothing was changed outside
the local stack.

**PERF-07 (S2): ticket number lock held to the end of check-in.** `nextTicketNumber` (`packages/db/src/tickets.ts`)
updates `shop_ticket_settings` about two thirds of the way through the check-in transaction, and the row stays locked
until COMMIT. Under any slowdown, a shop's check-ins queue on it: mean 2.7 → 20 ms, and logged lock waits of 0.5 to
1.4 s, always on `shop_ticket_settings` or `products`. *Suggestion:* take the number as late as possible (just before
the ticket insert, with everything that can fail checked first), or use a per-shop sequence if gaps are acceptable for
tickets (invoices must stay gapless).

**PERF-08 (S2): a transaction that expires mid-flight still answers 500.** At Peak, 414 requests failed with
Prisma "Transaction already closed / expired" (P2028 other than "unable to start"). `api-error.filter.ts` keeps these
500 on purpose. Under overload they are the same condition as the 503s. *Suggestion:* map P2028 "expired" to 503 when
the transaction took longer than its timeout, or at least tag it `db-overloaded`.

**PERF-09 (S2): export audit row lost under load.** `ReportsService.audit` writes `report.exported` in its own
transaction after the CSV has streamed. At Peak, 1,624 of those writes failed ("Unable to start a transaction"), so
the file went out without an audit row. *Suggestion:* write the audit row before streaming (with the row count updated
after), or retry it outside the request.

**PERF-10 (S3): imports share the API process and run 500-row chunks as one long transaction.** One chunk stayed open
for 95 s under load. *Suggestion:* run the import consumer in the worker (or a separate process) with its own small
pool, and keep chunk transactions short (100 rows, or batched inserts).

**PERF-11 (S3): cost per request.** About 28 round trips, 19 statements and 2.5 transactions per request (mix
average), and about 23 ms API CPU plus 12 ms Postgres CPU per request at Peak. Within the main-thread profile,
`@prisma/client` is the biggest share. 16,880 Prisma `pg_type` lookups ran in 26,000 Soak requests (about 0.65 a
request, inside transactions: with `pgbouncer=true` Prisma doesn't cache them). The fastest remaining capacity win is
fewer round trips on check-in, status change and checkout (the slowest classes) and batching their reads.

**PERF-12 (S3, harness): the mix only opens tickets.** Journeys check tickets in but rarely close them, so open queues
grew from 20 to 110–145 per shop within 30 minutes. Each later run is heavier, which is why every run here starts from
a fresh seed. A "collect and close" step in the technician or checkout journey would make long runs (Soak) realistic.

**Resolved since Run 1:** PERF-01 (no standalone scoped calls; 2.5 transactions per request instead of one per
query), PERF-02 (pool exhaustion answers 503 with `Retry-After`; 45,998 of the Peak errors were 503 and the 500s
nearly vanished), PERF-03 (dashboard p95 259 ms at 50 req/s on pool 10; checkout still 424 ms).

### Harness changes in this run

- Private database and Redis db (`LT_DB`, `LT_REDIS_DB`), pool knobs (`LT_PRISMA_POOL`, default now **10**;
  `LT_PRISMA_EXTRA`), optional `lt-api3`/`lt-api4` (`--profile loadtest-4api`, `config/nginx-4api.conf`), and
  `pg_stat_statements` preloaded.
- `APP_URL` is `https://lt-web:3000`: Sprint 7's SEC-16 refuses an http APP_URL in production. The seed signs in after
  sign-up (SEC-06: sign-up no longer signs in).
- The k6 UK phone generator uses `+447400…`: half of the old `+447911…` numbers are invalid in the current
  libphonenumber metadata (about 3 % of check-ins got 400s).
- New metrics `http_503`, `http_5xx_other`, `transport_errors`; the `customerImport` journey (`import_failed`,
  `import_preview_ms`, `import_complete_s`) in `soak` and the new `import` profile; `run.sh` forwards `IMPORT_EVERY`,
  `IMPORT_ROWS`, `WARMUP` and `COOLDOWN`.
- `checks.sh` (post-run correctness), `counters.sh` (PrismaService counters through the inspector, no API change), and
  `cpu-profile.sh`.

### Caveats

- Baseline 1 overlapped about 2 minutes of security scans (gitleaks containers, 14:35–14:37) on the same box. Its stall
  (14:42–14:44) came after them and matches the clean Baseline 2, so the conclusion stands, but its p95s are not a
  clean measurement.
- Soak ran 15 of 60 minutes, and Peak on the fixed config ran 5 of 15. Public burst, Spike and Soak were not rerun on
  pool 10.
- Still not done: the staging smoke (cold starts, Neon latency; needs the tech lead) and a full 60-minute Soak for API
  memory.

### Next run

1. Public burst, Spike and a 60-minute Soak on pool 10. Then Peak on a split setup (database on its own 2 to 4 vCPUs),
   to measure headroom without k6 and the APIs competing with Postgres.
2. After PERF-07 and fewer round trips on checkout: Baseline must show checkout under 400 ms for G11.

## Run 1: 2026-12-26 (DevOps, local Docker)

**Verdict: FAIL. Baseline does not pass, so the launch gate "Baseline passes with ≥ 3× headroom" (G11) is not
met.** The highest rate that met most budgets on this machine was **about 10 req/s**. The main cause is in the API's
data access pattern (PERF-01 below), not the machine size: under load, CPU stayed low everywhere while requests
queued for database connections.

### Setup

| | |
|---|---|
| Code | `feat/s7-devops` on `integration/sprint7` (7c58926), production builds (`pnpm build`) |
| Machine | 4 vCPU, 15 GB RAM, Ubuntu 24.04, Docker 29.10. **Everything on one box:** k6, two APIs, worker, web, nginx, PgBouncer, Postgres |
| Limits | Postgres 2 CPU / 4 GB; each API 1 CPU / 768 MB; web 1 CPU; PgBouncer 0.5 CPU |
| Pooling | PgBouncer transaction mode, `default_pool_size` 40; Prisma `pgbouncer=true&connection_limit=30` per API |
| Data | 100 shops (60 % US, 30 % UK, 10 % PK); 10 large shops with 5,000 customers and 10,000 closed tickets each; 20 open tickets and 20 status tokens per shop (2,000 tokens); about 105,000 tickets in total after the runs. Seeding took 190 s |
| Durations | **Shortened** (story: 15 min Baseline and Peak, 5 min Public burst): Baseline 3 min, Peak 2 min, Public burst 2 min, plus 90 s runs at 20 and 10 req/s |

### Numbers (p95, ms; target in brackets)

| Endpoint class | 10 req/s | 20 req/s | Baseline 50 (fresh stack) | Baseline 50 (recorded) | Peak 150 | Public burst |
|---|---|---|---|---|---|---|
| list (300) | **183** | 589 | 6,820 | 12,670 | 9,970 | 10,160 |
| detail (300) | **279** | 925 | 6,830 | 13,880 | 10,840 | 10,360 |
| search (300) | **278** | 671 | 7,000 | 13,560 | 10,910 | 12,010 |
| dashboard (300) | 320 | 1,410 | 7,660 | 15,380 | 13,590 | 14,650 |
| status change (300) | 374 | 1,610 | 9,620 | 17,890 | 14,630 | 11,630 |
| check-in (400) | 567 | 1,700 | 9,970 | 18,160 | 14,830 | 13,550 |
| checkout (400) | 767 | 2,250 | 9,870 | 14,520 | 10,930 | 8,840 |
| 31-day report (300) | **151** | 555 | 6,820 | 12,340 | 11,360 | 11,320 |
| 366-day report (1,000) | n/a | n/a | 5,820 | 10,680 | 10,240 | 6,800 |
| public page `/s/[token]` (200) | | | | | | 20,000 (timeouts) |
| **5xx + timeouts (< 0.1 %)** | **0 %** | **0 %** | 1.3 % | 45.8 % | 71.9 % | 34.4 % |
| achieved req/s | 8.5 | 15.1 | 33 | 13.9 | 41.9 | 46 |
| `CONFLICT` 409s (0) | 0 | 0 | 0 | 0 | 0 | 0 |

Bold = meets its target. "Fresh stack" was the first 50 req/s run after a restart. The recorded Baseline ran after
several back-to-back runs and was worse: once requests start timing out, k6 opens more connections (up to 600 VUs)
and the queue gets longer. That is a property of the saturated system, not of the data size.

**What passed:**

- **Per-IP limit at its real value** (`limits` profile): 55 of 55 requests under the limit got 200, and every request
  after the 65th got 429. The client IP survived nginx → web SSR → API end to end, which verifies the SEC-13 change.
- **Idempotent check-in under load:** no duplicate tickets for a repeated `Idempotency-Key` (no `IDEMPOTENCY BROKEN`
  lines in any run).
- **No retry give-ups:** zero 409 `CONFLICT` and no deadlocks logged (`log_lock_waits` on).

CPU averages during the runs (`docker stats`, percent of one core): APIs 12–29 %, Postgres 8–18 %, PgBouncer 2–5 %,
web 0–20 %. **Nothing was CPU-bound.**

### Findings (filed for the tech lead; none fixed here, because they are outside DevOps's folders)

**PERF-01 (S1, blocks launch gate): every scoped query is its own transaction, so one request queues for a pooled
connection dozens of times.**
In `packages/db/src/tenant.ts`, `forShop(...).$allOperations` wraps each model call outside `tenantDb().tx()` in
`client.$transaction([set_config(...), query])`: BEGIN, set_config, query, COMMIT. Each one takes a Prisma pool
slot and a PgBouncer server connection, then gives it back. Measured with `log_min_duration_statement=0` for one
request each, on an idle stack, in a large shop:

| Request | Statement phases logged (parse/bind/execute) | Time in Postgres | Total |
|---|---|---|---|
| `GET /api/dashboard` | 113 | 48 ms | 414 ms |
| `GET /api/tickets/:id` | 93 | 17 ms | 358 ms |
| `GET /api/search?q=Customer` | 51 | 95 ms | 487 ms |
| `GET /api/tickets?view=open` | 34 | 11 ms | 134 ms |

So 75–90 % of each request is spent between statements, not in Postgres. Under load every one of those mini
transactions waits in the pool queue again. With 2 APIs × 30 Prisma connections over 40 PgBouncer server
connections, `SHOW POOLS` showed 40 active and 19 waiting, `pg_stat_activity` showed 39 sessions "idle in
transaction (ClientRead)", and the API logged `Transaction API error: Unable to start a transaction in the given
time` 4,021 times in 15 minutes (Prisma's 2 s `maxWait`; these are the 500s) and `ALERT slow-query sql=BEGIN`
7,557 times. Bypassing PgBouncer (API straight to Postgres) gave the same single-request times, so PgBouncer is not
the cause. Using PgBouncer's prepared-statement support instead of `pgbouncer=true` made no improvement.

*Suggested fix (backend + tech lead):* run each request's reads in one `tenantDb().tx()` (request-scoped, through the
AsyncLocalStorage store that already routes `db.client` calls into an open transaction). That makes it one
BEGIN/set_config/COMMIT per request instead of per query. Then run independent dashboard and detail queries in
parallel inside it, or batch them. Expected effect: 3–5× fewer round trips and one pool slot per request. Re-run
Baseline after the change.

**PERF-02 (S2): pool exhaustion returns 500, not 503.** "Unable to start a transaction in the given time" (Prisma
P2028) maps to 500 `INTERNAL`. It should be 503 with `Retry-After`, so clients and the uptime monitor see overload
rather than a bug, and Sentry isn't flooded with one "error" per request.

**PERF-03 (S2): dashboard and status change miss 300 ms even at 10 req/s; check-in and checkout miss 400 ms.**
Dashboard p95 is 320 ms and an idle single request takes 340–440 ms in a large shop, so the dashboard misses its
budget even without load. It is probably fixed mostly by PERF-01, and worth an endpoint-level look after that.

**PERF-04 (S3, fixed in this branch): ALERT flood to Sentry.** An overloaded API would have sent every
`ALERT slow-query` line to Sentry, which is thousands of events in minutes and would burn the free quota in one
incident. `@repairos/observability` now sends each alert kind at most once a minute per process, with a "+N similar"
count (`createAlertThrottle`, unit-tested).

**PERF-05 (S3): slow-query alert counts pool waits.** `ALERT slow-query sql=BEGIN` measures waiting for a
connection, not a slow statement. Excluding `BEGIN`/`COMMIT` from the slow-query alert (or reporting them as
`pool-wait`) would keep the log useful.

### Not run yet (next run, after PERF-01)

- Full-length profiles (15 min Baseline and Peak, 5 min Public burst), Spike and Soak. The scripts are ready; they
  can only pass once Baseline passes.
- Post-run correctness checks (stock integrity, payments per invoice), notification lag (outbox within 2 min), and
  API memory over a soak.
- The import scenario (the import API is being built this sprint).
- Staging smoke for cold starts and Neon latency (≤ 5 req/s with the tech lead, story §2.4). Not done; needs the
  tech lead.

A bigger machine would raise these numbers somewhat, but would not change the conclusion: the bottleneck is
connection churn per query, not CPU.
