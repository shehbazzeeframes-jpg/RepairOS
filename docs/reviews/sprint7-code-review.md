# Sprint 7 code review: `main...integration/sprint7` @ 59df3ac

> **Status (2026-12-26, tech lead):** every finding in this report is fixed on `integration/sprint7` with regression tests: B1, S1, S2, S6, S7, S8, N4 and N5 in the `fix/s7-review-auth` merge; S3, S4, S5, N6, N7 and the early-access email in `fix/s7-review-imports`; N1 to N3 in `feat/s7-loadtest-run2`; and the web follow-ups in `fix/s7-review-web`. SEC-10 stays risk-accepted until 2027-01-25 (zod 3 → 4 early next sprint). Real-stack QA confirmed the B1 sequence now fails (`docs/qa/sprint7-qa-report.md`). This report was kept off the remote until the fixes landed.

- **Scope:** the whole Sprint 7 diff (490 files), prioritised by risk: auth fast path, auth front / 2FA / sessions, new tenant tables and SECURITY DEFINER functions, imports (commit, undo, money, CSVs), CSP / proxy, PERF-02, CI security and backup workflows. Read against `CLAUDE.md`, `docs/ARCHITECTURE.md`, `docs/stories/sprint7-beta-and-launch.md`, `docs/stories/sprint7-api-notes.md`, `docs/stories/sprint7-import-api-notes.md` and `docs/security/sprint7-review.md`.
- **Method:** code reading, plus targeted runs on a private database `repairos_s7rev_test` (Redis db 11), dropped afterwards.
  - Suites: `isolation-perf01`, `isolation-sprint7`, `imports`, `sprint7-accounts`, `sprint7-beta`, `schema`, `ops-sprint7`. Result: 106/106 passed.
  - `pnpm typecheck` and `pnpm lint` pass.
  - Probes P1 to P4 ran from a scratch Vitest file outside the repo. No repo file was changed apart from this report.
- **Date:** 2026-12-26.

## Summary

| Severity | Count |
|---|---|
| Blocker | 1 |
| Should-fix | 8 |
| Nit | 7 |

**Blocker:** B1. Turning 2FA off can be done without the authenticator. The "password **and** a current code" rule (AS1.4) is bypassed by first asking for new backup codes, which needs the password only.

**What held up well:**
- **Auth fast path.** It verifies the cookie with an HMAC and a constant-time compare, using Better Auth's own secret and cookie names, including the `__Secure-` prefix.
  - Anything that is not the routine case falls back to Better Auth: an expired session, one due for refresh, a `session_data` cookie, or a deleted or revoked session.
  - `app.user_id` comes only from the session row the token matched, and it is transaction-local.
  - 2FA-pending sessions never exist as rows: Better Auth deletes them. Membership deactivation is re-read on every request.
  - No way was found for the fast path to accept a session that Better Auth would reject.
- **Tenant scoping.** RLS policies and `app_current_shop_id()` filters are in place on all new raw SQL (`me-read.ts`, `repair/read.ts`, imports). The new tenant tables have isolation tests.
- **Imports, money and stock.** Deposits are integer minor units in `importedDepositMinor` plus a note, never a payment. The estimate line is `NOT_TRACKED`, so imports create no `StockMovement`.
- **Imports, other checks.** Dry-run and error CSVs go through `csvCell` (formula guard). Uploads are capped at 4 MB, with row and column caps. Chunks take an advisory lock and every row has a key, so a retried chunk cannot write twice. LATER_TICKET protects the gapless counter on undo.

## SEC-01 … SEC-20 status (claimed fixed vs. verified)

| ID | Verdict | Evidence |
|---|---|---|
| SEC-01 | Fixed | `auth-front.ts:133-149`; test with two instances passes |
| SEC-02 | Fixed | `auth-front.ts:174-183`; test passes |
| SEC-03 | **Partly**: change-password still returns a session token | S1, probe P1 |
| SEC-04 | **Partly**: bypassed by changing the path's letter case | S2, probe P4 |
| SEC-05 | Implemented; app pages Report-Only until `CSP_MODE=enforce` (launch checklist item) | N1 |
| SEC-06 | Fixed (`autoSignIn: false`, same 200 for new and existing email) | test passes |
| SEC-07 | Fixed (route allow-list, 64 KB JSON, sign-up name 1–80, no `image`) | `auth-front.ts:43-58,106-118,190-203` |
| SEC-08 | Fixed | `ops-sprint7` test passes |
| SEC-09 | Fixed (size cap checked first, ZIP streamed) | `customer-files.service.ts`, `common/zip.ts` |
| SEC-10 | Accepted with expiring allow-list entries (zod, deepmerge-ts) | `security/audit-allowlist.json` |
| SEC-11 | **Not effective**: FORCE is applied only where it changes nothing | S6 |
| SEC-12 | **Partly**: any `p_shop_id` is honoured outside a tenant transaction | S8 |
| SEC-13 | Fixed (right-most hop / Vercel header) | `public-ssr.ts` |
| SEC-14 | Fixed (Redis) | test passes |
| SEC-15 | Fixed (10+ characters plus common-password list, also in contracts) | `password-policy.ts` |
| SEC-16 | Fixed | `config.ts:324-331` |
| SEC-17 | Fixed (AS4 gates) | `@RequireVerifiedEmail`, tests |
| SEC-18 | Info, unchanged | — |
| SEC-19 | gitleaks over full history now in CI | N2 |
| SEC-20 | Fixed (`secretMatches`) | `cron.controller.ts:11` |

---

## Blocker

### B1. 2FA can be turned off without the authenticator (AS1.4 bypass)

- **Where:**
  - `apps/api/src/auth/auth-front.ts:53,57`: `two-factor/enable` and `two-factor/generate-backup-codes` are allowed and need only the password.
  - `auth-front.ts:221-236`: `disable` accepts any valid backup code.
- **Scenario (probe P2, confirmed):** someone has a signed-in session and the password, but not the phone. For example, a shared counter tablet plus a reused password.
  1. They call `generate-backup-codes { password }` and get 10 fresh codes (200).
  2. They call `disable { password, code: <one of them> }` (200).
  3. `twoFactorEnabled` is now `false`. 2FA is off, and the owner's 2FA protection is gone for good. The API notes record that `enable` is also accepted while 2FA is on (it rotates the secret), which is a second route to the same result.
  - Also, the session-side `verifyTOTP` used by `disable` is not subject to Better Auth's per-user lockout (`isSignIn` false). Only the per-IP limit applies.
- **Fix:**
  - Require a current TOTP code, or an existing backup code, on `generate-backup-codes`, using the same check as `disable`.
  - Refuse `two-factor/enable` while `users.twoFactorEnabled` is true (`409`).
  - Count failed codes on `disable` and `generate-backup-codes` towards the per-user lockout, for example by recording them in `two_factors.failedVerificationCount` or in a per-user Redis bucket.
  - Add a regression test with exactly the P2 sequence.

---

## Should-fix

### S1. `change-password` returns the new session token in the JSON body (SEC-03 regression)

- **Where:** `apps/api/src/auth/auth-front.ts:241`. `STRIP_TOKEN_PATHS` leaves out `/change-password`. Because the front forces `revokeOtherSessions = true` (`:180`), Better Auth always creates a new session and returns `{ token, user }`.
- **Scenario (probe P1, confirmed):** `200`, body keys `token,user`, with a live bearer token. Any script on the app origin (Report-Only CSP today) can read the long-lived token. This is exactly what SEC-03 closed for sign-in.
- **Fix:** add `'/change-password'` to `STRIP_TOKEN_PATHS`. Better still, strip `token` / `session.token` from every Better Auth JSON response. Extend the SEC-03 test to cover change-password.

### S2. The origin check (SEC-04) is skipped for paths whose letter case differs

- **Where:** `apps/api/src/common/origin-guard.ts:35` (`!req.path.startsWith('/api/')`). Express and Nest route case-insensitively by default, so `/API/customers` reaches the same handler.
- **Scenario (probe P4, confirmed):** `POST /api/customers` with `Origin: https://evil.example` gives `403`. `POST /API/customers` and `/Api/customers` with the same Origin reach the handler and get `400 VALIDATION_FAILED`, i.e. past the guard.
  - Exploitability today is limited: the web proxy only rewrites lower-case `/api`, and the cookies are SameSite=Lax. But this defence-in-depth layer is meant to hold even if one of those changes.
- **Fix:** compare against `req.path.toLowerCase()` for both `/api/` and `ORIGIN_EXEMPT`. Alternatively, run the guard on every non-safe request and exempt only the listed prefixes, or turn on case-sensitive routing (`app.set('case sensitive routing', true)`). Add a test with an upper-case path.

### S3. The ticket import creates duplicate customers when two rows name the same new customer

- **Where:**
  - `apps/api/src/imports/import-plan.ts:819`: each ticket row is planned on its own (`CREATE_WITH_CUSTOMER`). There is no in-file merge like the customer import's head/merge rows.
  - `apps/api/src/imports/import-runner.ts:396,441,464-469`: `matchCustomers` runs once per chunk, before any insert. Every unmatched row then calls `insertCustomer`.
- **Scenario (probe P3, confirmed):** two open repairs for "Jo Dup, (212) 555-0142" (two devices) in one file create **2 customers with the same phone**. That breaks phone lookup at the counter, which is the reason for the import (IM3, §3.5 "in-file rows merge"). The preview also counts `createWithCustomer: 2`, so the dry run does not warn.
- **Fix:**
  - In the plan, group ticket rows by the same identity (customer external id, phone or email) and mark later rows as reusing the first row's customer.
  - In `applyTickets`, keep a per-chunk map from identity key to the created customer id, and look rows up in it before calling `insertCustomer`.
  - Add a test: two rows with the same phone give one customer, two tickets and two devices.

### S4. One pilot code can make several complimentary shops (race in `POST /api/shops`)

- **Where:** `apps/api/src/shops/shops.service.ts:149` reads `pendingPilot(userId)` before the transaction. `:189` applies it inside the create transaction without claiming it. `:196` / `:231-233` clear `pendingPilotCodeId` only after commit, and the result of that update is not checked.
- **Scenario:** a user who signed up with a single-use code that gives 366 complimentary days sends several `POST /api/shops` in parallel. Each request reads the same pending code and each shop becomes `COMPLIMENTARY` for a year. The only bounds are the 5-per-hour creation limit and the owned-shop limit. This is billing integrity, not just the beta process.
- **Fix:** claim the code atomically before applying it, inside the create transaction or just before it with a release on failure: `UPDATE "users" SET "pendingPilotCodeId" = NULL WHERE "id" = $1 AND "pendingPilotCodeId" = $2 RETURNING 1`. Apply the terms only when a row came back. Add a test with parallel creates.

### S5. An import or undo batch can stay QUEUED / RUNNING / UNDOING for ever and block every later import in the shop

- **Where:**
  - `apps/api/src/imports/imports.service.ts:491-492`: the job is enqueued only after the commit transaction.
  - `:429-433`: a repeated commit returns the existing batch without enqueueing again.
  - `:651` (resume) and `:689` (undo) enqueue after their transactions too.
  - `import-runner.ts:721-770`: undo runs in one transaction with no time budget (up to 20,000 customers plus devices). If the function is killed, the `catch` → `markFailed` at `:148-151` never runs.
  - `import_batches_one_active_key` (migration `20270101090000…:74`) allows one active batch per shop.
- **Scenario:**
  - A Redis or Vercel Queue error during `sendImport`, after the commit, leaves the batch `QUEUED` with no job.
  - Or an undo of a large batch exceeds the Vercel function limit: every redelivery is killed the same way, and the batch stays `UNDOING`.
  - In both cases every later commit, resume or undo in that shop gets `409 IMPORT_IN_PROGRESS`. The UI offers no way out (resume needs `FAILED`). Only a manual database edit recovers it.
- **Fix:**
  - Add a sweeper to the existing daily or hourly cron: re-enqueue `QUEUED`/`RUNNING` batches that have not changed for, say, 10 minutes. Move `UNDOING` batches that have not changed for, say, 15 minutes back to their completed status with `lastError`.
  - Make the repeated-commit path re-send the job while the batch is `QUEUED` (the job id is already idempotent).
  - Give undo a time budget, or chunk the deletes. Either keep it all-or-nothing by checking blockers once under a batch-level lock, or record undo progress.

### S6. SEC-11 "FORCE ROW LEVEL SECURITY" is applied only where it has no effect

- **Where:** `packages/db/prisma/migrations/20270102090000_sprint7_accounts_beta/migration.sql:204-225`. Also `docs/ARCHITECTURE.md` ("FORCE … makes the policies apply to the table owner too") and `apps/api/test/schema.test.ts:40`.
- **Scenario:** FORCE is applied only when the migrating role is a superuser or `BYPASSRLS`. Those roles bypass RLS **even with FORCE** (Postgres docs), so the owner-role scripts and migrations still read across tenants. Where FORCE would bind the owner (a non-bypass owner), the migration skips it. SEC-11's risk is unchanged everywhere. The schema test asserts the catalogue flag only, so it passes while protecting nothing.
- **Fix:** follow the tech-lead decision already noted in the API notes. Give the SECURITY DEFINER functions their own `BYPASSRLS` owner role, make the table owner a non-bypass role, then apply FORCE unconditionally. Until then, mark SEC-11 as open, not fixed, and correct the ARCHITECTURE wording. The real mitigation today is that the support CLIs connect as `repairos_app`; say so.

### S7. The "fresh session" password check on session revoke is an unthrottled password oracle

- **Where:** `apps/api/src/account/account.service.ts:56-67` (`assertFresh`), used by `DELETE /api/me/sessions/:id` and `POST /api/me/sessions/revoke-others`.
- **Scenario:** someone with a stolen session older than one hour can test passwords at full API speed. `400 PASSWORD_INCORRECT` versus success is the answer. None of the SEC-01 sign-in buckets apply here. A correct guess also revokes the victim's other sessions.
- **Fix:** before verifying, take a per-user Redis bucket (for example 5 failures per 15 minutes, `429` with `Retry-After`) and log `ALERT`. Reuse the SEC-01 store.

### S8. SEC-12 is only partly fixed: `app_stock_integrity_check(p_shop_id)` returns any shop's rows without a tenant context

- **Where:** `migration.sql:236` (`coalesce(public.app_current_shop_id(), p_shop_id)`). EXECUTE is granted to `repairos_app`.
- **Scenario:** NULL no longer means "all shops". But an app-role caller outside a shop transaction can still pass another shop's id and get that shop's product, location and on-hand mismatches. SEC-12's fix asked for an app-role version that *requires* `app_current_shop_id()`.
- **Fix:** use `public.app_current_shop_id()` only. Raise `42501` when it is NULL, and drop `p_shop_id`, or ignore it unless it equals the context. Extend the schema test to cover "a context-free call with a foreign id returns nothing or raises".

---

## Nits

- **N1. `.env.example:241` overstates the CSP.** It says "public /s, /u **and print pages** are always enforced", but `apps/web/src/lib/csp.ts:104-108,219` enforces only `/s/*` and `/u/*`. Print documents are `app` kind, so they are Report-Only until `CSP_MODE=enforce`. Fix the comment, or add the print routes to the always-enforced set once SEC-19's print check passes.
- **N2. `.gitleaks.toml:9-13` ignores whole paths.** `^\.env\.example$` and `^loadtest/config/` are skipped entirely, so a real key pasted there later would not be caught. Allow-list the specific fake values (`regexes`), or the variable names, not the files.
- **N3. Backup workflow hardening.**
  - `.github/workflows/backup.yml:27,59`: the `production-backups` environment has "reviewers optional". It holds the owner DB URL, the bucket keys and (optionally) the age private key. Restrict deployment branches to `main` and require a reviewer for `workflow_dispatch`.
  - The drill job (`:74-81`) fails every month when `BACKUP_AGE_IDENTITY` is unset, which is the runbook's default. Skip it when the secret is empty.
  - Pin `actions/*` and `zricethezav/gitleaks:v8.30.1` (`security.yml:39`) by digest.
- **N4. PERF-02's 503 message can be wrong** (`apps/api/src/common/api-error.filter.ts:30-40,82-84`). The mapping is narrow and does not hide real errors: only P2024 and the "Unable to start a transaction" P2028 match. But "nothing was done" does not hold for handlers that commit one transaction and then start another. Examples: `ImportsService.resume`/`undo` call `detail()` after committing, and `commit` enqueues after its transaction. Either say "may not have completed" or run the follow-up reads in the same transaction.
- **N5. Backup codes are encrypted with `BETTER_AUTH_SECRET`, not hashed** (Better Auth default `storeBackupCodes: "encrypted"`; `auth.ts:146-155`). This matches story AS1.6 ("encrypted at rest"). Rotating `BETTER_AUTH_SECRET` therefore silently invalidates every TOTP secret and backup code (`backupCodesLeftOf` returns 0). Put that in the secrets-rotation runbook.
- **N6. The "Paid before RepairOS" tender has no server-side limit** (`PaymentDialog.tsx:223-259`; the method is an ordinary Other method). Nothing ties the amount, or the number of uses, to `importedDepositMinor`. Taking the deposit twice (two invoices for one ticket) or a typo over-credits the customer. Optional for the beta: warn when the sum of PAID_BEFORE tenders on a ticket would exceed its imported deposit.
- **N7. `errors.csv` goes empty after the purge.** After the 7-day purge (`app_purge_import_batch_rows`), `errorCsvUrl` is still returned when `errorCount > 0`, but the CSV is empty. Return `null` once the rows are purged, or keep the value-free error rows longer.

## Conventions

- **Contracts first:** new shapes are in `packages/contracts` (`imports.ts`, `account.ts`, `beta.ts`, `site.ts`).
- **Astryx / tokens:** no raw colours or pixel styling in the new web components. The only `px` values are media-query breakpoints, as before. The one inline colour is in an email HTML template, which is not Astryx UI.
- **Isolation tests:** they exist for `import_batches`, `import_batch_rows` (`imports.test.ts`), `shop_feature_flags`, `support_requests` and `shop_onboarding_skips` (`isolation-sprint7.test.ts`).
- **Secrets:** no secrets or model identifiers found in the diff. `loadtest/config/*` values are documented throwaway values.
