# Sprint 7 API notes: account security, beta operations, bug fixes

Backend hand-off for `docs/stories/sprint7-beta-and-launch.md` §1 (account security), §6 (beta ops), §7 (BF1, BF3, BF4, BF6, BF7), the screen spec `docs/screens/sprint7.md` §17 contract asks 1–13 and 18–22, and the security review `docs/security/sprint7-review.md` (SEC-01–04, 06, 07, 11, 12, 14–17). Imports (asks 14–17), headers/CSP (SEC-05), log redaction (SEC-08), GDPR export streaming (SEC-09) and the dependency audit (SEC-10) belong to other engineers and are not covered here.

Contracts are in `packages/contracts/src/account.ts` (sessions, 2FA constants, `MeUserSecurity`), `site.ts` (the web's public-side schemas, merged from integration/sprint7 at 55d693d; these are the single source for the public and beta request/response shapes), `beta.ts` (API-only parts: pilot code limits, feature flags, stored support context, `buildRouteHelpMap`), plus changes in `auth.ts`, `shops.ts`, `dashboard.ts`, `billing.ts`, `staff.ts`, `reports.ts`, `errors.ts`, `audit.ts`.

## 1. Better Auth routes (`/api/auth/*`)

Better Auth 1.7.28 with the `twoFactor` plugin. Everything in front of it lives in `apps/api/src/auth/auth-front.ts`.

**Only these routes are reachable.** Every other Better Auth route answers `404 NOT_FOUND`. That includes `get-session`, `list-sessions`, `update-user`, `revoke-*`, `change-email`, `delete-user`, `get-totp-uri` and the 2FA OTP routes (SEC-03, SEC-07).

| Route | Notes |
|---|---|
| `POST sign-up/email` `{ name, email, password, pilotCode?, inviteToken? }` | `name` is trimmed, 1–80 characters (else 400). Only `name`, `email`, `password` and `callbackURL` reach Better Auth: no `image`, no extra fields (SEC-07). The password needs 10+ characters and must not be on the common list, else `400 PASSWORD_TOO_WEAK { details.reason: TOO_SHORT \| COMMON \| TOO_LONG }`. **The answer never signs in** (`autoSignIn: false`, SEC-06): a new email and an existing email both get `200 { user }`, with no `token`. For an existing email the owner gets the email "Someone tried to create a RepairOS account with your email". **The web app must call `sign-in/email` after a successful sign-up.** In `SIGNUP_MODE=code`, a missing or unusable `pilotCode` gives `400 PILOT_CODE_INVALID`, unless `inviteToken` belongs to a pending invite for the same email. A verification email is sent on every new sign-up. |
| `POST sign-in/email` | The body never has `token`. With 2FA on, the answer is `200 { twoFactorRedirect: true, twoFactorMethods: ['totp'] }`, no session yet, and a short-lived `repairos.two_factor` cookie. Rate limits are in Redis: per IP (5 × `AUTH_RATE_LIMIT_MAX`/min), per IP + email (`AUTH_RATE_LIMIT_MAX`/min), and **per account from any IP** (`SIGN_IN_ACCOUNT_MAX`, default 20 failures per `SIGN_IN_ACCOUNT_WINDOW_SECONDS`, default 900). Successes are not counted. All three answer the same `429 RATE_LIMITED`. The per-account limit logs `ALERT auth-account-throttled user=<id>` (never the email) (SEC-01). Wrong password: Better Auth's `401 INVALID_EMAIL_OR_PASSWORD`. |
| `POST sign-out` | Unchanged. |
| `POST request-password-reset`, `GET reset-password/:token`, `POST reset-password` | Unchanged (Sprint 1), plus the password policy on `newPassword`. A reset sends "Your password was changed" and signs out every session (`revokeSessionsOnPasswordReset`). |
| `POST change-password` `{ currentPassword, newPassword }` | Password policy applies. **`revokeOtherSessions` is always forced to `true`** (SEC-02, S1): other sessions get `401` on their next request. Sends "Your password was changed". The body never carries the new session's `token` (review S1: no Better Auth JSON body does). |
| `POST send-verification-email` `{ email }` | "Resend link". The `callbackURL` is always replaced with `${APP_URL}/?verified=1`. Rate limited per IP + email. |
| `GET verify-email?token=…&callbackURL=…` | The emailed link (valid 24 h). Success redirects (302) to `/?verified=1`. A bad or expired link redirects to `/sign-in?verifyError=1` (ask 21). |
| `POST two-factor/enable` `{ password }` | → `{ totpURI, backupCodes[10] }`. 2FA stays **off** until the first `verify-totp`. **`409 CONFLICT` while 2FA is on** (review B1). |
| `POST two-factor/verify-totp` `{ code, trustDevice? }` | Signed in: confirms setup → 2FA on, email "Two-step verification turned on", audit `auth.2fa_enabled`. During sign-in it completes the session. `trustDevice` defaults to false; with true, the device is trusted for 30 days (`TRUST_DEVICE_DAYS`). |
| `POST two-factor/verify-backup-code` `{ code }` | Sign-in with a single-use backup code. |
| `POST two-factor/generate-backup-codes` `{ password, code }` | **Needs a current authenticator code** (`TwoFactorBackupCodesInput`; a backup code is refused: review B1). Missing or wrong → `400 VALIDATION_FAILED` on `code`. → `{ backupCodes[10] }` (the old ones stop working). Email "New backup codes created". The email never contains the codes. |
| `POST two-factor/disable` `{ password, code }` | **Needs a current authenticator code or a backup code as well as the password** (AS1.4). Missing or wrong code → `400 VALIDATION_FAILED` on `code`. Email "Two-step verification turned off". Wrong codes here and on `generate-backup-codes` count towards the same per-user lockout as the sign-in step (5 → `429` with `Retry-After` for 15 minutes; review B1). |

- **Lockout (AS1.2, ask 9).** 5 wrong codes in a row lock the 2FA step for 15 minutes (`TWO_FACTOR_MAX_FAILURES`, `TWO_FACTOR_LOCK_SECONDS`). The answer is `429` with `Retry-After`. Decision: this uses Better Auth's own `accountLockout`, which is stored per user in `two_factors`, so every instance sees it. It is not a Redis counter. On top of it, 2FA routes have a per-IP Redis limit (2 × `AUTH_RATE_LIMIT_MAX`/min). Failed codes are audited as `auth.2fa_failed`.
- **Body limits (SEC-07).** Every `/api/auth/*` request takes JSON only: other `Content-Type`s get `415`, and bodies over 64 KB get `413`.
- **Client IP (ask 10).** The auth front sets the client IP header that Better Auth records on `sessions.ipAddress`. It uses the API rule (`TRUST_PROXY`, plus the SSR header proven by `INTERNAL_SSR_SECRET`).
- **Ask 7.** `two-factor/enable` stores the new secret with `verified = false` and leaves `users.twoFactorEnabled = false`. If the user cancels before the first code, 2FA stays off and the unverified secret is never asked for at sign-in. The next `enable` overwrites it. Backup codes from `enable` stay valid after `verify-totp`, which only flips `verified`/`twoFactorEnabled`. A test signs in with one of them after setup. Since review B1 the API refuses `enable` while 2FA is on (`409 CONFLICT`), so the secret can only be replaced by turning 2FA off first (password + code).
- **Ask 22.** A revoked or expired session answers the API's `401 UNAUTHENTICATED` ("Sign in required"). A wrong password at sign-in answers Better Auth's `401 INVALID_EMAIL_OR_PASSWORD`. The `code` tells them apart.
- **Passwords.** `PASSWORD_MIN_LENGTH` is now 10. Common list: `apps/api/src/auth/common-passwords.ts`, generated from the UK NCSC "100k most used passwords" and the SecLists 10k list (MIT). It holds the 9,137 entries of 10–128 printable characters, checked case-insensitively; shorter ones already fail the length rule. Sign-in never checks the policy, so existing 8–9 character passwords keep working until they are changed.

## 2. Account routes (`/api/me/*`, signed in)

| Route | Answer |
|---|---|
| `GET /api/me` | Added (ask 1): `user.emailVerified`, `twoFactorEnabled`, `backupCodesLeft` (count only), `twoFactorPromptDismissedAt`, `showTwoFactorPrompt` (`shouldPromptTwoFactor`: owner, 2FA off, flag `security.2faPrompt`, never dismissed or dismissed ≥ 14 days ago), `lastSeenChangelogAt`. Also `memberships[].isOwner`, `memberships[].welcomeSeenAt`, `deployment.signupMode`, `flags` (resolved for the active shop, global values without one) and `dismissedAnnouncementIds` (last 90 days). |
| `GET /api/me/sessions` | `SessionListResponse { items: SessionListItem[] }`: current session first, then most recent activity. Each item is `{ id, isCurrent, userAgent, browser, os, deviceKind, ipAddress, createdAt, lastActiveAt }`, with IP only and no geolocation. Never a token. |
| `DELETE /api/me/sessions/:id` body `{ password? }` | `204`. Another user's session, an unknown id or the current session → `404` (use sign-out for the current one). Audit `auth.session_revoked`. |
| `POST /api/me/sessions/revoke-others` body `{ password? }` | `200 { revoked }`. Audit `auth.sessions_revoked_all`. |
| | Both revoke routes (ask 8): a session older than 1 hour (`SESSION_FRESH_SECONDS`) needs `password`. Without it the answer is `403 SESSION_NOT_FRESH`; with the wrong one, `400 PASSWORD_INCORRECT`. Review S7: wrong passwords are limited per user (5 / 15 min), per IP (20 / 15 min) and share the SEC-01 per-account sign-in budget; over → `429 RATE_LIMITED` with `Retry-After`, before the password is checked. |
| `POST /api/me/2fa-prompt-dismiss` | `204` (sets `users.twoFactorPromptDismissedAt`). |
| `POST /api/me/changelog-seen` | `204` (sets `users.lastSeenChangelogAt`). |
| `POST /api/me/announcements/:id/dismiss` | `204`, idempotent. `:id` is the announcement slug (`AnnouncementId`); anything else → `400`. |
| `POST /api/me/welcome-seen` | `204`, idempotent (keeps the first date). Needs an active shop and sets that membership's `welcomeSeenAt`. Allowed while read-only. |

Staff list (ask 6): `GET /api/staff` members carry `twoFactorEnabled` only when the caller is an Owner.

## 3. Email verification gates (AS4, ask 21, SEC-17)

`@RequireVerifiedEmail()` gives `403 EMAIL_NOT_VERIFIED` ("Verify your email first.") on:
- `POST /api/billing/checkout`
- `POST /api/billing/plan`
- `POST /api/billing/sms-bundles/checkout`
- `POST /api/staff/invites`, `POST /api/staff/invites/:id/resend` and `POST /api/staff/invites/:id/link`

The check runs after the permission check, so a role without the permission still gets `403 FORBIDDEN`. Users who existed before this migration are marked verified (AS4.3). Accepting an invite from its email still verifies the address (Sprint 1 D7).

## 4. Beta operations

| Route | Access | Answer |
|---|---|---|
| `GET /api/public/signup-config` | public | `{ mode: 'code' \| 'open', earlyAccess, supportEmail? }`, with `Cache-Control: public, max-age=60` (ask 3). |
| `POST /api/pilot-codes/check` `{ code }` | public | `200 { market?, complimentaryDays? }`, or `400 PILOT_CODE_INVALID` for every reason (unknown, revoked, expired, used up, malformed). Limited to 10 per IP per hour, and sign-ups that carry a code share the same bucket: `429` with `Retry-After` (ask 4). |
| `GET /api/onboarding/defaults` | signed in | `200 { lockedCountry? }`: `{}` when there is no lock (never 404). It is set while the user's pilot code is not yet used for a shop. `POST /api/shops` with another country → `400` ("Your pilot code is for another country"). |
| `POST /api/early-access` `EarlyAccessRequestInput` | public | `204`, and also `204` when the `website` honeypot is filled (nothing stored). The request is stored in `early_access_requests` and emailed to `SUPPORT_EMAIL` with reply-to set to the requester. 3 per IP per hour: `429` with `Retry-After` (ask 5). |
| `POST /api/support/requests` `SupportRequestInput` `{ topic, message, context: { path, appVersion, browser, lastErrorRequestId? } }` | any member of the active shop, **also read-only** (`AllowedWhenReadOnly('support')`) | `201 { id, createdAt }`. The server adds shop, role, market, billing state and API version. A `path` with a query string or fragment → `400 VALIDATION_FAILED` (site.ts schema). Stored in `support_requests`, then emailed to `SUPPORT_EMAIL` (reply-to the user) with a copy to the user. 5 per user per hour: `429` with `Retry-After` (ask 20). |
| `POST /api/onboarding/skips` `{ itemKey }` | `billing.manage` | `204`, idempotent. `shop_details` or `subscribe` → `400 ITEM_NOT_SKIPPABLE`. |
| `DELETE /api/onboarding/skips/:itemKey` | `billing.manage` | `204`. |
| `POST /api/onboarding/tour-opened` | `billing.manage` | `204`. Marks `watch_tour` done for the shop (ask 13). |

Other parts of the beta work:
- **Getting started (ask 13).** The order is `watch_tour, shop_details, tax_rates, price_list, import_customers, import_tickets, products, invite_team, print_test, open_register, first_ticket, two_factor, subscribe`. `import_tickets` is listed only while flag `import.openTickets` is on; `two_factor` only while `security.2faPrompt` is on. An item has `skipped: true` when it was skipped and is not yet done, and skipped items count as done for "all done". `print_test` is done when a ticket `printed` event or a sales document print exists. `two_factor` is done when the viewing owner has 2FA on. `import_customers` / `import_tickets` are done when the shop has a `COMPLETED` or `COMPLETED_WITH_ERRORS` import batch of that kind (an undone batch does not count).
- **Pilot codes (PB1).** Only the SHA-256 of the code and its last 4 characters are stored. A sign-up reserves one use atomically and gives it back if no user was created. The user row records `pendingPilotCodeId`. The first shop then takes the code's market and, with `complimentaryDays`, starts `COMPLIMENTARY` until the end of that many shop-local days (audited `billing.complimentary_set`, note "Pilot code"); otherwise it gets the normal 14-day trial. `shops.pilotCodeId` is set. `GET /api/billing` returns `pilotCode: "…AB12"` (the hint; the full code is never stored).
- **Feature flags (PB6).** A flag's value is the first of these that applies: env `FLAGS_FORCE_OFF`, then `FLAGS_FORCE_ON`, then the per-shop row in `shop_feature_flags`, then the default in contracts `FEATURE_FLAGS`. There is no global row: the "global" value is the default plus the env switches. `@RequireFlag(key)` makes a route answer 404 while the flag is off; no route uses it yet. A contracts test fails once a flag passes its `removeBy` date.
- **`SIGNUP_MODE`.** Defaults to `code` in production and `open` in development, test and staging.
- **`SUPPORT_EMAIL`.** When unset, support and early-access requests are stored with `emailedAt = null` and a startup warning is logged. **Done in the follow-up:** a failed send still answers 201 (`emailAttempts` counted, `emailedAt` null) and the daily `support-email-retry` (worker, and the API's daily cron) resends unsent requests, at most 5 attempts in all, logging `ALERT support-email-failed` (see `docs/ARCHITECTURE.md` "Contact support emails").

## 5. Support CLIs (all connect as `repairos_app`, so RLS applies)

```
pnpm auth:reset-2fa --email <email> --note "<why>"   # removes secret + backup codes, signs out everywhere, emails, audit auth.2fa_reset
pnpm pilot:code --market US|GB|PK --uses 1 --expires YYYY-MM-DD [--complimentary-days N] --note "<who>"   # prints the code once + sign-up link
pnpm pilot:code --list
pnpm pilot:code --revoke <id|code> --note "<why>"
pnpm flags:set (--shop <id> | --all-pilots) --flag <key> (--on | --off | --clear) --note "<why>"   # audited flags.changed per shop
```

`--all-pilots` reads shop ids through `app_pilot_shop_ids()`, a SECURITY DEFINER function that returns ids only and refuses to run inside a tenant transaction.

## 6. Bug fixes and hardening

- **BF1 / S11 / SEC-14.** Shop creation (5 per user per hour) now counts in the shared Redis `RateLimitStore`. The slot is taken atomically before the create and given back if the create fails, and `GET /api/me` `shopCreation.reason = RATE` reads the same counter. Two-instance test included. The other limits were already in Redis: upload rate, invite preview, public status, and auth (now including 2FA and the per-account bucket). The invite 20/day/shop cap is counted in the database. The only per-process counter left is the upload "in flight" guard, which protects memory and is per process on purpose.
- **BF3, partly done.** Registers, their open sessions, balance due and the ready-ticket badges are now one statement, and the checklist reads its flag overrides in its own statement. `GET /api/dashboard` for an Owner went from 32 to **29** statements, and the guard is set to 29. **The ≤ 20 target is not met.** Two changes are left:
  1. Replace Better Auth's `getSession` in `AuthGuard` (session, user, then memberships: 3 statements on every request) with one statement that verifies the signed cookie itself.
  2. Load the queue items with their customer, device, issue and status badges in one query instead of Prisma includes (about 7 statements down to 1).
  I did not do either here: the first rewrites the session check (it needs a careful review) and the second the Sprint 2 list mapping. BA's `advanced.database.joins` was tried and does not reduce the count with the Prisma adapter.
  **Update (PERF-01, later in Sprint 7): BF3 is met.** Both changes landed: the session fast path (`apps/api/src/auth/session-fast-path.ts`, `packages/db/src/session-auth.ts`) and loading list rows in one statement instead of eight. `GET /api/dashboard` for an Owner is now at most **20** statements (65–71 ms locally, was 143–177 ms), guarded by `test/perf-round-trips.test.ts`. The code review found the fast path sound.
- **BF4 (G35).** The Low stock report and the dashboard tile now use the Sprint 4 rule (`isLowStock` + `suggestReorderQty`):
  - Negative products without a reorder point are included, in a last group `{ belowZero: true }`, with `reorderPoint: null`.
  - Rows already covered by open POs have `covered: true` and `suggestedOrder: 0`.
  - Contracts: `LowStockReportRow.reorderPoint` is now nullable, plus `covered?`, `groups[].belowZero?`. `lowStockSuggestedOrder` is now `suggestReorderQty` (0 when covered).
  - A shared test asserts list filter = summary = low-stock list (digest) = report = dashboard tile on one fixture (`apps/api/test/purchasing.test.ts`). **Web:** show the "Below zero" group and the "Covered by open POs" rows.
- **BF6.** `BILLING_ASSUME_PAID` has no effect anywhere (startup warning) and production refuses to start while it is set. The `.env.example` note is updated. `docs/ARCHITECTURE.md` still describes the old compatibility rule: that file belongs to the tech lead.
- **BF7 / BUG-S6-04.** `POST /api/billing/checkout` answers `409 SUBSCRIPTION_NOT_NEEDED` for a complimentary shop with no end date or more than 14 days left; it is allowed in the last 14 days. This is the same rule as `actions.subscribe` (`complimentaryBlocksSubscribe`). The O6 test pins the members' past-due banner at exactly 7 × 24 h.
- **SEC-04.** A global origin check covers every non-GET request (any path; review S2: decided on the method and the path after lower-casing, collapsing `//`, dropping a trailing `/` and percent-decoding) except `/api/auth`, `/api/webhooks`, `/api/billing/webhooks`, `/api/cron` and `/api/public` (`apps/api/src/common/origin-guard.ts`).
  - If `Origin` is present it must equal APP_URL's origin.
  - If it is absent, `Sec-Fetch-Site` must be `same-origin` or `none`; with neither header, only requests without a cookie pass.
  - Otherwise the answer is `403 FORBIDDEN`. A body that is not JSON or multipart gets `415`.
  - Tested with a cross-site form post.
- **SEC-11 (fixed by review S6).** Every tenant table (and `shops`) has `FORCE ROW LEVEL SECURITY`, unconditionally. The tables are owned by `repairos_owner` (no `BYPASSRLS`) and the SECURITY DEFINER functions by `repairos_definer` (`BYPASSRLS`); migration `20270104090000_sec11_force_rls_roles`, re-applied after every migration by `app_secure_schema()`. `schema.test.ts` asserts:
  - FORCE on every tenant table, the owners, and that `repairos_owner` (and a non-bypass member of it) reads zero rows of every tenant table without a shop context;
  - the platform-table allow-list, each with a reason (`_prisma_migrations`, `users`, `sessions`, `accounts`, `verifications`, `two_factors`, `whatsapp_template_library`, `platform_audit_logs`, `pilot_codes`, `early_access_requests`, `user_announcement_dismissals`);
  - a SECURITY DEFINER allow-list (31 functions), each with a reason.

  Hosted Postgres: the migrating login must be able to create a `BYPASSRLS` role, or `repairos_definer` is created once by hand (`packages/db/README.md`, "Database roles"; `docs/DEPLOY.md` step 2.4). All support CLIs connect as `repairos_app`.
- **SEC-12.** `app_stock_integrity_check(p_shop_id)` returns one shop only: NULL no longer means every shop. Since review S8 it answers only for the current tenant context (a different `p_shop_id` returns nothing) and raises `42501` without one, unless the login is a maintenance connection (superuser/`BYPASSRLS`). The nightly scan uses the new `app_stock_integrity_check_all()`, which refuses to run inside a tenant transaction. `stockIntegrityCheck(prisma, null)` calls it.
- **SEC-16.** Outside development and test, `APP_URL` is required and must be an `https://` origin.
- **PB8.3.** Production refuses a Stripe test-mode key (`sk_test_`/`rk_test_`).
- **SEC-20.** The cron bearer check now uses `secretMatches` (hashed, constant-time, no length shortcut).

## 7. Data model (migration `20270102090000_sprint7_accounts_beta`)

- **Tenant tables** (RLS + FORCE, isolation tests in `apps/api/test/isolation-sprint7.test.ts`):
  - `shop_feature_flags`
  - `support_requests`: the app role cannot DELETE.
  - `shop_onboarding_skips`
- **Platform tables** (the scoped client refuses them):
  - `two_factors`: Better Auth.
  - `platform_audit_logs`: append-only for the app role. Actions: `auth.2fa_enabled`, `auth.2fa_disabled`, `auth.2fa_failed`, `auth.2fa_reset`, `auth.backup_codes_regenerated`, `auth.session_revoked`, `auth.sessions_revoked_all`, `auth.password_changed`, `pilot_code.created`, `pilot_code.revoked`, `pilot_code.redeemed`.
  - `pilot_codes`: no DELETE.
  - `early_access_requests`: no DELETE.
  - `user_announcement_dismissals`
- **New columns:**
  - `users`: `twoFactorEnabled`, `twoFactorPromptDismissedAt`, `lastSeenChangelogAt`, `pendingPilotCodeId`.
  - `shops`: `pilotCodeId`, `usageAnalytics` (default true, on the General settings DTO and PATCH, ask 19), `tourOpenedAt`.
  - `memberships`: `welcomeSeenAt`.
- **Shop audit action:** `flags.changed`.

## 8. Contracts only (no API route)

- `PLAN_DISPLAY_PRICES[*].displayCurrency/displayAmounts` and `formatPlanPrice(region, interval)` (ask 2). `PRICES_CONFIRMED` is still exported.
- `ChangelogEntryFrontmatter` (ask 11), `HelpArticleFrontmatter`, `HelpVideo`, `HELP_AREAS` and `buildRouteHelpMap` (ask 18), `SUPPORT_TOPICS` + `SUPPORT_TOPIC_LABELS` (ask 20), and `EMAIL_VERIFIED_REDIRECT` / `EMAIL_VERIFY_ERROR_REDIRECT`.

## 9. Not done, or for other owners

- **e2e (QA owner):** `e2e/tests/auth.spec.ts:54` and `e2e/tests/invite-and-auth.spec.ts:54` still expect "Use at least 8 characters". The web copy reads `PASSWORD_MIN_LENGTH`, which is now 10, so both specs fail until they expect 10. I did not edit `e2e/`.

- **Imports (done in the follow-up):** the ticket import routes now follow the `import.openTickets` flag of the caller's shop (`ImportsService.assertKind` through `FeatureFlagsService`). `IMPORT_OPEN_TICKETS` is only a development/test override ORed with the flag; production builds ignore it.
- **BF3:** done in PERF-01 (at most 20 statements; see the update under §6). BF5 (hourly cron) was not in this task.
- **Cross-tenant probe and permission matrix.** There is no generic probe over every id-taking route. Isolation is still covered by the per-sprint suites (`isolation*.test.ts`, `reports-isolation.test.ts`) plus `isolation-sprint7.test.ts`. The existing route-declaration test in `permissions.test.ts` covers every controller (new ones included): each route declares `@Public`, `@SignedIn`, `@ShopScoped` or `@RequirePermission`. A manifest-driven probe over every `:id` route remains open.
- **Web (minimal touch outside my area):** `apps/web/src/components/dashboard/Sprint6Sections.tsx` got copy for the five new checklist items so the contract change compiles. The web engineer owns the real UI, including the Skip / How? controls. The web sign-up must also **sign in after sign-up** (SEC-06), send `pilotCode` / `inviteToken`, and show `PASSWORD_TOO_WEAK`.
- **Docs owned by the tech lead:** `docs/ARCHITECTURE.md` (the BILLING_ASSUME_PAID section, auth front, origin check, FORCE RLS note) and the Sprint 6 §P1.5 / IR2.1 notes (BF3/BF4).
