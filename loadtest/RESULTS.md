# Load test results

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
