# QA report: Sprint 5 (POS & money), real stack

Tested `integration/sprint5` at `8d59d35` on branch `qa/sprint5`, 2026-12-24. Source of truth: `docs/stories/sprint5-pos-and-money.md` (ACs, edge cases E1–E38, rulings R1–R8, DoD) and `docs/screens/sprint5.md`.

As in Sprints 1–4, the suite drives a **production build** of the web app against the real NestJS API, Postgres 16 (RLS, as `repairos_app`), the BullMQ worker on Redis and the **outbox** email/SMS providers, with **no `page.route` mocks**. New specs are `e2e/real/40-…` to `47-…`; helpers are in `e2e/real/support/sprint5qa.ts`. Most tests create their own shop (US, UK or PK) with one member per role (Owner, Manager, Front desk, Technician) and an open register session; the isolation tests use the seeded Camden (UK) and Lahore (PK) shops. Money is checked in exact minor units against the API, and where it matters against plain SQL sums of the stored rows (payments, cash movements, invoice numbers, credit note numbers, Z-report). Stock checks use the Sprint 4 ledger invariant **Σ `stock_movements.quantity` = `stock_levels.onHand`** after every money operation that touches stock (sale, void, refund with/without restock, ticket parts, failed sales).

Known API gaps being fixed in parallel were **not** reported again: checkout can't capture a pickup signature, invoice payments listed in random order, `live=1` ignored on register print-data, possible read-after-write lag after opening a register.

## Summary

| Area | Spec | Tests | Pass | Expected fail |
| --- | --- | --- | --- | --- |
| Tax per market (US exclusive with untaxed labour, UK inclusive VAT, PK GST 18 % goods vs 16 % services, PKR whole rupees); order + line discounts, allocation (largest remainder, ties, zero lines); limits (over-discount, 100 % = no-charge invoice, FD 403 on overrides/discounts/EXEMPT); TOTALS_CHANGED; discount audit; PRICE_MODE_MISMATCH | `40-pos-tax-discounts` | 8 | 8 | 0 |
| Cash rounding off by default / USD 0.05 / PKR Rs 5 and Rs 10 (only when cash settles the rest); split cash + card + JazzCash, change only from cash; method in use/switched off/unknown; card last 4, full PAN refused on every tender field and never stored (SQL scan); Idempotency-Key on every money write, replay, 422 reuse; 10 parallel identical checkouts → 1 invoice; 24 parallel (4 failing) → gapless 1..20; raised counter + prefix snapshot; INSUFFICIENT_STOCK burns no number; no/closed session | `41-tenders-idempotency` | 8 | 8 | 0 |
| Deposits (cap per currency without quote, quote cap, tech 403, `?payment=deposit`), applied at checkout and excess returned; pay later (FD must pay in full, `pos.allow_unpaid` with reason + customer, later payments, parallel payers); collect guard (BALANCE_DUE, zero total, manager unpaid → UNPAID invoice in the session); cancel with deposit (TICKET_HAS_DEPOSIT, refund inside Cancel); lines locked after invoicing, void unlocks, reopen keeps the lock; checkout rules | `42-deposits-balance-collect` | 9 | 8 | 1 (BUG-01) |
| Void (FD own within 10 min, not creator, too late, manager while open, has refunds, closed session; ticket sale → collection undone, deposits back); refunds by quantity/amount, with/without restock, tax at the original rate snapshot, money out ≤ money in, balance reduced first; credit note numbering gapless under 5 parallel refunds, stale version, later session | `43-void-refund` | 8 | 7 | 1 (BUG-02) |
| Register: second open refused, pay in / pay out (reason rules, note for OTHER), FD sees only `exceedsExpectedCash`, blind close (attempts stored, note above threshold, left in drawer ≤ counted), Z-report = Σ rows, close columns immutable, notes, next float default + opening variance; FD visibility (history, Z print only for own close, dashboard, register list); 3-register limit, unique names, archive/restore; close racing 8 checkouts; sales settings permissions/validation/threshold; UI blind close (no expected cash until counted) | `44-register-sessions` | 6 | 6 | 0 |
| Permission matrix O/M/FD/T on 27 Sprint 5 routes; cost and expected cash never in FD/T responses (invoice, list, preview, credit note, print data, customer tab, ticket, timeline, session, dashboard); tenant isolation UK → PK on 28 probes + checkout with foreign session/product/ticket + lists/lookup/search; UI "not found" for foreign invoice/session/print | `45-roles-cost-isolation` | 4 | 4 | 0 |
| Print titles per market and tax ID (US Receipt/Invoice; UK VAT receipt/VAT invoice with VAT number; PK Sales tax invoice with STRN; US tax codes T/N), COPY after first print, VOID block, credit note / deposit receipt (R5) / payment receipt titles; receipt email at checkout, walk-in typed address (not saved), EMAIL_REQUIRED, resend (masked), credit note and deposit receipt emails; warranty end date, device warranty list, zero-price warranty line (tech for ACTIVE, `pos.discount` otherwise), WARRANTY_NOT_ALLOWED, zero-total collect without invoice, REFUNDED / EXPIRED | `46-print-email-warranty` | 5 | 4 | 1 (BUG-03) |
| axe WCAG 2.1 AA + no horizontal scroll at 1024 and 1440 on /sales, invoices, invoice, credit note, register, session, Sales settings, payment dialog, refund wizard, close dialog, 3 print views; one h1 per page | `47-sprint5-a11y-layout` | 6 | 5 | 1 (BUG-04) |
| **Sprint 5 QA total** | | **54** | **50** | **4** |
| Existing dev real-stack spec (unchanged) | `39-sprint5-web` | 10 | 10 | 0 |

Known bugs are marked `test.fail(true, 'BUG-xx …')`; the suite stays green while they are present and Playwright reports "expected to fail but passed" once fixed (remove the marker then). Each expected-fail was checked to fail at the assertion that describes the bug.

**No blockers.** Two major bugs: front desk can give a card deposit back as cash on Cancel (BUG-01), and a product's own warranty period is never saved (BUG-03). Everything else that moves money held: totals and tax in all three markets, gapless invoice and credit note numbers under concurrency, idempotent double submits, money out never above money in, Z-report = sum of rows, blind count, and the stock ledger after every money operation. Cost and expected cash never reached front desk or technician in any API response checked, and tenant isolation held for every new object.

## How to run

Prerequisites: local Postgres and Redis, Chromium from `PLAYWRIGHT_BROWSERS_PATH`. Never run `playwright install`.

1. Throwaway databases `repairos_s5qa`, `repairos_s5qa_test`, `repairos_s5qa_shadow`. Copy the main `.env` into the worktree (gitignored, **never commit it**) and change:
   ```
   DATABASE_URL / APP_DATABASE_URL           → …/repairos_s5qa
   DATABASE_URL_TEST / APP_DATABASE_URL_TEST → …/repairos_s5qa_test
   SHADOW_DATABASE_URL                       → …/repairos_s5qa_shadow
   REDIS_URL=redis://localhost:6379/13   PORT=4991   APP_URL=http://localhost:3991   API_URL=http://localhost:4991
   NODE_ENV=development  DEV_OUTBOX=1  (keep the real FIELD_ENCRYPTION_KEY)
   MESSAGING_SMS_PROVIDER=outbox  MESSAGING_WHATSAPP_PROVIDER=outbox  EMAIL_OUTBOX_DIR=<worktree>/.outbox
   STORAGE_PROVIDER=local  STORAGE_LOCAL_DIR=<worktree>/.storage  STORAGE_SIGNING_SECRET=<32+ chars>
   AUTH_RATE_LIMIT_MAX=1000  SHOP_CREATE_PER_HOUR=500  INVITE_PREVIEW_RATE_LIMIT=2000
   PASSWORD_RESET_PER_EMAIL_HOUR=50  UPLOAD_RATE_LIMIT_MAX=1000  RATE_LIMIT_PREFIX=rl-s5qa
   INTERNAL_SSR_SECRET=<32+ random chars, same for API and web>
   # QA-only, remove before running the gate:
   NOTIFICATION_GRACE_SECONDS=5  BILLING_ASSUME_PAID=1  CRON_SECRET=<random hex>
   ```
   Then `pnpm install && pnpm turbo run build --filter='./packages/*' && pnpm db:migrate && pnpm db:seed`.
2. Build: `pnpm --filter @repairos/api build && pnpm --filter @repairos/worker build`, then `NEXT_DIST_DIR=.next-real API_URL=http://localhost:4991 NEXT_PUBLIC_DEV_OUTBOX=1 pnpm --filter @repairos/web build`.
3. Start: `(cd apps/api && pnpm start)`, `(cd apps/worker && pnpm start)`, `(cd apps/web && NEXT_DIST_DIR=.next-real API_URL=http://localhost:4991 INTERNAL_SSR_SECRET=<same> pnpm exec next start --port 3991)`.
4. Run everything (Sprints 1–5; truncates and reseeds the DB named in `.env` first): `cd e2e && REAL_BASE_URL=http://localhost:3991 npx playwright test -c playwright.real.config.ts`. Only Sprint 5: add `real/39 real/4` and `REAL_SKIP_RESET=1`.

Notes: VOID-02 ages an invoice (and its payments) past the 10-minute window with `set session_replication_role = replica` as the DB owner (the immutability triggers are bypassed only in that test session). WAR-01 moves one warranty end date into the past the same way. No test waits on the clock.

## Bugs (ranked)

### BUG-01: Cancel with a cash + card deposit lets front desk give the card part back as cash (major — **must fix before release**)

- **Steps:** UK shop. Take deposits of £30 cash and £20 card on a ticket. As **Front desk**, `POST /api/tickets/:id/cancel` with `{ reason, returnedConfirmed: true, depositRefund: { sessionId, tenders: [{ method: 'CASH', amountMinor: 5000 }] } }`.
- **Expected** (E24, §5 "refund to the original tenders; another method needs `pos.refund`"): 403 — front desk can return £30 cash and £20 to card, but not the card £20 as cash.
- **Actual:** 200. £50 cash leaves the drawer; the card £20 was never taken in cash, so the drawer is £20 short of what it really received, by a user without `pos.refund`.
- **Where:** `apps/api/src/sales/payments.service.ts:99-104` (`refundDepositInTx`, `methodCheck`): it only checks that each give-back **method** appears among the deposit methods (a set), not that the amount per method stays within what was taken by that method. Fix: sum deposits − earlier returns per `method:otherMethodId` and require each give-back row ≤ that remainder for users without `pos.refund`.
- **Test:** `42` CAN-01b (`test.fail`). CAN-01 covers the allowed paths (card-only deposit → FD cash refund 403, original tenders OK).

### BUG-03: A product's own warranty days are never saved; every part and accessory gets the shop default (major — should fix before release)

- **Steps:** create a product with `warrantyDays: 30` (API, or the product drawer, which sends it — `apps/web/src/components/inventory/ProductDrawer.tsx:218`, `:241`). Sell it.
- **Expected** (WA1.1/WA1.2, E35): the product stores 30; the invoice line has `warrantyDays: 30`, warranty until business date + 30 (printed on the receipt).
- **Actual:** `products.warrantyDays` stays NULL (checked in SQL); the line gets the shop default (90). A 30-day used screen is printed with a 90-day warranty, which is a promise to the customer.
- **Where:** `apps/api/src/inventory/products.service.ts:335` (`tx.product.create` data) and `update` (`:401`) never write `warrantyDays`, and the product DTO doesn't return it, though the column (`schema.prisma` Product `warrantyDays Int?`) and the contracts (`CreateProductInput` / `UpdateProductInput` / `InventoryProductDetail.warrantyDays`, "Optional until the API fills it") exist. The checkout side (`apps/api/src/sales/cart.ts:183-188`, `partWarrantyDays`) is already correct.
- **Test:** `46` WAR-01b (`test.fail`). WAR-01 uses the shop default instead (set to 30) and passes.

### BUG-02: Refunding part of a quantity line can credit 1p/1 rupee more than the line's proportion (minor)

- **Steps:** UK shop, sell 3 × £9.99 (line £29.97: net £24.98, VAT £4.99). Refund quantity 1.
- **Expected:** £9.99 (the unit price; Σ of the three refunds = £29.97).
- **Actual:** credit £10.00 (net £8.33 + VAT £1.67), and the API accepts paying out £10.00. The remaining two units credit £9.99 + £9.98, so the line total is never exceeded, but the first customer gets a penny more than they paid for one item and the credit note shows £10.00 for a £9.99 item. PK shows the same with whole rupees (1 of 3 × Rs 395.33 → Rs 396).
- **Where:** `packages/contracts/src/sales-helpers.ts:500-502` (`refundLineAmounts`, quantity branch): `unitSlice` is applied to net and to tax **independently**, each rounding its remainder up on the first slice, then `total = net + tax`. Fix: slice the **total** (largest remainder over `totalMinor`) and derive tax by slicing tax, net = total − tax.
- **Test:** `43` REF-01b (`test.fail`). REF-01 asserts the actual amounts add up to the line exactly.

### BUG-05: Ticket list Payment column cuts the amount ("Deposit $…") at 1440 (cosmetic)

- **Steps:** as Owner open `/tickets` at 1440 px (seed ticket T-1019 has a $40 deposit).
- **Expected** (screens §8.7): "Deposit $40.00" readable.
- **Actual:** "Deposit $…" — the amount, the only useful part, is cut. Screenshot `docs/qa/sprint5/bug-05-payment-badge-truncated-1440.png`.
- **Where:** `apps/web/src/components/tickets/TicketTable.tsx:165` (`width: flex(120)` for the new column).
- **Test:** the Sprint 2 check `22` LAYOUT-S2-badges now finds it; marked `test.fail` there.

### BUG-04: Invoice, credit note and session pages have two h1 headings (cosmetic, a11y)

- **Steps:** open `/sales/invoices/:id`, `/sales/credit-notes/:id` or `/sales/register/sessions/:id`.
- **Expected:** one h1 per page (the house rule used in Sprints 1–4; screen reader heading navigation).
- **Actual:** "Sales" and "INV-00001" (or "CN-00001", "Main register · Session #1") are both level 1. axe's WCAG rules don't flag it.
- **Where:** `apps/web/src/components/sales/SalesFrame.tsx:52` renders `<Heading level={1}>Sales</Heading>` around every Sales page; `InvoicePages.tsx:262`, `:634` and `RegisterPage.tsx:378` add their own level-1 heading. Make the frame heading level 1 only on the tab pages, or the detail headings level 2.
- **Test:** `47` A11Y5-h1 (`test.fail`).

## Fix status (`fix/s5-qa`)

All five bugs are fixed; their `test.fail` markers are removed and the tests pass on the real stack.

| Bug | Fix | Tests |
| --- | --- | --- |
| BUG-01 | `refundDepositInTx`: without `pos.refund`, each give-back row (per `method:otherMethodId`) must fit within the deposits taken by that method minus earlier returns (403 otherwise). | `42` CAN-01b; API `sales-checkout` cash + card cancel (FD 403 variants, original tenders OK, manager may switch) |
| BUG-03 | `ProductsService.create` / `update` write `warrantyDays` (null = shop default); product DTO returns it; `product.updated` audits it. | `46` WAR-01b; API `sales-checkout` product warranty days |
| BUG-02 | `refundLineAmounts`: quantity refunds slice the line **total** by largest remainder (currency unit, PKR whole rupees), then derive tax at the original rate (same split as amount refunds) clamped to what is left; the refund taking the last units takes exactly the remaining net/tax/total. `GET /invoices/:id/refundable` adds `quantityCreditsMinor` (credit for 1…n units from the same helper) and the refund wizard shows it. Credit-note print uses the stored refund amounts. | `43` REF-01b; contracts `sales-helpers.test.ts` (£9.99 × 3, odd totals, US exclusive, PKR); API `sales-refunds` |
| BUG-05 | Ticket list Payment column `flex(156)`. | `22` LAYOUT-S2-badges, LAYOUT-S2-1024/1440 |
| BUG-04 | `SalesFrame isDetailPage`: "Sales" is plain text on the invoice, credit note and session pages; their own title is the only h1. | `47` A11Y5-h1 |
| O2 | Deposits covering the whole price: `409 BALANCE_DUE` "{T} is fully covered by deposits. Check out to issue the invoice." with `details.coveredByDeposits`; the collect dialog says so and offers only Check out (opened directly when the ticket shows deposits ≥ quote). | `42` COL-01; API `sales-checkout`; web `sprint5.test.ts` |
| O4 | Custom ticket lines take optional `warrantyDays` (0–730) on add and edit (`CUSTOM` only), shown in the Custom line and Edit item dialogs, snapshotted onto the invoice line. | `46` WAR-01c; API `sales-checkout`; web `sprint3-lib.test.ts`, mocked `fix-s3-web` |

`45` ROLE5-01 now expects `409 REGISTER_SESSION_OPEN` for the Z print data of an open session and checks the X-report with `?live=1` (behaviour from the `live=1` fix, which landed after this report was written).

## Observations (not bugs)

- **O1 UK inclusive VAT rounding.** The engine rounds the **net** half-up and takes VAT = gross − net (Sprint 3 convention): £9.99 → net £8.33, VAT £1.66 (VAT computed directly would be £1.665 → £1.67). Both are HMRC-acceptable; TAX5-02 pins the current behaviour.
- **O2 Collect copy when deposits cover the price.** A ticket whose deposits equal the price still answers BALANCE_DUE with "has $0.00 to pay. Check out first." The rule is right (an invoice is needed); the wording reads oddly. Suggest "T-1042 is paid by deposits — check out to issue the invoice."
- **O3 Deposit refunds outside Cancel** (`POST /tickets/:id/deposits/refund`) accept any method; they need `pos.refund`, so this is by design (CAN-02).
- **O4 Ticket custom lines have no warranty field.** WA1.2 says "the line editor has an optional warranty field" for custom lines; the ticket item input (`packages/contracts/src/ticket-items.ts:189`) has none (POS custom lines do: `warrantyDays`). Custom ticket lines therefore never carry a warranty. Confirm whether this was deferred.
- **O5 Ticket item DTO** has no `warrantyClaim` flag; a warranty line is recognisable by `priceOverride.reason = 'WARRANTY'` and price 0 (WAR-01 uses that). The invoice line has `warrantyClaim`.
- **O6 A11Y-S4 (Sprint 4) colour contrast flake.** In the full run `38` A11Y-S4 reported colour-contrast on the adjust dialog's secondary text and the import stepper's "not started" labels; it passed when re-run alone. Same mid-animation pattern as earlier sprints (axe samples during the dialog fade). Not Sprint 5.
- **O7 Close vs checkout race.** REG-04 staggers 8 checkouts around a close; across runs 0–8 sales committed before the close, every other sale got 409 REGISTER_SESSION_CLOSED, and the Z-report always matched exactly the committed sales (no sale lands in a closed session).
- **O8 Sprint 1–4 tests updated for the new collect guard.** Four older real tests collected priced tickets with a bare status change, which Sprint 5 now correctly refuses (BALANCE_DUE): `24` QL-06 (now a no-charge line; the invoiced-lock-after-reopen rule is covered by LOCK-01), `29` EX-01 and `30` EDGE-03 (close the ticket by Cancel instead), `34` TP-03 (collect through checkout + collect; still asserts no stock movement). Behaviour change, not a bug.

## Test plan: ACs → tests

Existing automated coverage (run in the gate): API sales/register/warranty integration tests, contracts money helpers (`sales-helpers.test.ts`: allocation, cash rounding, change, expected cash, refund amounts, warranty, card guard, number format), print templates, email receipts, mocked web e2e for the Sprint 5 screens, and real `39-sprint5-web` (10). The QA specs fill the gaps on the real stack.

| Story area / AC | Real-stack QA tests |
| --- | --- |
| §0 Permissions (pos.sell, pos.discount, pos.refund, pos.allow_unpaid, register.operate, reports.view, settings.manage, tickets.edit/view) | ROLE5-01 (27 routes × 4 roles), DISC5-03, PAY-01, COL-01, CAN-01/02, VOID-02, REG-02, REG-05, WAR-01 |
| §1 Sales settings (numbering, methods, rounding, float, threshold, policy, default warranty) | TND-01/02/03/07, REG-05, WAR-01 |
| §2 Registers & sessions RG1–RG5 (open, float default, pay in/out, blind close, variance note, Z/X report, history, notes, limits) | REG-01…REG-06, TND-08 |
| §3 Checkout (cart, tax per market, discounts, tenders, change, rounding, card, idempotency, gapless numbers, stock) | TAX5-01…03, DISC5-01…05, TND-01…08, CO-01 |
| §4 Deposits, pay later, collect guard, cancel with deposit | DEP-01/02, PAY-01, COL-01, CAN-01/01b/02 |
| §5 Lines locked after invoicing, reopen | LOCK-01 |
| §6 Void VR1 / refunds VR2 / credit notes | VOID-01…03, REF-01…04, REF-01b |
| §7 Invoice pages, customer invoices tab | ROLE5-02, ISO-05, A11Y5-pages |
| §8 Print PR1–PR2 (titles, COPY, VOID, deposit receipt R5) and email PR3 | PRT-01, PRT-02, EML-01, ISO-05b, A11Y5-print |
| §9 Warranty WA1–WA3 | WAR-01, WAR-01b |
| Cost / expected cash never shown to FD/T (C18, E11) | ROLE5-02, REG-01, REG-02, REG-06 |
| Tenant isolation | ISO-05, ISO-05b |
| Stock ledger after every money operation | `expectLedger` in TND, VOID, REF, LOCK, CO tests; TND-07 failed sale |
| DoD: axe, 1024/1440, no horizontal scroll | A11Y5-pages-1024/1440, A11Y5-dialogs-1024/1440, A11Y5-print, A11Y5-h1 |

## Not tested / not testable here

- **Pickup signature at checkout, payment order, `live=1` X-report print, read-after-write lag after open**: known gaps being fixed in parallel; not re-reported.
- **Real card terminals / printers / cash drawers**: card is "recorded" only (by design); print checked through print-data and the print view iframe, not paper.
- **Real email delivery** (Resend): outbox provider only.
- **Long-open session warning (18 h) and business-day rollover at midnight shop time**: would need clock control; covered by unit tests of the helpers only.
- **Performance** (checkout p95 under load): not measured on the shared dev box; concurrency was tested for correctness only (24 parallel checkouts, 10 identical, 5 parallel refunds, close race).

## Results

Full real suite, fresh reset (Sprints 1–5, 287 tests, 13.2 min) before the old-test updates: **280 passed (incl. the 4 Sprint 5 expected-fails), 6 failed, 1 skipped** (SEC-01 without `REAL_API_LOG`). The 6 failures: 4 older tests that collected priced tickets (O8, updated, all pass on re-run), `22` LAYOUT-S2-badges (BUG-05, now `test.fail`), and `38` A11Y-S4 (O6, passes on re-run). After the updates every failing test passes or is an expected-fail on re-run.

Gate (`pnpm build && pnpm lint && pnpm typecheck && CI=1 E2E_PORT=3707 pnpm test --env-mode=loose`), run once with the QA-only lines (`NOTIFICATION_GRACE_SECONDS`, `BILLING_ASSUME_PAID`, `CRON_SECRET`) removed from the worktree `.env` and unset in the shell, real-stack servers stopped: **green (exit 0)**.

| Step | Result |
| --- | --- |
| build | 10/10 tasks |
| lint | 16/16 tasks |
| typecheck | 18/18 tasks (incl. the new `e2e/real` specs) |
| unit/integration tests | contracts 419, db 50, print 113, email 25, web 288, storage 30, notifications 21, messaging 97, worker 21, API **820/820** — all pass; mocked web e2e **220 passed** |

The "Unique constraint", `CUSTOMER_HAS_OPEN_TICKETS`, deadlock and `terms_versions` lines in the API test log are expected errors printed by tests that assert them; no test failed.
