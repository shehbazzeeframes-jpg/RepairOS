# QA report: Sprint 4 (inventory, stock ledger, purchasing), real stack

Tested `integration/sprint4` at `3865663` on branch `qa/sprint4`, 2026-12-23. Source of truth: `docs/stories/sprint4-inventory.md` (ACs, edge cases C1–C37, rulings R1–R4, DoD) and `docs/screens/sprint4.md` (screens, copy, D-decisions).

Like Sprints 1–3, the suite drives a **production build** of the web app against the real NestJS API, Postgres 16 (RLS, as `repairos_app`), the BullMQ worker on Redis and the **outbox** email/SMS providers, with **no `page.route` mocks**. New specs are `e2e/real/33-…` to `38-…`; helpers in `e2e/real/support/sprint4.ts`. Most tests create their own shop with one member per role (Owner, Manager, Front desk, Technician) through the API; the isolation test uses the seeded Camden (UK) and Lahore (PK) shops. Stock assertions check the ledger directly in SQL: **Σ `stock_movements.quantity` = `stock_levels.onHand`** for the product, after every step (`expectLedger`).

## Summary

| Area | Spec | Tests | Pass | Expected fail |
| --- | --- | --- | --- | --- |
| Role matrix O/M/FD/T for 29 inventory + purchasing routes; FD never sees DRAFT POs, receives without costs (unit cost ignored), over-receive needs confirmation; cost fields absent from every FD/T response, ticket item, label data and the movements CSV; per-role UI (tabs, no cost wording, no PO pages for tech) | `33-inventory-roles` | 4 | 4 | 0 |
| Parts on tickets: add / increase / decrease with and without return / untracked / remove; service with included parts; cancel with chosen returns + reopen (re-deduct, below zero allowed); prevent below zero (409 details, 10 parallel adds against 3 in stock → 3 succeed), warning mode; UI return prompts, picker badges, cancel dialog, "Not in stock" | `34-ticket-parts` | 7 | 6 | 1 (BUG-02) |
| Purchasing: partial → over-receive (confirm) → close short, weighted average 46.67, on order, idempotent receipt, archive blocked while on open PO, refused transitions, cancel DRAFT/ORDERED, gapless numbers (failed create burns none), manager receives a DRAFT; low stock → create POs (grouping, suggestion rule, covered rows, add to existing draft, make preferred); browser receive with over-receive confirm and close short; PO print Letter (US) vs A4 (UK); digest link | `35-purchasing` | 6 | 5 | 1 (BUG-03) |
| CSV import (synonyms, `;` separator, BOM, opening stock once, 5 error kinds, error CSV, re-import Unchanged), update vs skip, cost warning, stale preview 409; export (BOM, column order, archived, formula escaping) → re-import 0 created 0 updated; browser Check step + error CSV download; labels (barcode vs SKU, 51×25 / 57×32, 500 cap, PK "+ tax", print page Code 128) | `36-csv-labels` | 5 | 5 | 0 |
| Stock take with a ticket sale between count and post (delta kept), uncounted skipped / set to 0, scan +1, one open count, late save 409, cancel writes nothing, FD no access; UI review flag; low-stock digest via the daily cron in `/dev/outbox` (O/M only, opt-out, no costs, links, once per day, shop switch off); UK ↔ PK isolation (18 probes) ; PKR whole rupees | `37-stocktake-digest-isolation` | 6 | 5 | 1 (BUG-05) |
| BK5 (FD sees pickup REQUIRED, Collect disabled, API still 400); BK6 (two users, two browsers, dismiss clears for both, audited, flip back clears); axe WCAG 2.1 AA on 17 Sprint 4 pages/dialogs; 1024 / 1440 no horizontal scroll | `38-bk-a11y-s4` | 5 | 5 | 0 |
| **Sprint 4 QA total** | | **33** | **30** | **3** |
| Existing dev real-stack spec (unchanged) | `32-sprint4-web` | 8 | 8 | 0 |

Known bugs are marked `test.fail(true, 'BUG-xx …')`; the suite stays green while they are present and Playwright reports "expected to fail but passed" once fixed (remove the marker then). Each expected-fail was checked to fail at the assertion that describes the bug, not earlier.

**No blockers, no major bugs.** The ledger invariant held after every operation in every test (tickets, cancel/reopen, receipts, over-receive, counts, imports, adjustments, 10 concurrent adds). Cost never leaked to FD/T in any API response, page, CSV or label payload. Tenant isolation held for every Sprint 4 object. The bugs are UI gaps against the screen spec.

## How to run

Prerequisites: local Postgres and Redis, Chromium from `PLAYWRIGHT_BROWSERS_PATH`. Never run `playwright install`.

1. Throwaway databases `repairos_s4qa`, `repairos_s4qa_test`, `repairos_s4qa_shadow`. Copy the main `.env` into the worktree (gitignored, **never commit it**) and change:
   ```
   DATABASE_URL / APP_DATABASE_URL           → …/repairos_s4qa
   DATABASE_URL_TEST / APP_DATABASE_URL_TEST → …/repairos_s4qa_test
   SHADOW_DATABASE_URL                       → …/repairos_s4qa_shadow
   REDIS_URL=redis://localhost:6379/13   PORT=4961   APP_URL=http://localhost:3961   API_URL=http://localhost:4961
   NODE_ENV=development  DEV_OUTBOX=1  TRUST_PROXY=loopback   (keep the real FIELD_ENCRYPTION_KEY)
   MESSAGING_SMS_PROVIDER=outbox  MESSAGING_WHATSAPP_PROVIDER=outbox  EMAIL_OUTBOX_DIR=<worktree>/.outbox
   STORAGE_PROVIDER=local  STORAGE_LOCAL_DIR=<worktree>/.storage  STORAGE_SIGNING_SECRET=<32+ chars>
   AUTH_RATE_LIMIT_MAX=1000  SHOP_CREATE_PER_HOUR=500  INVITE_PREVIEW_RATE_LIMIT=2000
   PASSWORD_RESET_PER_EMAIL_HOUR=50  UPLOAD_RATE_LIMIT_MAX=1000  RATE_LIMIT_PREFIX=rl-s4qa
   NOTIFICATION_GRACE_SECONDS=5  BILLING_ASSUME_PAID=1
   INTERNAL_SSR_SECRET=<32+ random chars, same for API and web>
   CRON_SECRET=<random hex>      # new in Sprint 4: DG-01 calls GET /api/cron/daily with "Authorization: Bearer …"
   ```
   Do NOT set `SHOP_OWNED_LIMIT`. `CRON_SECRET` is required for the digest test: without it `/api/cron/daily` answers 404. The tests read it from the worktree `.env` (`envVar('CRON_SECRET')`) and never print it.
   Then `pnpm install && pnpm turbo run build --filter='./packages/*' && pnpm db:migrate && pnpm db:seed`.
2. Build: `pnpm --filter @repairos/api build && pnpm --filter @repairos/worker build`, then `API_URL=http://localhost:4961 NEXT_PUBLIC_DEV_OUTBOX=1 pnpm --filter @repairos/web build`.
3. Start: `(cd apps/api && pnpm start)`, `(cd apps/worker && pnpm start)`, `(cd apps/web && API_URL=http://localhost:4961 INTERNAL_SSR_SECRET=<same> pnpm exec next start --port 3961)`.
4. Run everything (Sprints 1–4, truncates and reseeds the DB named in `.env` first): `cd e2e && REAL_BASE_URL=http://localhost:3961 npx playwright test -c playwright.real.config.ts`. Only Sprint 4: add `real/3[3-8]` and `REAL_SKIP_RESET=1`. (Note: `pnpm --filter @repairos/e2e test:real -- real/33` runs the whole suite; pass the files to `playwright test` directly.)

**Digest timing.** The worker's hourly job sends at the first run at/after 08:00 shop time; the daily cron's catch-up sends when the last digest is ≥ 20 h old. DG-01 uses the cron (fresh shops have never had one), so it is independent of the clock. Hour/DST/noise rules are covered by the API unit tests (below), not re-tested here.

## Bugs (ranked)

None is a release blocker. "Must fix before release" is marked per bug.

### BUG-03: The digest email's "Create purchase orders" link does not open the dialog (minor — **should fix before release**)

- **Steps:** as Owner/Manager open `/inventory/products?stock=low&createPos=1` (the second button of the low-stock email, `packages/email/src/low-stock-digest.ts:45`).
- **Expected** (screens §14, D14, LS4.1): the Low filter with "Create purchase orders" open.
- **Actual:** the Low list opens, no dialog; the user has to find the button.
- **Where:** `apps/web/src/components/inventory/ProductListPage.tsx:136-138` initialises the dialog only from `?new=1`; `createPos` is never read.
- **Fixed** (`fix/s4-qa`): `createPos=1` with `stock=low` opens the dialog for `purchasing.manage`, then the param is replaced out of the URL; others get the Low list. PO-04b passes (marker removed).

### BUG-05: Stock take Review doesn't show "Stock changed by … since this was counted" until the page is reloaded (minor)

- **Steps:** start a count, enter a quantity on the count sheet, sell one of that product on a ticket (another user), click **Review and post**.
- **Expected** (AD3.4, C24, screens §11): the line shows the warning badge "Stock changed by −1 since this was counted".
- **Actual:** no badge ("Recount" link instead). After a browser reload of `?step=review` the badge appears. The API is right (`changedSinceCount: -1`), and posting is right (delta from expected-at-count; ST-01 checks the ledger), so only the warning is missing.
- **Where:** `apps/web/src/components/inventory/StockTakePages.tsx:194` / `:214` — Review renders the cached `useStockCount` data from the count step (lines were patched in place by the PUT responses, `:270-281`), and "Review and post" is a client-side `router.push` with no refetch. Fix: invalidate/refetch the count when entering the review step (or `refetchOnMount: 'always'` for the review).
- **Fixed** (`fix/s4-qa`): the count is refetched when the page moves to the Review step. ST-02b passes (marker removed); screenshot `st-02b-review-changed.png`.

### BUG-02: Quote panel part lines miss "From stock" / "Returned to stock", per-line cost and "Open product" (minor)

- **Steps:** as Owner/Manager add a tracked part to a ticket.
- **Expected** (TP4.1 AC, screens §9.2): supporting text "From stock" (or "Returned to stock" after a return), "Cost $30.00" / "Cost unknown" for cost roles, and an "Open product" row action.
- **Actual:** only the "Not in stock" badge when negative; no supporting text, no line cost (the margin hint "Parts cost $30.00 · Margin …" under the totals is there), the row menu has only Remove.
- **Where:** `apps/web/src/components/quote/QuoteParts.tsx:93-105` (line cell) and `:184-191` (row menu).
- **Fixed** (`fix/s4-qa`): "From stock" / "Returned to stock" under the description, "Cost $x" / "Cost unknown" under the unit price when the API sends `unitCostMinor`, "Open product" in the row menu. TP-07 passes (marker removed); screenshot `tp-07-quote-line-stock-cost.png`.

### BUG-01: Reopen dialog doesn't say which returned parts go back out of stock (cosmetic)

- **Steps:** cancel a ticket returning its parts, then Reopen.
- **Expected** (TP3.3 UI, screens §9.6 line 389): "2 parts go back out of stock: iPhone 13 screen × 1, Battery × 1."
- **Actual:** the plain reopen dialog. The API re-deducts correctly (TP-03: movement "Ticket reopened", allowed below zero with a warning).
- **Where:** `apps/web/src/components/tickets/TicketDialogs.tsx:332-420` (`ReopenDialog`).
- **Fixed** (`fix/s4-qa`): the dialog lists the `RETURNED` part lines ("2 parts go back out of stock: … × 1, … × 1."). Covered by the mocked web e2e and a web unit test.

### BUG-04: Front desk opening a DRAFT PO sees "This purchase order doesn't exist" instead of "This order hasn't been placed yet." (cosmetic)

- **Where:** `apps/web/src/components/inventory/PurchaseOrderPages.tsx:230` (the API correctly answers 404 for a draft to FD, R1). Spec: screens §15 line 524. ROLE4-04 accepts either copy.
- **Fixed** (`fix/s4-qa`): the API's 404 for a receive-only user's DRAFT is byte-identical to an unknown id (`NOT_FOUND` "This purchase order does not exist.", by design: no existence leak), so the copy follows the viewer: without `purchasing.manage` the PO detail and receive pages say "This order hasn't been placed yet."; managers keep "This purchase order doesn't exist". ROLE4-04 now asserts the exact heading.

## Observations (not bugs)

- **O1 Set counted quantity** on a product writes an `ADJUSTMENT` with reason `CORRECTION`, not a `COUNT` movement (AD1.3 wording). Documented in the contract; the stock-take flow writes `COUNT`. Accept or align the story.
- **O2** The return-to-stock prompt uses two buttons ("Return 1 to stock" / "Part was used or damaged") where the screen spec shows a RadioList. Clear in use; accept.
- **O3** The decrease prompt offers `old − new` to return, not `min(old − new, stockedQuantity)` (`apps/web/src/components/quote/QuotePanel.tsx` ~465). After a partial write-off the API caps it (no over-return seen), but the dialog number can be higher than what goes back.
- **O4 axe best-practice `empty-table-header`** (impact minor, not a WCAG A/AA rule) on the unlabeled icon/menu columns of Astryx tables (products, suppliers, receive, count sheet/review, low-stock dialog, quote table). A visually hidden header ("Actions") would clear it. Filtered out of A11Y-S4 and listed in its annotation.
- **O5** A foreign product id on a UK PO answers `400 VALIDATION_FAILED "Choose a product"`, the same as an unknown id (not 404). No information leaks; accepted in ISO-04.
- **O6** `/settings/price-list?tab=parts` now redirects to Inventory → Products (PD1.5). `31-a11y-layout-s3` was updated for this (it clicked the removed Parts tab).

## Test plan: ACs → tests

Existing automated coverage (run in the gate): API `apps/api/test/inventory-products` (15), `inventory-stock` (14), `inventory-io` (24, CSV/labels/lookup), `inventory-tickets` (8), `purchasing` (19), `stock-ledger` (17, incl. isolation for each of the 11 new tables, concurrency, idempotency, gapless numbers, integrity check); `packages/contracts/src/inventory-helpers.test.ts` (24: low-stock rule, suggestion, average cost, digest decision incl. 08:00/DST/noise/catch-up), `packages/email/src/low-stock-digest.test.ts` (5), `packages/print/src/inventory-print.test.ts` (16) + browser render test; mocked web `e2e/tests/sprint4-inventory.spec.ts` (13); real `32-sprint4-web` (8). The QA specs below fill the gaps on the real stack.

| Story area / AC | Real-stack QA tests |
| --- | --- |
| §1 Products: create with opening stock, barcode unique, archive blocked on open PO (PD2.5), PKR whole units | PO-01, PO-02, LB-01, PKR-01, CSV-01 |
| §2 Ledger + on-hand same transaction, Σ = onHand (SL1–SL2) | every test via `expectLedger`; TP-04 (10 parallel adds) |
| §3 Adjust / manual receive / average cost (AD1–AD2, C15) | PO-01 (46.67), PKR-01 (paisa average, whole-rupee input), ROLE4-02 (FD unit cost ignored) |
| §4 Parts on tickets TP1–TP4 (add, qty change, remove, included parts, cancel, reopen, prevent below zero, warning) | TP-01…TP-06, ST-01 (sale during count) |
| §5 Stock take AD3 (scope, scan +1, expected hidden, review, delta post, uncounted, one open, late save, cancel) | ST-01, ST-02, ST-02b |
| §6 Labels LB1 (barcode/SKU, sizes, price suffix, cap) | LB-01, ROLE4-03 (no cost in label data) |
| §7 Suppliers (archive, archived not usable) | PO-02, ISO-04 |
| §8 POs PO1–PO4 (draft→ordered→partial→received, over-receive confirm, close short, cancel, idempotent receipt, numbers, print) | PO-01, PO-02, PO-04, PO-05, ROLE4-02 |
| §9 Low stock LS1–LS4 (rule, grouping, suggestion, covered, add to draft, digest, opt-out, links) | PO-03, PO-04, PO-04b, DG-01 |
| §10 CSV import/export IO1–IO3 | CSV-01…CSV-04 |
| Roles + cost stripping (R1, R3, permissions table) | ROLE4-01…ROLE4-04, ST-01 (FD 403 on counts) |
| Tenant isolation | ISO-04 (+ API isolation tests per table) |
| BK5 / BK6 | BK5, BK6 |
| DoD: axe, 1024, no horizontal scroll | A11Y-S4, LAYOUT-S4-1024, LAYOUT-S4-1440 |

## Not tested / not testable here

- **Performance targets** (p95 product search, 5,000-row import timing): not measured; the real-stack runs are on a shared dev box. CSV tests use small files.
- **Real label and A4/Letter printers**: print CSS checked in the iframe `srcdoc` (`@page size`, Code 128 SVG) and screenshots; no physical print.
- **Real email delivery** (Resend) and Vercel Cron scheduling (Hobby once-daily vs hourly): digest tested through the outbox provider and a direct `GET /api/cron/daily`; the worker's hourly 08:00 path is covered by unit tests only.
- **Hardware barcode wedge**: scan-anywhere routing is covered by the mocked web suite; on the real stack only lookup by code via the API (ISO-04) and the count sheet's `add: 1` path.
- **SEC-01** (Sprint 1) stays skipped without `REAL_API_LOG`.

## Results

Full real suite, fresh reset (Sprints 1–4, 223 tests, 14 min): **221 as expected (incl. 3 expected-fail), 1 failed, 1 skipped**. The failure was my own test-data collision (LB-01 reused the barcode CSV-01 had imported in the same shop: `409 PRODUCT_BARCODE_TAKEN`, correct product behaviour); both tests now use unique barcodes and `36-csv-labels` + `31-a11y-layout-s3` pass on re-run (9/9). `31-a11y-layout-s3` A11Y-S3 (failing on the integration baseline because the Parts tab moved, O6) passes after the test update.

Gate (`pnpm build && pnpm lint && pnpm typecheck && CI=1 E2E_PORT=3761 pnpm test --env-mode=loose`), run once with the QA `.env`:

| Step | Result |
| --- | --- |
| build | 10/10 tasks |
| lint | 16/16 tasks (React Compiler info messages only) |
| typecheck | 18/18 tasks (incl. the new `e2e/real` specs) |
| unit/integration tests | contracts 377, db 50, email 21, messaging 97, storage 30, print 70, notifications 21, worker 21, web 256 — all pass; mocked web e2e **181 passed**; API **677 passed, 4 failed** |

The 4 API failures are caused by the QA-only `.env` overrides leaking into the API test run under `--env-mode=loose`, not by product code: `BILLING_ASSUME_PAID=1` (`notifications.test.ts:604`, `sms-allowance.test.ts:32` expect the trial allowance 50, got 300), `NOTIFICATION_GRACE_SECONDS=5` (`vercel-queues.test.ts:61` expects a ~60 s re-arm, got 15) and `CRON_SECRET` (`vercel-queues.test.ts:141` expects 404 without a secret, got 401). With those three lines removed from the worktree `.env` (and unset in the shell), `pnpm --filter @repairos/api test` passes **681/681**. The main repo `.env` has none of the three, so the gate is green there. (Tip for the next QA round: keep these overrides in the shell of the real-stack processes only, or accept these four as known when the gate runs with the QA `.env`.)
