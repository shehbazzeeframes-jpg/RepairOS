# Sprint 7 QA report: real-stack verification (beta and launch)

Independent QA of `integration/sprint7` (merged into branch `worktree-agent-aa6779a49e6e91a29` at `aee896f`) against the
**real** local stack: built NestJS API (with its BullMQ import worker), the worker app, the production build of the web
app, PostgreSQL 16 and Redis. Nothing is mocked: browsers and API clients go through the web app's `/api` proxy (plus
the API port directly for the origin-check tests). Sources: `docs/stories/sprint7-beta-and-launch.md`,
`docs/screens/sprint7.md`, `docs/stories/sprint7-api-notes.md`, `docs/stories/sprint7-import-api-notes.md`,
`docs/ROADMAP.md`.

**Result: 82 of 82 real-stack checks green, plus the two stuck-import phases (run separately, both green).** Three of
the 82 are `test.fail` markers that pin bugs (they pass because the bug is still there). **No blocker and no major bug
found.** 3 minor security-hardening bugs and 3 minor UI/copy bugs, plus observations, are listed below.

## How to run

Prerequisites: local Postgres (role `repairos`) and Redis, Chromium from `PLAYWRIGHT_BROWSERS_PATH`.

1. Throwaway databases `repairos_s7qa`, `repairos_s7qa_test`, `repairos_s7qa_shadow`. Copy the repo `.env` into the
   worktree (gitignored, **never commit it**) and change: the three database URLs, `REDIS_URL=redis://localhost:6379/15`,
   `PORT=3740`, `API_URL=http://localhost:3740`, `APP_URL=http://localhost:3741`, `BILLING_PROVIDER=fake`, Stripe/Resend
   keys blank, outbox messaging and local storage (own dirs), fresh `INTERNAL_SSR_SECRET` / `STORAGE_SIGNING_SECRET` /
   `CRON_SECRET`, `AUTH_RATE_LIMIT_MAX=200`, `SHOP_CREATE_PER_HOUR=500`, `RATE_LIMIT_PREFIX=rl-s7qa`, and for Sprint 7:
   ```
   SIGNUP_MODE=code  SUPPORT_EMAIL=support@qa.test  NEXT_PUBLIC_SUPPORT_EMAIL=support@qa.test
   FLAGS_FORCE_ON=import.openTickets  IMPORT_OPEN_TICKETS=0   # the flag alone opens ticket import
   CSP_MODE=enforce  SITE_PUBLIC=0  SITE_EARLY_ACCESS=1
   ```
2. `pnpm install && pnpm --filter @repairos/db generate && pnpm turbo run build --filter='./packages/*' && pnpm db:migrate && pnpm db:seed`.
3. Build: `pnpm --filter @repairos/api build && pnpm --filter @repairos/worker build`; web: export the `.env` values, then
   `NEXT_DIST_DIR=.next-real API_URL=http://localhost:3740 pnpm exec next build` in `apps/web`.
4. Start: `(cd apps/api && pnpm start)`, `(cd apps/worker && pnpm start)`,
   `(cd apps/web && NEXT_DIST_DIR=.next-real API_URL=http://localhost:3740 pnpm exec next start --port 3741)`.
5. Run: `cd e2e && REAL_SKIP_RESET=1 REAL_ALLOW_NO_OUTBOX=1 REAL_BASE_URL=http://localhost:3741 npx playwright test -c playwright.real.config.ts real/7`.
6. Stuck imports (two phases): restart the API with `IMPORT_WORKER=0`, run `REAL_IMPORT_WORKER_OFF=1 … real/75`; restart it
   with the worker on, run `REAL_IMPORT_PHASE2=1 … real/75`.

Notes:
- Sign-up runs in `SIGNUP_MODE=code`. Helpers create pilot codes with the real support CLI (`pnpm pilot:code`). Each
  API client and pilot-code browser test sends its own `X-Forwarded-For` (the API trusts the loopback web proxy), so
  the 10/IP/hour pilot-code bucket doesn't run out across runs.
- TOTP codes are computed in the test (RFC 6238, SHA-1, 6 digits, 30 s) from the `totpURI` secret or the setup key
  shown in the dialog (`e2e/real/support/sprint7qa.ts`). There is no otplib in the repo, so I added no dependency.
- A few checks age rows in the private DB as the owner role: session `createdAt` (fresh-session rule), import batch
  `updatedAt` (stuck) and `completedAt` (undo window).

Evidence: test list `docs/qa/sprint7/real-run.txt`, screenshots `docs/qa/sprint7/*.png`, specs
`e2e/real/70-s7-*.real.ts` … `78-s7-*.real.ts`, helpers `e2e/real/support/sprint7qa.ts`.

## Results by area

Legend: ✅ pass · ❌ fail (bug listed) · ⚠️ pass with observation.

### 1. Two-step verification (AS1, AS3, review B1), `70-s7-2fa.real.ts`

| Check | Result | Evidence |
|---|---|---|
| Enable → `totpURI` + 10 backup codes; 2FA stays off until the first code; then on, email "turned on", audit `auth.2fa_enabled`; secret not stored in plain text | ✅ | 2FA-01 |
| `enable` while 2FA is on → `409 CONFLICT` | ✅ | 2FA-02 |
| Sign-in with password → `twoFactorRedirect`, no session, no token; TOTP completes it; no trust-device cookie by default | ✅ | 2FA-03 |
| Sign-in with a backup code; single-use; `backupCodesLeft` 10 → 9 | ✅ | 2FA-04 |
| New backup codes: refused with password only and with a backup code; works with TOTP; old set dead; email doesn't contain the codes | ✅ | 2FA-05 |
| **Review blocker sequence** (password-only new codes, then disable with a backup code) fails at both steps | ✅ | 2FA-06 |
| Disable needs password + current code (TOTP or backup); then sign-in has no 2FA step; email "turned off" | ✅ | 2FA-07 |
| Lockout: 5 wrong sign-in codes → `429` + `Retry-After` (~900 s); right code refused; per user (another IP is locked too); session-side checks locked too; `auth.2fa_failed` audited without code values | ✅ | 2FA-08 |
| 5 wrong codes on `disable` (session side) lock the sign-in step (shared counter) | ✅ | 2FA-09 |
| Clock skew: ±1 step accepted, −3 refused | ✅ | 2FA-10 |
| Unlisted BA routes 404 (`get-totp-uri`, `send-otp`, `verify-otp`, `list-sessions`, `revoke-sessions`, `get-session` incl. `/API/AUTH/…`, `//api/…`, trailing `/`, `%67et-session`) | ✅ | 2FA-11 |
| A wrong password on `disable` must not use up the backup code sent with it | ❌ BUG-S7QA-02 | 2FA-12 (`test.fail`) |
| Lockout also stops the backup-code sign-in path | ✅ | 2FA-13 |
| A just-used TOTP code can't be replayed for a second sign-in | ❌ BUG-S7QA-03 | 2FA-14 (`test.fail`) |
| Support reset CLI `pnpm auth:reset-2fa`: 2FA removed, all sessions revoked, email, audit `auth.2fa_reset` | ✅ | 2FA-15 |
| UI: enrolment dialog (password → QR + setup key → verify with a real code → backup codes; Done disabled until "I've saved my backup codes"), then sign-in through the 2FA step; "Trust this device" unticked; axe clean on each step | ✅ | SEC-UI-01, `2fa-backup-codes.png`, `2fa-sign-in-step.png` |
| Owner prompt banner on the dashboard (under Getting started, per screens §0.5/§9.7); "Remind me in 14 days" hides it across reloads; staff "2-step" column for the owner | ✅ | SEC-UI-03, ME-01, ONB-01 |

### 2. Sessions, change password, email verification, enumeration, `71-s7-sessions-password-verify.real.ts`

| Check | Result | Evidence |
|---|---|---|
| Sessions list: current first, browser/OS/device parsed (Safari/iPadOS/tablet, Edge/Windows), IP = client IP by the proxy rule, no token in the body | ✅ | SES-01 |
| Revoke one (fresh session): `204`; that session's next call `401 UNAUTHENTICATED`; own id and another user's id → `404` (and theirs stays alive); audit | ✅ | SES-02 |
| Revoke others on a session older than 1 h: no password → `403 SESSION_NOT_FRESH`; wrong → `400 PASSWORD_INCORRECT`; right → `{ revoked: 2 }`, others `401`; audit | ✅ | SES-03 |
| Password re-check limit: 5 wrong → 6th `429` + `Retry-After`, even with the right password | ✅ | SES-04 |
| Re-check failures share the per-account sign-in budget (5 + 15 wrong sign-ins → `429` on the 16th) | ✅ | SES-05 |
| UI: "Sign out of all other sessions" → "Sign out of 1 other session?" → table shows only this device; revoked browser lands on `/sign-in` | ✅ | SEC-UI-02, `profile-security-sessions-1440.png` |
| Change password: weak passwords refused (`TOO_SHORT`, `COMMON`, case-insensitive) | ✅ | PWD-01 |
| Change password: **no token in the body** (also compared with every session token in the DB), other sessions signed out even with `revokeOtherSessions: false`, email, old password dead | ✅ | PWD-02 |
| No BA JSON body carries a token (sign-up, sign-in, sign-out) | ✅ | PWD-03 |
| Unverified owner: invite and checkout `403 EMAIL_NOT_VERIFIED`; resend ignores a foreign `callbackURL`; link → `302 /?verified=1`; then invite works | ✅ | VER-01 |
| Bad verification link → `/sign-in?verifyError=1` | ✅ | VER-02 |
| Enumeration: sign-up with an existing email = same answer as a new one (owner gets "Someone tried to create…"); sign-in unknown vs wrong password identical; forgot password identical | ✅ | ENUM-01..03 |
| Code mode: no code / bad code → `400 PILOT_CODE_INVALID`; weak password → `PASSWORD_TOO_WEAK` | ✅ | SIGNUP-01 |

### 3. Origin check (SEC-04, review S2), `72-s7-origin-check.real.ts`

Raw `node:http` requests (no client path normalisation), a valid session cookie and `Origin: https://evil.example`.

| Check | Result | Evidence |
|---|---|---|
| 22 spellings refused, API direct: `/API/…`, `/Api/Customers`, `//api/…`, `/api//…`, trailing `/` and `//`, `%63ustomers`, double-encoded `%2563`, `/%61pi/…`, `?x=1`, `public/../`, `auth/../`, `public/%2e%2e/`, `public%2f..%2f`, `cron/../`, `webhooks/..%2f`, `/API/ME/SESSIONS/REVOKE-OTHERS`, support/import/me routes → all `403` | ✅ | ORG-01 (API) |
| Same through the web proxy: `403` or `404`; Next answers `//api/…` with `308` to the clean path and the repeated POST is `403` | ✅ | ORG-01 (web) |
| No Origin: `Sec-Fetch-Site: cross-site` → `403`; neither header but a cookie → `403` | ✅ | ORG-02 |
| Better Auth routes with a foreign Origin (`sign-out`, `/API/AUTH/sign-out`, `change-password`, `two-factor/enable`, `two-factor/disable`, `%73ign-out`) → `403`/`404` | ✅ | ORG-03 |
| Same-origin `text/plain` or urlencoded body → `415` | ✅ | ORG-04 |
| A foreign-Origin `two-factor/disable` with wrong codes must not count towards the owner's lockout | ❌ BUG-S7QA-01 | ORG-06 (`test.fail`) |

### 4. Imports, `73-s7-import-customers`, `74-s7-import-tickets`, `75-s7-import-stuck`

| Check | Result | Evidence |
|---|---|---|
| Customer dry run: passcode column locked to Ignore + notice; counts; `MERGE` for an extra device row (same `external_id`) and for the same phone written differently (with `NAME_CONFLICT`); `IMEI_EXCEL`, `PHONE_INVALID` errors | ✅ | IMC-01 |
| Dry-run CSV: passcode blanked, `=HYPERLINK…` / `@SUM…` escaped | ✅ | IMC-01 |
| Commit `202 QUEUED` → API worker → `COMPLETED_WITH_ERRORS`; E.164 phones; formula stored as text; 3 devices on the merged customer; no passcodes; consent source IMPORT; audit `customers.imported` with counts only; no messages sent | ✅ | IMC-01 |
| `errors.csv`: row numbers + reasons, **no file values** | ✅ | IMC-01 |
| Same file again: Skip (exists); `FILL_EMPTY` fills only blank fields (name not overwritten) | ✅ | IMC-02 |
| Undo: deletes what the batch created, `import.undone` audited, second undo `409`; after a check-in for an imported customer → `CUSTOMERS_USED`, `409 IMPORT_UNDO_BLOCKED` | ✅ | IMC-03 |
| Undo after 7 days → `IMPORT_UNDO_EXPIRED`; wrong version → `STALE_RECORD` | ✅ | IMC-04 |
| Limits: no data rows `CSV_INVALID`; 20,001 rows `413 IMPORT_TOO_LARGE` ("20,001 rows … 20,000"); > 4 MB `413`; bad mapping JSON `IMPORT_MAPPING_INVALID`; 2,001 ticket rows `413` | ✅ | IMC-05, IMT-06 |
| Roles: front desk and technician `403` on list, template and preview; manager allowed | ✅ | IMC-06, IMUI-02 |
| Same `Idempotency-Key` twice → same batch; 3,000 rows complete; a second import while one runs → `409 IMPORT_IN_PROGRESS` | ✅ | IMC-07, IMS-01 |
| PK `0300…` → `+92…`; UK `07…` → `+44…`; Windows-1252 file → `encodingConverted` + notice, "Zoë Müller" stored correctly | ✅ | IMC-08 |
| Ticket dry run (flag on through `FLAGS_FORCE_ON` only): `pin` column ignored; "Completed" is `closedOnly` and can't go to an open status; a closed status refused; future check-in `DATE_FUTURE`; `13/12/2026` in a US shop is a date error | ✅ | IMT-01 |
| **Duplicate new customers in one ticket file → one customer** (rows 3 and 4 `CREATE` with `mergeWithRow: 2`, also through a third row that only shares the email); after commit all three tickets share one customer id | ✅ | IMT-01, IMT-02 |
| Ticket commit: gapless numbers, `externalRef`, `importedDeposit` 2,000 USD, `intakeRecorded: false`, `originalCheckedInAt`, estimate line "Estimate from previous system" 199.00; `#ref` search finds it; timeline `imported` and no `status_changed`; no messages; no passcodes; re-import → Skip `ALREADY_IMPORTED` | ✅ | IMT-02 |
| **Paid-before limit on deposits:** method created and active; ticket without an imported deposit `409 PAID_BEFORE_NOT_ALLOWED {maxMinor: 0}`; 2,001 on a 2,000 deposit → `{maxMinor: 2000}`; two parallel 1,500 → exactly one `201`, the other `{maxMinor: 500}`; then 600 refused, 500 ok, 1 refused `{maxMinor: 0}` | ✅ | IMT-03 |
| Ticket batch undo: tickets and created customers gone, counter reset (the next preview starts at the same number); a check-in after a batch → `LATER_TICKET` blocks undo | ✅ | IMT-04 |
| Same `external_ref` twice in the file → both rows `ERROR` `REF_DUPLICATE` | ✅ | IMT-05 |
| **Stuck batch** (API with `IMPORT_WORKER=0`): `QUEUED`, retry before 10 min `409 IMPORT_NOT_STUCK`; `me.runningImport`; aged 11 min → `stuck/canRetry/canCancel`; retry `202` (not stuck right after); cancel → `FAILED`, "stuck" message, shop freed; resume `202 QUEUED`; resume again `409`; `import.retried` / `import.cancelled` audited | ✅ | IMS-01 (phase 1) |
| Worker back on: the batch whose job was sent three times completes **once**: 1,200 customers, 1,200 phones, no duplicates | ✅ | IMS-02 (phase 2) |
| Read-only shop: import POST `402 SHOP_READ_ONLY`; list and template still `200` | ✅ | SUP-02 |
| UI wizard at 1024 px: upload → match (passcode "Never imported") → dry run → confirm → Done → history → detail → Undo dialog ("Details it filled in … stay as they are") → Undone; axe clean on every step, no horizontal scroll | ⚠️ copy BUG-S7QA-04 | IMUI-01, `import-*-1024.png` |
| UI ticket import: status-mapping step with "Only repairs still in the shop are imported"; front desk has no Import entry and sees a no-access state | ✅ | IMUI-02, `ticket-import-status-map-1024.png` |

Not covered: the "Paid before RepairOS" limit on the checkout and invoice-payment routes (only the deposit route).

### 5. Pilot codes, early access, support, site, help, CSP, `76-s7-beta-ops`, `78-s7-ui-flows`

| Check | Result | Evidence |
|---|---|---|
| **One single-use code, 5 parallel sign-ups → exactly one account** (others `PILOT_CODE_INVALID`, `usedCount` 1); market lock `GB` (`/api/onboarding/defaults`), other country `400`; **two parallel shop creations by the winner → one shop (201 + 403), one COMPLIMENTARY shop** tagged `pilotCodeId`; Billing shows `…XXXX` only; only the hash is stored | ✅ | PIL-01 |
| Check endpoint: valid → terms; revoked / unknown / malformed → the same `400` code and message | ✅ | PIL-02 |
| Check limit: 11th check in an hour → `429` + `Retry-After` | ✅ | PIL-03 |
| An invite token for another email can't replace the pilot code | ✅ | PIL-04 |
| Existing email + single-use code → `200` (no enumeration) and the code isn't used up; a new email then uses it | ✅ | PIL-05 |
| UI: `/sign-up?code=…` → "Welcome to the RepairOS pilot" → account → onboarding; bad code → the one message; axe clean | ✅ | SUI-01, SUI-02, `signup-pilot-after.png` |
| Early access: `204`, stored, emailed to support; honeypot `204` and nothing stored; 4th in an hour `429`; bad email `400`; UI form sends ("Thanks, we'll be in touch.") | ✅ | EA-01, SUI-02 |
| Contact support: `201`; server adds role, market and `lastErrorRequestId`; emailed to support + copy to the user; path with a query string `400`; short message `400`; 6th in an hour `429`; works in a **read-only** shop; front desk can send | ✅ | SUP-01..03 |
| UI: "Help for this page" opens the side panel; Help menu → Contact support ("We'll include …") → sent; row stored with the page path | ⚠️ | HLP-01. Confirmation reads "Thanks. We'll reply by email." (P16 placeholder; the screens' "within one working day" waits for the PO) |
| Flags in `/api/me`; checklist skip/unskip, `subscribe` not skippable (`ITEM_NOT_SKIPPABLE`), front desk `403`; changelog-seen, announcement dismiss (slug only, idempotent), welcome-seen keeps the first date, 2FA prompt dismiss | ✅ | FLG-01, ONB-01, ME-01 |
| Health: `status/db/redis/cron`, `no-store`; `version` only for internal callers; the web proxy drops a client-sent `X-RepairOS-Internal` | ✅ | HLT-01 |
| `GET /api/public/signup-config` (`max-age=60`, mode `code`) | ✅ | SIGNUP-CFG-01 |
| **19 public pages** (home, features, pricing ×3 regions, 5 legal, help index/article/category/what's new, early access, sign-in, sign-up ±code) render `200` with an `h1`, **no CSP violation, no page error**, axe clean at 1440, no horizontal scroll at 1440 and 1024 | ✅ | PUB-01, `pricing-*.png`, `help-*.png` |
| Unlisted: `x-robots-tag: noindex`, robots `Disallow: /`, pricing preview banner, red draft banner on legal pages, £40 for `?region=uk`, WhatsApp note for PK | ✅ | PUB-02 |
| Headers on app, site and `/s/*`: `nosniff`, `DENY`, `Permissions-Policy`, enforced CSP with `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'none'`, no `unsafe-eval` | ⚠️ OBS-1/OBS-2 | PUB-03 |
| **20 main app pages + print pages** (dashboard, tickets list/detail/new, customers, POS, register, invoices, inventory, reports, billing, imports, staff, security, both import wizards, intake receipt, device label, invoice print) as the seed owner: **no CSP violation, no page error** with the enforced CSP. A sanity step proves the watcher sees a violation (foreign image → `img-src`) | ✅ | CSP-APP-01 |

### 6. Tenant isolation, `77-s7-isolation.real.ts`

| Check | Result | Evidence |
|---|---|---|
| Shop A's owner with shop B's **batch id**: detail, errors.csv, undo, resume, retry, cancel → all `404` | ✅ | ISO-01 |
| Shop B's **preview ids** (rows, result.csv, check, commit, ticket commit) → `410 IMPORT_PREVIEW_EXPIRED` (documented in the import notes; never B's rows) | ⚠️ OBS-3 | ISO-01 |
| A's history, `?importBatchId=<B>` customer and ticket filters → empty; B's batches unchanged; B can still commit its own preview | ✅ | ISO-01 |
| `X-Shop-Id` of another shop → `409` (imports list and support request; nothing stored for B); switching to a foreign shop → `403/404` | ✅ | ISO-02 |
| `repairos_app` without a shop context sees 0 rows in `import_batches`, `import_batch_rows`, `support_requests`, `shop_onboarding_skips`, `shop_feature_flags` (the owner role sees rows) | ✅ | ISO-03 |
| Another user's session id → `404` | ✅ | SES-02 |

### 7. Tablet width and accessibility

axe (WCAG 2.0/2.1 A+AA) reported **no violations** on: profile security, enrolment dialog (scan, verify, backup codes),
2FA sign-in step, sign-up pilot welcome, early access, help side panel, Contact support, import upload / match / dry run
/ done, Settings → Imports, import detail, Undo dialog, ticket import match, plus all 19 public pages. No horizontal
scroll at 1024 px on the public pages, the import wizard steps, Settings → Imports and Profile → Security.
Screenshots: `docs/qa/sprint7/*-1024.png`, `*-1440.png`.

## Bugs

### Blocker
None.

### Major
None.

### Minor

**BUG-S7QA-01 (minor, security hardening): the 2FA code check on `two-factor/disable` runs before Better Auth's origin check, so foreign-origin requests count towards the owner's lockout.**
- Steps: owner with 2FA on. Using the owner's session cookie, send 5 × `POST /api/auth/two-factor/disable` with `Origin: https://evil.example` and a wrong 6-digit `code`. Then sign in normally and enter the right TOTP code.
- Expected: the foreign-origin requests are refused (`403`) before any code is checked, and the owner can sign in.
- Actual: each answers `400 VALIDATION_FAILED` ("That code isn't right"), the failures count, and the owner's sign-in step answers `429` for 15 minutes. `generate-backup-codes` has the same order.
- Impact: SameSite=Lax keeps the browser from sending the cookie cross-site, so an attacker needs a same-site origin or the cookie itself. This is a lockout DoS, not a takeover.
- Suspected file: `apps/api/src/auth/auth-front.ts`. `router.post('/two-factor/disable' | '/generate-backup-codes')` call `verifySessionCode` before `auth.handler` runs Better Auth's origin/CSRF check. Run the origin check (the same rule as `origin-guard.ts`) before those code checks.
- Test: `e2e/real/72-s7-origin-check.real.ts` ORG-06 (`test.fail`).

**BUG-S7QA-02 (minor): a wrong password on `two-factor/disable` still uses up the backup code sent with it.**
- Steps: 2FA on, 10 backup codes left. `POST /api/auth/two-factor/disable { password: "wrong…", code: <valid backup code> }`.
- Expected: the request fails and the backup code still works (10 left).
- Actual: it fails (2FA stays on) but `backupCodesLeft` drops to 9. The code is also checked before the password, so a session holder learns whether a code is valid without the password.
- Suspected file: `apps/api/src/auth/auth-front.ts`. `verifySessionCode(…, 'backup_code')` calls `verifyBackupCode` (consuming) before Better Auth checks the password. Check the password first, or verify the backup code without consuming it until the disable succeeds.
- Test: `70-s7-2fa.real.ts` 2FA-12 (`test.fail`).

**BUG-S7QA-03 (minor, security hardening): a TOTP code can be replayed.**
- Steps: 2FA on. Sign in from browser 1 with the current code `C`. Within the same 30 s window, sign in from browser 2 with password + `C`.
- Expected: `C` is refused the second time (RFC 6238 §5.2 recommends one-time use of a validated code).
- Actual: `200`, and a second session is created.
- Impact: low. It needs the password and a code observed within about 60–90 s (shoulder-surfing at a shared counter is the realistic case).
- Suspected place: Better Auth `twoFactor` TOTP verification (no last-used counter). Fix in `auth-front.ts` / `auth.ts`: record the last accepted time step per user (e.g. in `two_factors` or Redis) and refuse a step that is not newer.
- Test: `70-s7-2fa.real.ts` 2FA-14 (`test.fail`).

**BUG-S7QA-04 (minor, copy): singular counts use plural nouns in the import screens.**
- Steps: import a customer CSV with 1 importable row and 1 error row.
- Actual: the button reads "Import 1 rows", the confirm reads "Import 1 customers?", the history reads "1 imported · 1 errors", the undo dialog reads "deletes the 1 customers and 1 devices". There are also "Download 1 rows with errors" and "This file has 1 rows".
- Expected: "Import 1 row", "Import 1 customer?", "1 error", "1 customer and 1 device".
- Files: `apps/web/src/components/imports/ImportWizardPage.tsx` (lines ~787, ~961, ~943), `ImportsHistory.tsx:53`, `ImportParts.tsx:213, 264`.

**BUG-S7QA-05 (minor, layout): Profile → Security sessions table truncates the row action to "Sign o…" at 1440 px and doesn't follow the screen spec's columns.**
- Steps: sign in on two browsers, open `/profile/security` at 1440 × 900.
- Actual: the other session's **Sign out** button is cut to "Sign o…" (`docs/qa/sprint7/profile-security-sessions-1440.png`). There is no Location column: the IP sits under the device, which screens §9.8 specifies for 1024 only. The section card is fixed at about 640 px, which leaves the Actions column too narrow.
- Expected (screens §9.8): columns Device · Location · Signed in · Last active · action, with a fully readable "Sign out".
- File: `apps/web/src/components/security/SecurityPage.tsx` (sessions table, ~line 375).

**BUG-S7QA-06 (minor, test infrastructure, QA area): the pre-Sprint-7 real-stack helpers no longer work.**
- `e2e/real/support/stack.ts` `signUpApi` / `newOwnerShop` assume sign-up signs in (since SEC-06 it doesn't) and send no pilot code (refused in `SIGNUP_MODE=code`). Specs 01–57 that create accounts fail against the Sprint 7 API: e.g. `51-s6qa-…` failed with `PILOT_CODE_INVALID` in this run.
- Fix (QA-owned, test-only): `signUpApi` should call `sign-in/email` after sign-up and send a pilot code (or the suite should document `SIGNUP_MODE=open`). The new `sprint7qa.ts` helpers do both. I didn't change the old helpers, to keep the older suites' behaviour unchanged in this branch.

### Observations (no bug filed; for the tech lead)

- **OBS-1 (spec deviation, documented in code):** static marketing and help pages send `script-src 'self' 'unsafe-inline'` instead of the nonce + `'strict-dynamic'` policy story S8.2 asks for (`apps/web/src/lib/csp.ts` `staticCsp`, comment "static pages have no per-request nonce"). These pages render only repo content, but the go/no-go line "CSP enforced on app, site and public pages" should record this decision explicitly (DECISIONS.md has no entry).
- **OBS-2:** the app pages' CSP allows `frame-src https://www.youtube-nocookie.com https://player.vimeo.com` on every app route. The story says youtube-nocookie on `/help/*` only, and Vimeo isn't in the story. It's needed for the in-app help panel, but it widens the policy beyond the spec.
- **OBS-3:** another shop's **preview** id answers `410 IMPORT_PREVIEW_EXPIRED`, not `404` (documented in the import API notes). It reveals nothing (same answer as an expired own preview), but it differs from story S2's "404 for foreign ids". Confirm the decision in the S2 probe manifest.
- **OBS-4:** a customer row whose IMEI is an Excel number (`3.52E+14`) but has no device type/brand/model is an **Error for the whole row** (customer not imported), although the device part is skipped anyway (`DEVICE_SKIPPED`). Story §3.1 doesn't say which wins; consider downgrading to a warning when the device is skipped.
- **OBS-5:** the deposit route also applies the deposit cap (`DEPOSIT_EXCEEDS_QUOTE`). An imported ticket with no estimate has no lines, so the cap is `$100.00` (the Sprint 5 no-quote cap, by the answer's wording). A larger imported deposit (e.g. `$1,234.50`) can't be taken as a "Paid before RepairOS" **deposit**, only as a tender at checkout (not tested here). The help article on imported deposits should point front desk to checkout.
- **OBS-6:** `SupportRequestContext.path` accepts token-bearing paths like `/s/<token>` or `/invite/<token>` (only query strings are refused). The form is in-app only, so it's unlikely, but the API could refuse or scrub those prefixes like `log-redact.ts` does.

## What I changed

Test-only files on this branch (no product code):
- `e2e/real/support/sprint7qa.ts`: sign-up with pilot codes, per-client IPs, TOTP, import helpers, member invites.
- `e2e/real/70-s7-2fa.real.ts` … `78-s7-ui-flows.real.ts` (9 specs, 84 tests).
- `docs/qa/sprint7/` (screenshots, test list), this report.

## Memory / environment notes for the main session
- Local real-stack QA ports used: API 3740, web 3741; Redis db 15; databases `repairos_s7qa*` (dropped at the end).
- `ss` isn't installed on the VM; find processes with `pgrep -af` and `/proc/<pid>/cwd`. Other sessions' API/worker processes run on the same machine; only kill your own (check the cwd).
