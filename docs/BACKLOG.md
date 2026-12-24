# Backlog

Known follow-ups that are deliberately not in the current sprint. Each item says where it came from.

## Security / platform

### Shared store for rate limits
*Source: Sprint 0 API.*
Auth rate limits use express-rate-limit's in-memory store, so each API instance counts separately
and counts reset on restart. Move to a Redis store (`rate-limit-redis`) when the API runs more than
one instance (before the beta).

## Done in Sprint 6 (kept for context)

- Billing ties extra shops to subscriptions (Sprint 0 API review, finding 15): `POST /api/shops` is allowed when the
  user owns no shop or every owned shop is paid for (FULL access with a subscription, or complimentary; F28), else
  `403 SHOP_LIMIT_REACHED { reason: 'UNPAID_SHOP', blockingShop }`. `SHOP_OWNED_LIMIT` stays as a safety cap, raised to
  10, with the 5-per-hour limit. `GET /api/me` reports `shopCreation`. Tests: `apps/api/test/billing.test.ts`.

## Done in Sprint 1 (kept for context)

- Finding 14 (email verification before invites attach memberships): resolved by design (story §3). Accepting needs
  the secret token from the invite email *and* a signed-in account with that email; on accept `emailVerified` is set
  unless the link was exposed through "Copy invite link" (D7). Tests: `apps/api/test/invites.test.ts`.
- Finding 15 (cap `POST /api/shops`): 3 owned shops + 5 per hour, tested at the boundary.

## Done in the review fix (kept for context)

- Finding 12 (getSession dropped refreshed `Set-Cookie`): fixed. The auth guard calls
  `getSession({ returnHeaders: true })` and forwards `Set-Cookie`, so sliding session expiry and
  cleared cookies reach the browser through `/api/*` calls (test: "forwards the refreshed session cookie").

### Stale-tab requests can be cached under the previous shop (Sprint 2, in progress)
*Web side done in `feat/sprint2-web-design`:* `apiFetch` sends `X-Shop-Id` on every shop-scoped request and
discards a response whose echoed `X-Shop-Id` differs (`ACTIVE_SHOP_CHANGED`, refetches `/api/me`). Still open: the
API guard + echo, the "You're now working in {shop}" banner, and the two-tab Playwright test.

*Source: Sprint 1 web fixes (M3 follow-up).*
If tab 2 switches shop, a request already sent by tab 1 is answered for the new shop but cached under the old shop's key until the next `/me` refetch (focus or 403) drops it. Close it fully by having the API echo `shopId` in shop-scoped responses (or accept an `X-Shop-Id` header and reject a mismatch with 409), with the web client discarding mismatched responses.
**API side done (Sprint 2, A13):** every shop-scoped route (`@RequirePermission` / `@ShopScoped`, Sprint 1 routes
included) rejects a mismatching `X-Shop-Id` with `409 ACTIVE_SHOP_CHANGED` before the handler runs and echoes the
session shop in `X-Shop-Id`; CORS allows/exposes the header. Remaining: the web client (send the header, discard
mismatched responses) and the two-tab Playwright test.

### Done in Sprint 2: flaky mocked e2e, onboarding country select (BK2)
*Source: Sprint 1 web fixes.* Playwright runs with `reducedMotion: 'reduce'` and picks Astryx `Selector` options
through `selectOption()` (`e2e/tests/support/select.ts`): waits for the listbox and the option, clicks, then checks
the trigger shows the choice. `--repeat-each=50 --retries=0` on `onboarding.spec.ts`: 200/200 passed.

### Done in the Sprint 2 API fix: clean up expired ticket idempotency keys
*Source: Sprint 2 API.*
Expired `ticket_idempotency_keys` rows were only replaced when the same key was reused. **Done:** the worker's
`maintenance` queue runs `idempotency-key-purge` daily (03:43 UTC, BullMQ job scheduler), which calls
`app_purge_ticket_idempotency_keys` and deletes rows older than `IDEMPOTENCY_WINDOW_MINUTES` (10 minutes; the
function never deletes younger keys). The same queue runs the daily `passcode-sweep` (code review H1 backstop).
Tests: `apps/api/test/maintenance.test.ts`, `apps/worker/src/maintenance-jobs.test.ts`.

### Messaging go-live: buy numbers and register WhatsApp senders (launch, needs product-owner approval)
*Source: Sprint 3 decisions B21–B24.*
Costs money and needs outside registration with lead time: Twilio account and per-shop subaccounts, a US toll-free number with verification, UK mobile numbers, WhatsApp sender registration and Meta template approval. Until then messaging runs in outbox mode, and shops use email plus WhatsApp click-to-chat.

### Audit SQL functions for the TIMESTAMP(3) vs CURRENT_TIMESTAMP rounding trap (Sprint 3 review)
*Source: storage clean-up flake root cause.*
`TIMESTAMP(3)` columns round to the nearest millisecond, while `CURRENT_TIMESTAMP` keeps microseconds for the whole transaction, so a row written with `CURRENT_TIMESTAMP` can compare as "in the future" within the same transaction. Fixed in `app_due_storage_cleanup`/`app_finish_storage_cleanup`; the Sprint 3 code review must check every other SQL function and query that writes and then compares such timestamps in one transaction.

### Expose pickup-signature mode to front desk (Sprint 4)
*Source: Sprint 3 web fixes.* The pickup-signature mode is only readable with `settings.view`, so front desk learns it is REQUIRED only from a 400. Put the mode on `TicketDetail` (readable with `tickets.view`). **API done (Sprint 4):** `TicketDetail.signatureModes`; test
`apps/api/test/inventory-stock.test.ts` (FD without `settings.view` sees REQUIRED). Collect dialog UI: web.

### Record when the shop's tax mode changed (Sprint 4)
*Source: Sprint 3 web fixes.* The price-list "prices were entered in the other tax mode" banner is remembered per browser. Store a `taxModeChangedAt` on the shop so the banner is reliable for every user. **API done (Sprint 4):** set/cleared by
`PATCH /api/shop/tax-settings`; `GET /api/shop/tax-mode-notice`, `POST /api/shop/tax-mode-notice/dismiss` (audited). Banner UI: web.

### Customer CSV import (Sprint 7)
*Source: Sprint 4 ruling R3.* PRODUCT.md lists customer import for onboarding; none exists yet. Build it on the import wizard generalised in Sprint 4 (§10).

### Hourly scheduler for the low-stock digest (before production)
*Source: Sprint 4 ruling R2.* Vercel Hobby allows only a daily cron, so staging sends the digest from the 03:17 UTC catch-up. Before production (Vercel Pro) add an hourly cron so the digest arrives at 08:00 shop time.

### Accountant review: deposits and tax point (before paid launch)
Sprint 5 R5 puts no tax on deposits. Confirm with a UK accountant (HMRC advance-payment tax point) and a PK tax adviser; if needed, issue a tax invoice for deposits.

### Legal review of invoice wording and refund policy text (before paid launch)
Sprint 5 E14 invoice titles, UK full vs simplified VAT invoices, PK sales tax invoice content, sample refund policy (R6).

### FBR Tier-1 check for Pakistan pilots (before PK beta)
Ask pilot shops whether FBR POS integration applies to them (R7). If yes, plan FBR integration before the PK beta.

### Confirm subscription prices (before go-live)
Sprint 6 R1 uses working figures (PK $20/month USD, UK and extra-user/SMS bundle prices). Product owner confirms.

### Stripe account and go-live (before paid launch)
Create the Stripe account for the RepairOS entity, test and live keys, statement descriptor, portal branding; run the price setup script; switch production to `BILLING_PROVIDER=stripe` (Sprint 6 R2).

### Accountant: tax on RepairOS subscriptions; legal: subscription terms and data retention (before paid launch)
Stripe Tax decision (R3); auto-renewal, cancellation, refunds of unused annual time, retention of cancelled shops' data (R4).
