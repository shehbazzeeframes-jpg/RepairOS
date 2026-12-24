# QA report: Sprint 6 (reports, billing, polish), real stack

Tested `integration/sprint6` at `7e0cd0b` on branch `qa/s6`, 2026-12-24. Sources: `docs/stories/sprint6-reports-billing-polish.md` (F1–F36, ACs, edge cases), `docs/screens/sprint6.md`, `docs/DEPLOY.md` "Billing with Stripe".

As in earlier sprints the suite drives a **production build** of the web app against the real NestJS API, Postgres 16 (RLS, as `repairos_app`), the BullMQ worker on Redis, the **outbox** messaging providers, local storage and **`BILLING_PROVIDER=fake`**. There are no `page.route` mocks, apart from one 500 injected to show the load-error page with its request id. The new specs are `e2e/real/49-…` to `57-…`, and the helpers are in `e2e/real/support/sprint6qa.ts`. Most tests create their own shop (US, UK or PK) with one member per role (Owner, Manager, Front desk, Technician). A fixture (`salesFixture`) sells into each shop:
- a costed product and an uncosted one;
- a custom service line;
- a line discount and a zero-total line;
- a void and a later refund, with and without restock;
- a ticket with a deposit;
- a pay-later invoice.

The seeded demo shops (US, Camden UK, Lahore PK) are used for the complimentary checks and the 30-day reconciliation. Report figures are checked in exact minor units against plain SQL sums of the stored invoices, credit notes, payments and sessions, and against the dashboard tiles.

The run happened at about 21:00 UTC on 24 Dec, when the Karachi business date was already **25 Dec**. That gave a natural timezone edge, which FLT-06, RUI-05 and REC-PK cover.

## Summary

| Area | Spec | Tests | Pass | Expected fail |
| --- | --- | --- | --- | --- |
| Money reports reconcile to SQL in US / UK / PK: Sales summary (incl. average sale, COGS, cost unknown), Tax (US NY 8.875 % + 0 % labour, UK "VAT on sales" + note, PK GST / provincial groups, whole rupees), Payments by kind (deposits memo), Items (by item and by category, refunded qty), Staff, Refunds and voids, Money owed; dashboard Sales today / Money owed; credit notes on a later business day; seeded shops over 30 days; registers net = stored over/short | `49-s6qa-money-reconcile` | 5 | 5 | 0 |
| Ranges (366 ok, 367 REPORT_RANGE_TOO_LONG, reversed, missing, unknown key), week buckets Sunday US / Monday GB, PK, month buckets; every filter (salesperson, register, method, taken by, channel, line kind, refund type/reason, owed age/search, invalid enums); tenant isolation with foreign ids and no foreign data in any JSON or CSV; permissions O/M 200, FD/T 403 on all 12 + CSV + invoice lines, anon 401; PK business date; timezone change doesn't move stored dates | `50-s6qa-report-filters-dates` | 6 | 6 | 0 |
| Tickets & turnaround (median / p90 from a hand fixture, collected, cancelled by reason, warranty, first-ready kept on re-ready), Technician performance (line technician revenue, warranty rate, Unassigned), Inventory value (cost / price, unknown cost, negative block, archived, as-of date, slow movers), Low stock (on order, suggested qty, supplier groups), Register sessions (threshold, by closer, open sessions, dashboard cash variance) | `51-s6qa-repair-stock-cash-reports` | 5 | 5 | 0 |
| CSV for all 12 reports in UK and PK (BOM, `text/csv; charset=utf-8`, file name, CRLF, RFC 4180 quoting, uniform width, Total row last, no currency symbols, whole rupees, invoice-lines export with negative credit-note line, no phone/email/address columns); formula injection (`=`, `+`, `-`, `@`, tab) escaped in customer, product, custom line and refund note cells, generated negatives not; rate limit 30/user/hour → 429 + Retry-After, audits `report.exported` with payload, UI banner; print view (letter US / A4 UK, PK, landscape, nav / filters / buttons hidden, print header, UK note), repeated headers, unsplit rows | `52-s6qa-csv-print` | 5 | 5 | 0 |
| Reports UI: hub (groups, 12 cards, search, no-results), all 12 pages for owner and manager, on-screen totals = API, table caption / Total row header / unit headers, first-use vs no-results empty states, unknown key, client range validation, presets per market, keyboard E / P, axe + no horizontal scroll + one h1 at 1024 and 1440 on 13 pages, FD/T no nav and no access | `53-s6qa-reports-ui-a11y` | 11 | 9 | 2 (BUG-S6-07, BUG-S6-05) |
| Billing on the fake provider: trial countdown and banners for 4 roles, trial end 23:59:59 shop time, subscribe annual through the test checkout with the trial kept, SUBSCRIPTION_EXISTS, manager status-only, FD/T 403; payment fails → past due (owner at once, members from day 8) → 14 days → read-only → pay → full; cancel → Resume → cancel → end → CANCELED → resubscribe without trial; switch to annual (preview, dialog, audit), annual → monthly refused; seat limit 5, extra users, SEATS_IN_USE, STALE_RECORD, max 20, Idempotency-Key; SMS bundle (trial refused, PK refused + copy, paid once); complimentary demo shops, support scripts `extend-trial` / `sms-credits` / `comp`, complimentary end → read-only; F28 second shop | `54-s6qa-billing-lifecycle` | 11 | 8 | 3 (BUG-S6-03, BUG-S6-02, BUG-S6-04) |
| Read-only: 402 SHOP_READ_ONLY with reason on writes for every role, POS checkout and invites; must-keep-working list (reads, report CSV, GDPR export + erase, clock out, close register, deactivate staff, billing, public status page, quote decision); owner / member / payment-failed tooltips, Export and Erase stay enabled, D14 `N` toast; PAYMENT_FAILED (UK) and CANCELED (PK) reasons; resubscribe / pay unlocks | `55-s6qa-read-only` | 9 | 7 | 2 (BUG-S6-08, BUG-S6-09) |
| Dashboard Business row vs API and reports for owner and manager, none for FD/T; Waiting for pickup > 3 days (order, total, Check out); Getting started (owner only, hide + Undo, stays hidden); empty states with `hasAny`; load error with request id and Copy; 404; offline banner disables writes; axe 1024/1440 | `56-s6qa-dashboard-polish` | 7 | 6 | 1 (BUG-S6-01) |
| Billing a11y: billing page (trial, subscribed, PK), test checkout, test portal, axe / one h1 / no horizontal scroll at 1024 and 1440, keyboard subscribe; WriteButton regression on FULL shops US / UK / PK: FD new customer + POS cash sale, manager New product, tech status control | `57-s6qa-billing-a11y-writebutton` | 4 | 4 | 0 |
| **Sprint 6 QA total** | | **63** | **55** | **8** |
| Existing dev real-stack specs (unchanged) | `48-sprint6-*` | 8 | 8 | 0 |

Known bugs are marked `test.fail(true, 'BUG-S6-xx …')`, so the suite stays green while they are present. Playwright reports "expected to fail but passed" once a bug is fixed; remove the marker then. Each expected-fail was checked to fail at the assertion that describes the bug, except BUG-S6-06 (cosmetic, screenshot only).

**There are no blockers.** One major bug: an owner who cancels while their kept trial runs gets no "ends on" notice and no Resume button anywhere (BUG-S6-02). The money side held exactly in all three markets:
- all 12 reports reconcile to SQL, including voids, refunds on later days, deposits, PKR rounding, COGS and turnaround percentiles;
- the dashboard tiles come from the same report functions;
- CSV escaping, the rate limit and permissions hold;
- tenant isolation holds for every report filter.

The billing state machine behaved as specified for every transition we drove. Read-only refused every write we tried and kept the full F20 allow-list working.

## How to run

Prerequisites: local Postgres and Redis, Chromium from `PLAYWRIGHT_BROWSERS_PATH`. Never run `playwright install`.

1. Create throwaway databases `repairos_s6qa`, `repairos_s6qa_test` and `repairos_s6qa_shadow`. Copy the main `.env` into the worktree (it is gitignored: **never commit it**) and change:
   ```
   DATABASE_URL / APP_DATABASE_URL           → …/repairos_s6qa
   DATABASE_URL_TEST / APP_DATABASE_URL_TEST → …/repairos_s6qa_test
   SHADOW_DATABASE_URL                       → …/repairos_s6qa_shadow
   REDIS_URL=redis://localhost:6379/5   PORT=4985   APP_URL=http://localhost:3985   API_URL=http://localhost:4985
   BILLING_PROVIDER=fake   (Stripe / Resend keys blank)
   MESSAGING_SMS_PROVIDER=outbox  MESSAGING_WHATSAPP_PROVIDER=outbox  EMAIL_OUTBOX_DIR=<worktree>/.outbox
   STORAGE_PROVIDER=local  STORAGE_LOCAL_DIR=<worktree>/.storage  STORAGE_SIGNING_SECRET=<32+ chars>
   AUTH_RATE_LIMIT_MAX=2000  SHOP_CREATE_PER_HOUR=500  INVITE_PREVIEW_RATE_LIMIT=2000
   PASSWORD_RESET_PER_EMAIL_HOUR=50  UPLOAD_RATE_LIMIT_MAX=1000  RATE_LIMIT_PREFIX=rl-s6qa
   INTERNAL_SSR_SECRET=<32+ random chars, same for API and web>
   # QA-only:
   NOTIFICATION_GRACE_SECONDS=5  CRON_SECRET=<random hex>
   ```
   Then run `pnpm install && pnpm turbo run build --filter='./packages/*' && pnpm db:migrate && pnpm db:seed`. The seed makes the US, UK and PK demo shops COMPLIMENTARY.
2. Build: `pnpm --filter @repairos/api build && pnpm --filter @repairos/worker build`, then `NEXT_DIST_DIR=.next-real API_URL=http://localhost:4985 pnpm --filter @repairos/web build`.
3. Start: `(cd apps/api && pnpm start)`, `(cd apps/worker && pnpm start)`, `(cd apps/web && NEXT_DIST_DIR=.next-real API_URL=http://localhost:4985 INTERNAL_SSR_SECRET=<same> pnpm exec next start --port 3985)`.
4. Sprint 6 only: `cd e2e && REAL_SKIP_RESET=1 REAL_BASE_URL=http://localhost:3985 npx playwright test -c playwright.real.config.ts real/48 real/49 real/5`. Without `REAL_SKIP_RESET` the global setup truncates and reseeds the DB named in `.env` first.

Notes:
- REC-04 moves invoices to an earlier business day, and DSH-02 moves `firstReadyAt` back, with `set session_replication_role = replica` as the DB owner. The immutability and first-ready triggers are bypassed only in that one psql session.
- BQA-07 runs the support scripts (`pnpm billing:extend-trial | sms-credits | comp`) against the same DB.
- Shop-local times on `shop_billing` columns need `("col" at time zone 'UTC') at time zone '<tz>'`, because they are `timestamp without time zone` holding UTC.
- No test waits on the clock: the fake provider's test actions move billing time.

## Fix status

Fixed on `fix/s6-qa` (from `integration/sprint6` at `b008bbd`). Every `test.fail` marker for these bugs is removed; the specs pass for real.

| Bug | Severity | Fixed | How |
| --- | --- | --- | --- |
| BUG-S6-01 | minor | ✓ | Tech-lead ruling: the tiles are **net sales after refunds, excl. tax**. `dashboard-s6/business.ts` sums the Sales summary `netAfterRefundsMinor` (= the report's "Net after refunds" card); `refundsMinor` stays the report's Refunds card. Tile hint reads "Net after refunds · N sales · refunds …"; negative values show with a minus. DSH-01b and REC-* now pin `netMinor = netAfterRefundsMinor`. |
| BUG-S6-02 | major | ✓ | `billingAccess`: TRIALING with a subscription + `cancelAtPeriodEnd` gets the owner `CANCEL_SCHEDULED` banner (date = period end, falling back to the trial end). `cancelAt` in `GET /api/billing` uses the same fallback. Billing page drives "ends on … / Resume subscription" from `cancelAtPeriodEnd` + `actions.resume`, not the status name (ACTIVE, TRIALING with a subscription, PAST_DUE in grace); status text "Subscribed · cancels on …". |
| BUG-S6-03 | minor | ✓ | Billing page: the read-only PAYMENT_FAILED branch comes before the PAST_DUE grace branch: "Read-only since … The last payment failed." + Update card. |
| BUG-S6-04 | minor | ✓ | `billing.service.ts`: `actions.subscribe` is false for COMPLIMENTARY unless it ends within 14 days (COMPLIMENTARY_ENDING) or has ended; the page already respects the flag. (Checkout itself is not refused server-side for these shops; the UI never offers it.) |
| BUG-S6-05 | minor | ✓ | Tax summary Rate cell: snapshot name + rate ("VAT 20%", "NY combined 8.875%"). The CSV already has a separate "Rate %" column next to "Tax rate". |
| BUG-S6-06 | cosmetic | ✓ | `ReportTable` (all report tables): row rules stop at the content edge (the table no longer bleeds into the page padding) and the Total row's top rule spans every column. CSS in `globals.css` under `[data-report-table]`, tokens only. |
| BUG-S6-07 | minor | ✓ | Hub search matches title, definition and `REPORT_SEARCH_KEYWORDS` (contracts: vat, gst, sales tax, z-report, x-report, cogs, margin, dead stock, debtors, …; "z report" = "z-report"). Copy per screens §2: "Find a report", "No report called “…”" + Clear, page description. |
| BUG-S6-08 | minor | ✓ | Header Clock in and the dashboard Register tile "Open register" are `WriteButton`s (the API allow-list has `clock_out` only; clock-in answers 402). |
| BUG-S6-09 | minor | ✓ | Receipts & printing Save / Remove logo, customer Edit, New ticket, Change consent, and the customer More menu Archive / Restore (+ device Edit / Archive / New ticket items) are gated. Sweep: other plain write buttons converted to `WriteButton` (settings Save on General / Hours / Inventory / Sales & registers / Tax rate, price list New, template Reset, PO Receive / Edit, product Count / Change cost, supplier Edit, quote Remove, ticket Edit due / Take payment / Take deposit / Take it myself / Mark as, timesheet entries, staff Change role, device Save, imports, dashboard Create orders / Take); menu write items on ticket, invoice (Void), product, product list and PO pages use `gateWriteItem` (disabled + reason). |
| O3 | — | n/a | Public quote approval in read-only is intended: F20 / story §B6 list "quote approval" among the public pages that keep working. Left as is. |

Not converted on purpose: `PhotoGrid` (also rendered on the public status page, outside the app session) and the scan-anywhere toast's "Create product" (the toast renders outside the session provider); both open forms whose Save is already gated.

Spec changes besides removing the markers: `49` REC-* now also pins `salesToday.netMinor = netAfterRefundsMinor`; `53` RUI-01 / `e2e/tests/sprint6-reports.spec.ts` use the spec copy ("Find a report", "No report called …", "Clear"); `53` RUI-04 finds "This report doesn't exist" by heading (the empty state's live region repeats the text, which made `getByText` a strict-mode violation).

Fix verification (private DBs, API 4986 / web 3986, fake billing): `real/48`, `real/49`–`real/57`: 71 / 71 passed, no `test.fail` left. Full `real/` suite (Sprint 1–6): 352 passed, 1 skipped, 6 failed, all environmental or pre-existing: INV-01, PWD-01, A11Y-public need `NEXT_PUBLIC_DEV_OUTBOX=1` in the web build (pass with it); PERM-02 and BQA-03b failed on a Playwright trace-artifact ENOENT (pass on rerun); FLAG-01 "Still open" depends on the time of day (passes only when "now − 15 h" falls on the previous New York day). Gate `pnpm build && pnpm lint && pnpm typecheck && CI=1 E2E_PORT=3726 pnpm test --env-mode=loose`: green (api 982, web 318, contracts 473, mocked e2e 272); one earlier run hit the known `audit.test.ts` "no PII" flake (the substring `5555` can occur in generated ids).

## Bugs (ranked)

### BUG-S6-02: Cancelling during the kept trial shows nothing: no "ends on", no Resume, no banner (major — should fix before release)

- **Steps:** Fresh US shop in trial. Subscribe through the test checkout, which keeps the remaining trial (F21), so the status is TRIALING with a subscription. Open the test portal and **Cancel subscription** (`cancel_at_period_end`). Open Settings → Billing and the dashboard.
- **Expected** (BL3.4, screens §7 `CANCEL_SCHEDULED`, §9 "Cancels at period end"): "Your subscription ends on 7 Jan 2027. Everything works until then.", a **Resume subscription** button, and the owner frame banner.
- **Actual:** the page shows "Subscribed · Monthly." and Manage billing only. The status banner is `null`. `GET /api/billing` says `cancelAtPeriodEnd: true` and `actions.resume: true`, but nothing surfaces it. When the trial ends the shop goes read-only without warning. Subscribing during the trial is the recommended path, so every cancellation in the first 14 days hits this.
- **Where:** `apps/web/src/components/billing/BillingPage.tsx` (the `s === 'TRIALING'` branch ignores `cancelAtPeriodEnd`; only `ACTIVE` has the cancel block). `packages/contracts/src/billing.ts` `billingAccess`: the `TRIALING` + `hasSubscription` case returns no `CANCEL_SCHEDULED` banner.
- **Test:** `54` BQA-04b. **Screenshot:** `docs/qa/sprint6/bug-s6-02-cancel-in-trial.png`

### BUG-S6-01: Dashboard "Sales today" / "This week" show a figure that the Sales summary they open doesn't show on its cards (minor)

- **Steps:** UK fixture shop (sales today with VAT, two credit notes, one void). Compare the dashboard tile with `/reports/sales?preset=today`, which the tile links to.
- **Expected** (P1.1 "net sales", screens §13.1): the tile shows a figure from the report's summary. For example "Net after refunds" (£181.63), or the label says what it is.
- **Actual:** the tile shows **£217.95**: "Total after refunds", including VAT. The report's cards show Net sales (excl. VAT) £214.95, Total incl. VAT £257.93, Refunds −£39.98 and Net after refunds £181.63. £217.95 is the report's Total after refunds value, which isn't on any card. The API comment says it's deliberate (`dashboard-s6/business.ts`), but the story and screen copy call it net sales. For US and PK, where tax is added on top, the gap is the whole tax.
- **Decision needed:** keep "Total after refunds" and rename the tile hint, or switch to `netAfterRefundsMinor`. QA recommends switching to net after refunds: it matches "net sales", the report's headline card and the week-over-week comparison an owner expects.
- **Test:** `56` DSH-01b (`49` REC-* pins the current equality with Total after refunds). **Screenshot:** `docs/qa/sprint6/bug-s6-01-sales-cards.png`

### BUG-S6-03: After the past-due grace the Billing page still says "update your card by … to avoid read-only mode" (minor)

- **Steps:** UK shop, subscribed. Run `make_next_payment_fail`, then `skip_past_due_14_days`. The shop is now READ_ONLY with reason PAYMENT_FAILED, and the stored status is still PAST_DUE. Open Settings → Billing.
- **Expected** (screens §9 "Read-only: payment failed"): "Read-only since 3 Jan 2027. The last payment failed." + Update card.
- **Actual:** the header badge says "Read-only · payment failed", but the plan block shows the grace copy "Payment failed · update your card by Dec 24 to avoid read-only mode." The date is already past and the shop is already read-only.
- **Where:** `BillingPage.tsx`: the `s === 'PAST_DUE'` branch comes before the read-only PAYMENT_FAILED branch.
- **Test:** `54` BQA-03b. **Screenshot:** `docs/qa/sprint6/bug-s6-03-read-only-grace-copy.png`

### BUG-S6-04: Complimentary shops with no end date are offered Subscribe ("You'll be charged $20.00 today") (minor)

- **Steps:** Sign in as `owner.pk@demo.test` (the seeded COMPLIMENTARY shop has no end date) and open Settings → Billing. `GET /api/billing` returns the same `actions.subscribe: true` for the US and UK demo shops.
- **Expected** (screens §9.2 Complimentary: action "none"; G10: Subscribe only in the 14 days before `complimentaryUntil`): "Complimentary · no end date", "Set up by RepairOS support. Nothing to pay." and no subscribe controls.
- **Actual:** the same block is followed by the interval choice, "You'll be charged $20.00 today." and a **Subscribe** button. A pilot owner can start paying by mistake. "Extra users are available after you subscribe." also shows.
- **Where:** `billing.service.ts` `actions.subscribe = enabled && !live` doesn't consider COMPLIMENTARY. The page renders `SubscribeBlock` whenever `actions.subscribe` is true.
- **Test:** `54` BQA-07b. **Screenshot:** `docs/qa/sprint6/bug-s6-04-complimentary-subscribe.png`

### BUG-S6-05: Tax summary "Rate" cell shows only the name, not the rate (minor)

- **Steps:** UK fixture shop, `/reports/tax?preset=today`.
- **Expected** (screens §4.3 table): "snapshot name + rate", e.g. "VAT · 20 %" or "NY combined · 8.875 %", so 20 % and 5 % rates with the same name can be told apart. That matters most for UK reduced rates.
- **Actual:** the cell shows "VAT" with supporting text "Services" / "Goods". `rateMilliPct` is in the API but not displayed (`reports.tsx` `rateLabel`). The CSV is fine.
- **Test:** `53` RUI-08. **Screenshot:** `docs/qa/sprint6/bug-s6-05-tax-rate-cell.png`

### BUG-S6-07: Reports hub search ignores the spec keywords and uses different copy (minor)

- **Steps:** `/reports`, type `vat`, `gst`, `z-report`, `cogs`, `dead stock` or `debtors`.
- **Expected** (screens §2): the search also matches those keywords (vat → Tax summary, z-report → Register sessions, and so on). The field is labelled "Find a report", and no results reads "No report called “vat”" + **Clear**.
- **Actual:** only the title and definition are matched, so `vat` finds nothing in a UK shop (the definition is generic) and `z-report` finds nothing. The label is "Search reports" and the empty state reads "No reports match “…”" + "Clear search".
- **Where:** `apps/web/src/components/reports/ReportsHub.tsx`.
- **Test:** `53` RUI-01b. **Screenshot:** `docs/qa/sprint6/rui-01-hub.png`

### BUG-S6-08: Header "Clock in" stays enabled in read-only (minor)

- **Steps:** Shop in read-only (trial ended), sign in as front desk, look at the header.
- **Expected** (F20, §8.2): clock **out** is allow-listed, but clock **in** is a write. The button is disabled with "Read-only: ask the owner to subscribe".
- **Actual:** "Clock in" is enabled. Clicking it answers 402 (the API is right). `ClockControl.tsx` uses a plain `Button`, not `WriteButton`. The dashboard Register tile's "Open register" link is enabled the same way.
- **Test:** `55` RO-05. **Screenshot:** `docs/qa/sprint6/bug-s6-08-clock-in-enabled.png`

### BUG-S6-09: Receipts & printing "Save" and customer "Edit" stay enabled in read-only (minor)

- **Steps:** Read-only shop, owner. Open `/settings/printing` and a customer page.
- **Expected** (§8.2 "every write control"): Save on Receipts & printing and the customer Edit button are disabled with the tooltip. General, Business hours and Inventory settings already are.
- **Actual:** both are enabled. Saving answers 402. The Archive item in the customer More menu is enabled too.
- **Test:** `55` RO-06. **Screenshot:** `docs/qa/sprint6/bug-s6-09-settings-save-enabled.png`

### BUG-S6-06: Tax summary table: the Total row's top rule only spans the first column, and row rules run past the content edge (cosmetic)

- **Steps:** Any shop with tax, `/reports/tax`.
- **Actual:** the footer "Total" row's border stops under the Rate column, while the body row rules run from the frame edge (left of the page padding) to the right edge. See `docs/qa/sprint6/rui-02-tax.png`. Other report tables don't show this.
- **Test:** none (visual).

## Pass / fail matrix

✓ = passed, ✗ = bug (ID), — = not applicable (no permission by design; the denial was tested).

| Area | Owner US | Owner UK | Owner PK | Manager | Front desk | Technician |
| --- | --- | --- | --- | --- | --- | --- |
| 12 reports: totals = SQL, filters, groupings, presets, business day | ✓ | ✓ | ✓ | ✓ | — (403 ✓) | — (403 ✓) |
| Report totals vs dashboard tiles | ✓ (✗ S6-01 label) | ✓ (✗ S6-01) | ✓ (✗ S6-01) | ✓ | — | — |
| CSV (BOM, Total, injection, file name, rate limit) | ✓ | ✓ | ✓ | ✓ | — (403 ✓) | — (403 ✓) |
| Print view | ✓ letter | ✓ A4 | ✓ A4 | ✓ | — | — |
| Reports UI, empty states, hub | ✓ (✗ S6-05, S6-07) | ✓ | ✓ | ✓ | no nav ✓ | no nav ✓ |
| Trial banner and countdown | ✓ | ✓ | ✓ | ✓ "Ask the owner" | ✓ | ✓ |
| Subscribe monthly / annual, test checkout | ✓ | ✓ | ✓ | status only ✓ | 403 ✓ | 403 ✓ |
| Past due → grace → read-only → pay | ✓ (✗ S6-03 copy) | ✓ | — | ✓ banner day 8 | ✓ banner day 8 | ✓ |
| Cancel / resume / canceled / resubscribe | ✓ (✗ S6-02 in trial) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Switch to annual, annual → monthly refused | ✓ | — | — | 403 ✓ | 403 ✓ | 403 ✓ |
| Extra users, seat limit, SEATS_IN_USE | ✓ | — | — | invite copy ✓ | — | — |
| SMS bundle | ✓ | — | unavailable ✓ | — | — | — |
| Complimentary demo shops + support scripts | ✓ (✗ S6-04) | ✓ (✗ S6-04) | ✓ (✗ S6-04) | — | — | — |
| F28 second shop | ✓ | — | ✓ (comp counts as paid) | — | — | — |
| Read-only: writes refused (API) | ✓ | ✓ PAYMENT_FAILED | ✓ CANCELED | ✓ | ✓ | ✓ |
| Read-only: allow-list works | ✓ | ✓ | ✓ | ✓ | ✓ close register | ✓ clock out |
| Read-only: buttons disabled + tooltip | ✓ (✗ S6-09) | ✓ card tooltip | ✓ | ✓ | ✓ (✗ S6-08) | ✓ |
| Dashboard Business / waiting / getting started | ✓ | ✓ | ✓ getting started | ✓ business, no checklist | ✓ waiting, no business | no business ✓ |
| Error page with request id, 404, offline | ✓ | ✓ | — | — | — | — |
| axe + 1024 / 1440 (reports, billing, dashboard) | ✓ | ✓ | ✓ billing | — | — | — |
| WriteButton regression on FULL shops | ✓ | ✓ | ✓ | ✓ New product | ✓ customer + POS sale | ✓ status control |

## Observations (not bugs)

- **O1 `EXPORT_TOO_LARGE` is 422**, as in the contracts error table since Sprint 4. The story text mentions 413 in one place, and the `reports.ts` header says "413/422". The API is consistent: one status everywhere.
- **O2 `billing:sms-credits --adjust` below zero is refused** ("SMS credit balance 500 cannot go below zero by -900") instead of clamped to 0. This fits "never below 0"; support needs to adjust by the exact balance.
- **O3 A customer can approve a quote while the shop is read-only.** Public routes are outside the guard (F20 "public pages keep working"), so the decision is stored. This looks intended; confirm with product.
- **O4 Shortcut hints** ("P Print", "E Export CSV", "N New ticket") next to their buttons are per screens §3 ("each key has a visible control with ShortcutHint"), not duplicates.
- **O5 Empty states follow `hasAny`:** in a shop with no tickets, customers or products, a search still shows the first-use state. The no-results state appears once data exists. This is ES1 as written.
- **O6 Members see the past-due banner from day 8**, because `pastDueDays ≥ 7` counts whole days. Day 7 exactly was not pinned.
- **O7 Trial end** is stored as the UTC instant of 23:59:59.999 shop time on day 14 (Jan 7 for a shop created on Dec 24 in New York). The countdown, "tomorrow" and "today" banners follow the shop day.

## Not tested / not testable here

- **Cost columns hidden without `inventory.view_cost`:** no built-in role has `reports.view` without `view_cost`, so this can't be reached on the real stack. It is covered by the dev unit tests. `meta.includesCost` is true for Owner and Manager.
- **CSV / on-screen truncation markers and `EXPORT_TOO_LARGE`:** these need tens of thousands of rows. They were not triggered.
- **Real Stripe** (checkout, portal, webhooks, 3-D Secure, tax), the trial reminder / trial ended emails from the daily job, and Stripe proration amounts. Only the fake provider was used. The fake's "declined" path exists for checkout (`checkout_fail`); plan / seat changes on the fake never decline, so "switch to annual declined" was covered as refusal while past due (SUBSCRIPTION_REQUIRED). Seat changes "declined" were covered as SEATS_IN_USE / STALE_RECORD.
- **Rate-limit window reset** (waiting an hour) and **report timeouts** (`REPORT_TIMEOUT`).
- **Full Sprint 1–5 real suite and the gate** (`pnpm build && lint && typecheck && test`): not run in this pass. The `e2e` typecheck of the new specs is clean. The Sprint 6 dev specs `48-*` pass (8/8) on this stack.

## Results

`real/48`, `real/49`–`real/57` on the stack above (`REAL_SKIP_RESET=1`): **49–57: 63 passed (incl. the 8 expected-fails) in 3.7 min**. `48-sprint6-*`: 8 passed (run separately, before the new specs).
