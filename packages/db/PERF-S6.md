# Sprint 6 polish performance (story §P4)

Dataset: `pnpm db:seed:perf` (Sprint 2: 50,000 customers, 70,000 devices, 100,000 tickets) plus
`pnpm --filter @repairos/db seed:perf:s6` on shop `perf_shop_main`: `firstReadyAt` on 88,000 tickets (500 still
Ready), 5,000 parts with stock levels, 95,000 stock movements, 300 stock counts, 1,100 register sessions,
52,000 invoices (4% owed, 1% void) and 1,486 credit notes. PostgreSQL 16, default settings, data cached.

```sh
pnpm db:seed:perf && pnpm --filter @repairos/db seed:perf:s6
pnpm --filter @repairos/db perf:explain:s6 > plans-s6.md   # app role, RLS on, 1 warm-up + 7 runs, median / max
```

## Before → after (database execution time, median ms)

| Query | Before | After | Change |
|---|---:|---:|---|
| Dashboard "Waiting for pickup > 3 days" (top 5 + total) | 18.2 (27.1 with a JS Date bound) | 0.03 | new partial index `tickets_ready_first_ready_idx`; before it walked `tickets_first_ready_idx` over all 88k ever-ready tickets and filtered READY |
| Ticket list, Ready, `sort=ready_asc`, page 1 | 19.7 | 0.04 | same index |
| Products, name sort, page 1 | 8.4 | 0.27 | `products_active_name_idx` (shopId, lower(name), sku, id) WHERE archivedAt IS NULL; before: seq scan + sort of every product, hash join of every stock level |
| Products, name sort, page ~50 | 7.5 (OFFSET, Sprint 4) | 1.3 (keyset) | keyset cursor replaces OFFSET; the OFFSET form is still 3.5–8 ms with the index |
| Products, on-hand sort, page 1 | 9.7 | 9.7 | unchanged: the order is on a joined column (stock level), so every product is read; fine at 5k products |
| Products, last-movement sort, page 1 | 24.6 | 24.4 | unchanged: max(createdAt) per product (5k index-only probes). Under the 50 ms budget; a `lastMovementAt` column on stock_levels would make it an index scan if catalogs grow past ~20k |
| Products, "cost missing" filter | 1.0 | 1.0 | small set, filter after the shop scan |
| Stock counts list, page 1 | 0.04 | 0.04 | keyset now (was OFFSET), served by `stock_counts_shopId_createdAt_idx` |
| Money owed (tile + report) | 1.4 | 1.2 | existing `invoices_balance_due_idx` |
| `hasAny` probes (one row, `LIMIT 1`) | — | ≤ 0.3 | new; one tiny statement only when a filtered page is empty |

### The dashboard `business` block

- First version (one statement of CTEs, dates bound as JS `Date`): **45.7 ms**. A JS Date binds as `timestamptz`;
  compared with a `timestamp(3)` column Postgres converts the *column*, so the 30-day turnaround range became a
  sequential scan of all 105k tickets and the 7-day cash variance a sequential scan of the sessions.
- Same statement with instants bound as `'…Z'::timestamp` (`utcTs()` in apps/api/src/dashboard-s6/business.ts, the
  rule reports already follow with `utc()`): **20.2 ms**; with the primary location joined once instead of a
  correlated sub-select per product: **7.7 ms**.
- Final (tech lead decision: reuse the report functions so tiles and reports always agree): 9 statements in one
  read-only `reportTx`, **26 ms end to end in Node** (median of 7, incl. round trips). The low-stock report statement
  is 12 ms of that (it computes on-order and last cost per low product, which the tile does not need); everything else
  is ≤ 2 ms per statement.

## Indexes added (migration 20261230093000_sprint6_polish_indexes)

| Index | Serves |
|---|---|
| `tickets_ready_first_ready_idx` (shopId, firstReadyAt, id) WHERE statusCategory = 'READY' | Waiting for pickup, ticket list `ready_asc` |
| `products_active_name_idx` (shopId, lower(name), sku, id) WHERE archivedAt IS NULL | Product list default sort and its keyset pages |

No overlap with 20261230091500_sprint6_reports_indexes (`ticket_events_created_idx`).

## Keyset pagination and page sizes (P4.2)

Converted from OFFSET: products list (all three sorts), product "used on tickets", stock counts. Every list endpoint
caps `limit` at 100 (s6-polish test). Still paged in memory, by design: the services list and the product part
picker with a device (ranked by compatibility in JS over the shop's catalogue, bounded by catalogue size).

## Totals (P4.2 "only where the UI shows them")

Lists return `hasAny` for the empty states (G17); capped `total` stays only where the UI shows a count
(tickets, customers, waiting for pickup).

## Known follow-ups

- `tickets."invoiceId"` and `messages."invoiceId"` have no index, so deleting invoices scans tickets per row. Invoices
  are never deleted in the product, but the perf seed cleanup has to skip FK triggers because of it.
- Other raw-SQL code that binds JS Dates against `timestamp(3)` columns should use `utc()`/`utcTs()` the same way.
