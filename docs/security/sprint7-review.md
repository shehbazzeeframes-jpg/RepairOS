# Sprint 7 pre-launch security review

- **Scope:** whole codebase at `integration/sprint7` @ `a8ef4aa` (API, web, worker, packages, migrations). An audit of the code as it stands, not a diff review.
- **Checklist:** `docs/stories/sprint7-beta-and-launch.md` §1 (threat model 1.1, stories S1–S11, edge cases 1.3). The story calls the checklist `docs/security/review-sprint7.md`; this file is that record.
- **Method:** code reading plus probes against a private stack (Postgres DBs `repairos_s7sec`, `_test` and `_shadow`; Redis db 6). The probes were a scratch Supertest file (`apps/api/test/zz-sec-probe.test.ts`) and catalogue queries in `psql` on the migrated schema. The scratch test was deleted and the DBs dropped afterwards. "Confirmed-by" says which probe or reading backs each finding.
- **Date:** 2026-12-26.

## Summary

| Severity | Count | IDs |
|---|---|---|
| Critical | 0 | — |
| High | 1 | SEC-01 |
| Medium | 9 | SEC-02 … SEC-10 |
| Low | 7 | SEC-11 … SEC-17 |
| Info | 3 | SEC-18 … SEC-20 |

**Go/no-go (§8) impact:** SEC-01 (high) must be fixed, with a regression test, before pilots. Each medium must be fixed or ticketed in `docs/BACKLOG.md` with a reason. Several mediums (SEC-02, SEC-03, SEC-04, SEC-05, SEC-06) are explicit S1/S8 checklist items, so they fail the checklist as it is written.

Tenant isolation, RLS coverage, money immutability, webhook verification, upload handling, output escaping and SSRF all **passed**. See "Passed checks" at the end.

---

## Findings (ranked)

### SEC-01 · High · Sign-in has no per-account throttle: unlimited password guessing against one account from many IPs

- **Where:** `apps/api/src/auth/rate-limit.ts:318-328`. The sign-in buckets are `ip:<ip>` (5 × max) and `ip-email:<ip>|<email>` (max). There is no bucket keyed by email alone. `apps/api/src/auth/auth.ts:43-46` sets the password minimum to 8. 2FA does not exist yet (AS1).
- **Scenario:** credential stuffing or a botnet. Each source IP gets 10 wrong guesses per minute per email. N IPs get 10·N guesses per minute against an owner account, with no lockout and no alert. S1 requires throttling "per IP and per email".
- **Confirmed-by:** probe P7 (app with `AUTH_RATE_LIMIT_MAX=10`; loopback peer, so `X-Forwarded-For` is honoured as it would be behind one trusted proxy). 40 wrong passwords for one account from 40 IPs gave 40× `401`, 0× `429`. 15 wrong passwords from one IP hit the first `429` at attempt 11, so the per-IP bucket works.
- **Fix:** add a third sign-in limiter keyed `email:<normalised email>` in the Redis store. Example: 20 failures per 15 minutes, `skipSuccessfulRequests: true`, the same `429` body. Log `ALERT auth-account-throttled user=<id>` without the email. To keep it from becoming a lockout weapon, answer it with the same 429 a per-IP limit gives, and keep the window short. Add a regression test with two API instances sharing Redis (S1 asks for that too).

### SEC-02 · Medium · Changing the password does not sign out other sessions

- **Where:** `apps/api/src/auth/auth.ts:51`. `revokeSessionsOnPasswordReset: true` covers reset only. Better Auth's `POST /api/auth/change-password` revokes other sessions only when the client sends `revokeOtherSessions: true`. Nothing in the API forces that flag. The rate-limit router already rewrites `request-password-reset` bodies (`rate-limit.ts:312-316`), but not this one.
- **Scenario:** a stolen session (shared counter tablet, ex-employee's browser) survives the victim changing their password, for up to 30 days with sliding renewal. S1 and AS2.5 require change and reset to revoke every other session.
- **Confirmed-by:** probe P6. Session B signed in, session A called change-password without the flag (`200`), then B's `GET /api/me` still answered `200`.
- **Fix:** in `authRateLimits` (next to the `request-password-reset` defaulting), add `router.post('/api/auth/change-password', (req,_res,next) => { if (req.body && typeof req.body === 'object') req.body.revokeOtherSessions = true; next(); })`, or wrap it in a Better Auth `hooks.before`. Add a test asserting that the other session gets `401`.

### SEC-03 · Medium · Session bearer tokens are readable by JavaScript (HttpOnly bypass), including every other session's token

- **Where:** Better Auth defaults, wired at `apps/api/src/app.factory.ts:102`:
  - `POST /api/auth/sign-in/email` and `/sign-up/email` return `{ token, user }` in the JSON body;
  - `GET /api/auth/get-session` returns `session.token`;
  - `GET /api/auth/list-sessions` returns **all** of the user's sessions, each with its `token`.
- **Scenario:** any XSS on the app origin can read these. That is more likely while the staff app has no CSP (SEC-05). It can then exfiltrate a long-lived bearer token for every device the user is signed in on, instead of riding the current tab. This defeats the threat model's "HttpOnly cookies" mitigation. The web app uses none of these responses: `grep` finds no use of `get-session`, `list-sessions` or `token` in `apps/web/src`.
- **Confirmed-by:** probe P13. `get-session` gave `200` with `session.token` present. `list-sessions` gave `200` with tokens present. The sign-in body keys were `redirect,token,user`. P1: the sign-up body keys were `token,user`.
- **Fix:** put a small express middleware in front of `toNodeHandler(auth)` (`app.factory.ts:102`) that refuses `GET /api/auth/list-sessions` and `/get-session` (404), or strips `token` from the JSON. Use Better Auth `hooks.after` to drop `token` from sign-in and sign-up bodies. When AS2 (Sessions list) is built, serve it from an API route that returns ids, user agent, IP and dates, never tokens.

### SEC-04 · Medium · Non-auth API writes accept any `Origin` (no CSRF origin check outside Better Auth)

- **Where:** `apps/api/src/app.factory.ts:86-115`. CORS only controls what a browser may *read*. No middleware checks `Origin` or `Sec-Fetch-Site` on non-GET Nest routes. Only the public quote decision does (`notifications/public.service.ts:181-188`).
- **Scenario:** CSRF protection today rests only on `SameSite=Lax` and on JSON parsing (a `text/plain` body fails validation). Multipart routes (CSV imports, photo, logo and signature uploads) take a body that a cross-site `<form enctype="multipart/form-data">` can send. Those become CSRF-able the day the cookie is relaxed (for example `SameSite=None` for an embedded flow), or from any same-site origin. S1 requires "the API's own check for non-auth routes" and a test.
- **Confirmed-by:** probe P5. `POST /api/customers` with the session cookie and `Origin: https://evil.example` gave `201`. With no Origin it also gave `201`. Better Auth `sign-in` with the evil Origin gave `403`, as expected. `text/plain` gave `400`.
- **Fix:** add a global middleware for `/api/*` except `/api/auth/*` (Better Auth checks those), `/api/webhooks/*`, `/api/billing/webhooks/*`, `/api/cron/*` and `/api/public/*` (which has its own check). On non-GET/HEAD/OPTIONS: if `Origin` is present it must equal `new URL(APP_URL).origin`; if it is absent, require `Sec-Fetch-Site` ∈ {`same-origin`, `none`} or no cookie. Otherwise answer `403 FORBIDDEN`. Require `Content-Type` of `application/json` or `multipart/form-data`. Add a test with a cross-site form post.

### SEC-05 · Medium · Staff app and marketing pages send no security headers (no CSP, no X-Frame-Options, no HSTS, no Permissions-Policy)

- **Where:** `apps/web/next.config.ts:14-26` adds headers only for `/s/:token` and `/u/:token`. `apps/web/src/proxy.ts:15-16` returns `NextResponse.next()` for every non-public page, with no CSP. API JSON responses get helmet's defaults (probe P12: HSTS, `X-Frame-Options: SAMEORIGIN`, CSP); HTML pages get none.
- **Scenario:** with no `frame-ancestors`/XFO, staff pages can be framed. `SameSite=Lax` means a cross-site frame is signed out, which limits this to same-site framing. With no CSP, any HTML-injection bug becomes script execution, and SEC-03 turns that into token theft. S8 requires all of these on every response, with CSP enforced before the first pilot signs in.
- **Confirmed-by:** code reading of `next.config.ts` and `proxy.ts`. No other `headers()`/middleware exists in `apps/web` (`find … -name proxy.ts -o -name middleware.ts`).
- **Fix:** implement S8 as specified. Widen the `proxy.ts` matcher to all pages. Use a nonce CSP for the app (`script-src 'nonce-…' 'strict-dynamic'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; img-src 'self' blob: data: <storage hosts>`), Report-Only first. Add `headers()` for `/:path*` with HSTS (production), `X-Content-Type-Options`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY` and `Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=()`.

### SEC-06 · Medium · Sign-up reveals whether an email has an account

- **Where:** Better Auth sign-up (`apps/api/src/auth/auth.ts:43-47`; no email verification and no generic response).
- **Scenario:** `POST /api/auth/sign-up/email` with a known email answers `422 USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`; a new email answers `200`. At 10 tries per minute per IP, an attacker can check which shop owners or staff use RepairOS, for targeted phishing. S1 requires sign-up, sign-in and forgot password to give the same response. Sign-in and forgot-password pass.
- **Confirmed-by:** probe P1. Sign-up gave `422` vs `200`. Sign-in gave the same `401 INVALID_EMAIL_OR_PASSWORD` for both, with medians of 109 ms vs 110 ms. Forgot-password gave the same `200` body for both.
- **Fix:** do this together with AS4 (email verification). Set `emailAndPassword.requireEmailVerification`, or a `hooks.before` on `/sign-up/email`, so an existing email gets the same `200`-shaped answer ("Check your email to continue") and an email to the account owner ("someone tried to sign up with your address; sign in or reset your password"). If that slips, ticket it with the reason and keep the per-IP sign-up limit.

### SEC-07 · Medium · `update-user` accepts unbounded `name` and any `image` URL, and Better Auth reads unbounded bodies

- **Where:** Better Auth's `POST /api/auth/update-user` is reachable (`app.factory.ts:102`). Only sign-in, sign-up and reset get the 64 KB `jsonBody` (`rate-limit.ts:310`). The other `/api/auth/*` routes parse whatever arrives. The web app never calls `update-user`.
- **Scenario:**
  1. Any staff member, a technician included, sets their name to megabytes of text. That bloats every colleague's staff list, assignee pickers, ticket lists, audit views and timesheet CSVs (shop-level DoS). A name can also carry phishing text into invite emails sent to new staff (`packages/email/src/templates.ts:124,137`; it is escaped, so this is content only).
  2. `image` stores `javascript:` URLs (not rendered anywhere today; a trap for later).
  3. Unauthenticated `POST /api/auth/sign-out` read a 40 MB body and answered `200`, a memory-pressure vector on hosts without an edge body cap. Vercel caps request bodies at 4.5 MB; Railway or a VM does not.
- **Confirmed-by:**
  - P14: `update-user` with a 5 MB name gave `200`, the stored length was 5,242,880, and `GET /api/staff` returned 5.2 MB.
  - P13: `image=javascript:alert(1)` was stored.
  - P15: 40 MB to `/api/auth/sign-out` gave `200` (RSS +57 MB); to `/api/auth/verify-email` it gave `404` (RSS +80 MB).
- **Fix:**
  - Apply `jsonBody('64kb')` to `/api/auth/{*path}` before `toNodeHandler` (Better Auth accepts a pre-parsed body), or `express.json({limit:'64kb'})` for all of `/api/auth`.
  - Block `update-user` until a profile screen exists. When one does, validate `name` with a contracts schema (1–80 characters, the same as staff names) in `hooks.before`, and refuse `image`.
  - Also cap `name` on sign-up the same way. Today it is only bounded by the 64 KB body.

### SEC-08 · Medium · Customer PII is written to the API request logs (search terms in URLs)

- **Where:** `apps/api/src/common/log-redact.ts:70-87`. `serializeReq` redacts tokens but logs `url` and `query` unchanged. Search and lookups put PII in the query: `GET /api/customers?q=<name|phone>`, `/api/search?q=…`, `/api/devices/lookup?imei=…`, `/api/invoices/lookup?…`.
- **Scenario:** the threat model lists "PII in logs" as an asset leak. Vercel or Railway log retention, log drains and any future log-to-Sentry forwarding end up holding customer names, phone numbers and IMEIs, readable by everyone with log access, and out of reach of GDPR erase.
- **Confirmed-by:** probe P8. After `GET /api/customers?q=Quartermain` and `GET /api/search?q=<phone>`, the captured pino log contained both the surname and the phone number. Sample line: `url: "/api/customers?q=Quartermain"`.
- **Fix:** in `serializeReq`, drop `query` for every request and log `req.path` instead of the URL with its query string. Alternatively, mask an allow-list of PII parameters (`q`, `phone`, `email`, `imei`, `serial`, `name`) to `[REDACTED]` both in `url` (via `redactSecrets`, extended) and in `query`. Add a log-assertion test like the BUG-01 test in `security.test.ts`. Apply the same scrubber to Sentry `beforeSend` and the breadcrumbs planned in §6.3.

### SEC-09 · Medium · GDPR customer export builds the whole ZIP in memory with no size cap

- **Where:** `apps/api/src/customers/customer-files.service.ts:213-230`. Every photo and signature of the customer is `storage.get`-ed into a Buffer, then zipped in memory and sent in one response.
- **Scenario:** a regular customer with 30 tickets × 20 photos (`MAX_PHOTOS_PER_TICKET = 20`) gives hundreds of MB per request. One owner or manager clicking Export repeatedly (or two at once) can exhaust a function instance. On Vercel Functions the response is capped at 4.5 MB, so exports above that fail. That makes the GDPR right of access unusable for exactly the customers with the most data.
- **Confirmed-by:** code reading. There is no byte, row or file cap in `plan()` or `zip()`. `common/zip.ts` builds into memory.
- **Fix:** cap the total bytes (for example 50 MB) and stream the ZIP (`res.write` per entry, or a streaming zip writer). On Vercel, generate the ZIP in a background job to private storage and email or show a 5-minute signed link. Over the cap, answer `409 EXPORT_TOO_LARGE` with "support will send it", and audit that.

### SEC-10 · Medium · Production dependency audit: 5 critical / 7 high advisories, all transitive (CI gate S9 will fail)

- **Where:** `pnpm audit --prod` at a8ef4aa found 30 advisories (5 critical, 7 high, 17 moderate, 1 low):
  - `better-auth → vitest / vite / tinypool`: dev tooling resolved into the prod graph. GHSA-5xrq-8626-4rwp, -p4f5-76q4-ffq7, -5gmw-xhrv-c9v3 and -85c8-ppgw-ccpr are critical; -587h-7wmj-h5pm is high.
  - `@vercel/functions → @vercel/oidc → … → cross-spawn`: Windows-only (critical/high).
  - `better-auth → prisma → @prisma/config → deepmerge-ts, effect` (high, CLI-only).
  - **`zod` 3.25.76 used by `apps/web`, `packages/contracts` and the API** (GHSA-mrhx-c7xc-m3w5, high: memory exhaustion from large arrays against array schemas without `.max()`).
- **Scenario:** only zod is on a request path. API bodies are capped at 1 MB (`app.factory.ts:115`), which bounds it, but many contract arrays have no `.max()`. The rest is not reachable at runtime. All of it fails the planned `--audit-level=high` CI gate.
- **Confirmed-by:** `pnpm audit --prod --json`, summarised per advisory and path.
- **Fix:**
  - Upgrade zod to a patched line, or add `.max()` to every request-side `z.array` in contracts. A lint rule can enforce the caps.
  - Add `pnpm.overrides` for `vite>=6.4.6`, `vitest>=3.2.6`, `tinypool>=2.1.2` and `cross-spawn>=7.1.1`, or move them to `security/audit-allowlist.json` with reasons ("dev-only, pulled by better-auth's optional peer", "Windows-only") and expiry dates ≤ 30 days, as S9 specifies.

### SEC-11 · Low · RLS is enabled but not FORCED on any tenant table; the catalogue test doesn't check FORCE or a SECURITY DEFINER allow-list

- **Where:** all 72 `shopId` tables plus `shops` have `relrowsecurity = t, relforcerowsecurity = f` (catalogue query on the migrated DB). `apps/api/test/schema.test.ts:24-38` checks enabled + ≥1 policy only. `:58-63` checks the `search_path` of SECURITY DEFINER functions, but there is no allow-list.
- **Scenario:** the table owner (`repairos` locally, `neondb_owner` on Neon) bypasses RLS. That is the role used by migrations, `sync-app-role`, the seed and the support CLIs (`pnpm billing:*` scripts through `DATABASE_URL`). A support script bug, or any code path that ends up on the owner URL, reads across tenants with no backstop. S3 requires "enabled **and forced**" plus an allow-list.
- **Confirmed-by:** catalogue query (`pg_class.relforcerowsecurity`) on `repairos_s7sec` after `pnpm db:migrate`.
- **Fix:** a migration `ALTER TABLE … FORCE ROW LEVEL SECURITY` for every tenant table. Check that the support scripts and the seed still work: run them through the scoped client or `SET app.shop_id`, or give them a separate `BYPASSRLS` role on purpose. Extend `schema.test.ts` to assert `relforcerowsecurity`, an explicit platform-table allow-list (users, sessions, accounts, verifications, whatsapp_template_library, `_prisma_migrations`), and a SECURITY DEFINER allow-list with reasons.

### SEC-12 · Low · `app_stock_integrity_check(NULL)` returns stock rows of every shop to the app role

- **Where:** `packages/db/prisma/migrations/20261224090000_stock_integrity_tenant_scope/migration.sql:6-26` (SECURITY DEFINER, EXECUTE granted to `repairos_app`). With no shop context and `p_shop_id` NULL it scans all shops.
- **Scenario:** a coding mistake (calling it with a null id from a request path) returns other shops' `shopId/productId/locationId/onHand` for drifted rows. It only returns mismatches, so the leak is small. The other 27 SECURITY DEFINER functions take their shop from `app_current_shop_id()` or from a token or hash, or return only ids.
- **Confirmed-by:** function body (`pg_proc.prosrc`) and grant (`has_function_privilege('repairos_app', …)`).
- **Fix:** split it in two. Give the app role a version that requires `app_current_shop_id()`. Keep the all-shops variant for the worker under a separate role, or require an explicit `p_all boolean` that the request-path wrapper never passes. List both in the S3 allow-list.

### SEC-13 · Low · Web SSR loader trusts the left-most `X-Forwarded-For` hop as the customer's IP

- **Where:** `apps/web/src/lib/public-ssr.ts:70-73` (`clientIpFrom` takes `split(',')[0]`). It is then sent with the SSR secret, so the API trusts it (`apps/api/src/common/client-ip.ts:232-238`).
- **Scenario:** behind a proxy that *appends* to XFF (nginx `proxy_add_x_forwarded_for`, Railway, most CDNs), the first entry is whatever the client wrote. An attacker can rotate fake IPs to escape the per-IP status-page and invalid-token limits, or put a victim's IP to burn that IP's invalid-token budget. Vercel overwrites XFF, so the current staging host is not affected. This is the "Never `true`" rule in `docs/ARCHITECTURE.md`, broken on the web side. With 128-bit tokens, guessing is still infeasible, which is why this is low.
- **Confirmed-by:** code reading.
- **Fix:** take the hop the platform appended, not the first. Use the right-most entry, or `x-real-ip`/`x-vercel-forwarded-for` on Vercel, controlled by a web-side `TRUST_PROXY` matching the API's. Add a unit test with `X-Forwarded-For: 1.2.3.4, <real>`.

### SEC-14 · Low · Shop-creation limit is per process

- **Where:** `apps/api/src/shops/shops.service.ts:62,103` (`HourlyLimiter`, in memory).
- **Scenario:** on Vercel, each function instance has its own counter, so "5 shops per hour" is 5 × instances. The `shopOwnedLimit` of 10 (DB-backed) still bounds the total. Known S11 item. Invite limits are already DB-backed (`staff.service.ts:148,245`).
- **Confirmed-by:** code reading.
- **Fix:** S11. Use `RateLimitStore.enforce('shop-create', userId, 5, 3600)`, plus a two-process test.

### SEC-15 · Low · Password policy is minimum 8 with no common-password check

- **Where:** `apps/api/src/auth/auth.ts:45`, `packages/contracts/src/auth.ts:9`.
- **Scenario:** combined with SEC-01, weak passwords like `Password1` are guessable. S1 asks for minimum 10 plus a bundled top-10,000 list (`400 PASSWORD_TOO_WEAK`).
- **Confirmed-by:** config reading.
- **Fix:** as S1/G4. Enforce in a Better Auth `hooks.before` for sign-up, change-password and reset-password, and in the contracts `PasswordSchema`.

### SEC-16 · Low · `APP_URL` silently defaults to `http://localhost:3000` in production

- **Where:** `apps/api/src/config.ts:236` (also `:265`).
- **Scenario:** a production deploy that forgets `APP_URL` starts anyway. Cookies then lose `Secure` and the `__Secure-` prefix (`auth.ts:80`), and CORS and trusted origins point at localhost. Sign-in breaks, so it is noticed, but the API should refuse to start the way it does for other secrets.
- **Confirmed-by:** code reading. Probe P4 shows that the cookie flags follow the URL scheme: https gave `__Secure-repairos.session_token … HttpOnly; Secure; SameSite=Lax`, http gave no `Secure`.
- **Fix:** in `loadConfig`, outside development and test, require `APP_URL` and require `https://`.

### SEC-17 · Low · Email ownership is never verified (pre-registration of someone else's address)

- **Where:** `apps/api/src/auth/auth.ts:43-47` (`autoSignIn: true`, no `requireEmailVerification`). AS4 is planned.
- **Scenario:** anyone can create an account under a future staff member's or owner's address. Impact is limited: invites need the emailed token *and* a matching email (`staff/invites.service.ts:84-86`), and a password reset by the real owner revokes the squatter's sessions (`revokeSessionsOnPasswordReset`). But the squatter can sign up for a trial shop as that person, and SEC-06 depends on this too.
- **Confirmed-by:** code reading.
- **Fix:** AS4.

### SEC-18 · Info · `/api/health` discloses the API version

`apps/api/src/health/health.controller.ts:24` returns `version` to anyone. This is harmless and useful for uptime checks; strip it if a version-specific CVE ever matters.

### SEC-19 · Info · Not verified in this review (needs staging or two processes)

- Rate limits across two API instances sharing Redis (S1, S11). The code uses the shared `RateLimitStore`, but it was not run with two processes here.
- `TRUST_PROXY=1` on Vercel → Vercel producing the real client IP for `/api` rewrites (session list IPs, per-IP limits). This needs a staging check (§1.4 edge case).
- Print documents under an enforced app CSP (S8.4), which can only be tested after SEC-05.
- `gitleaks` over full history (S9.3) was not run; no secrets were seen in the files read. `.env` is gitignored.

### SEC-20 · Info · Cron secret compare returns early on length mismatch

`apps/api/src/jobs/cron.controller.ts:13-14` (`a.length === b.length && timingSafeEqual`) leaks the secret length through timing. That is negligible for a 64-character random secret. `common/client-ip.ts:secretMatches` (hash then compare) is the better pattern to reuse.

---

## Passed checks (with evidence)

| Area | Result | Evidence |
|---|---|---|
| Cookie flags | `HttpOnly; Secure; SameSite=Lax`, `__Secure-` prefix on https; 30-day `Max-Age` | P4 |
| Sign-in / forgot-password enumeration | Same body and status for known and unknown email; similar timing (109 vs 110 ms median) | P1 |
| Better Auth origin check | `sign-in` with a foreign Origin → `403` | P5 |
| Cross-tenant probe (sample of 29 id routes, shop A owner → shop B ids) | Every lookup `404` (a few `400` = body validation before lookup; never `200`/`403`/`500`); list filter with foreign `customerId` → empty; B's rows unchanged | P9 (tickets, timeline, items, print-data, attachments, messages, notes, passcode reveal, public-link copy, quote revisions, status, customers get/patch/export/erase-preview/erase/devices/invoices/consents/update-channel, devices patch/warranty/archive, `me/memberships/:id`, audit event, staff role/deactivate) |
| RLS coverage | RLS enabled with a `shopId = app_current_shop_id()` policy (USING + WITH CHECK) on all 72 tenant tables and `shops`; `repairos_app` not superuser, not BYPASSRLS, not owner | catalogue queries; `assertAppRole` at startup |
| SECURITY DEFINER | All 28 pin `search_path=pg_catalog, public, pg_temp`; tenant ones read the shop from `app_current_shop_id()` (search, erase) or a token hash | `pg_proc` dump |
| Raw SQL | No `$queryRawUnsafe`/`$executeRawUnsafe`/`Prisma.raw` in app code; dynamic `WHERE` built from `Prisma.sql` fragments only | grep |
| Permissions | All 272 routes declare `@RequirePermission`, `@ShopScoped`, `@SignedIn` or `@Public` (fail-closed guard); the three `@ShopScoped` routes without a key check permissions in the service; void by front desk limited to own invoice ≤ 10 min (E19) in `voidCheck` | route table; `invoices.service.ts:344-354`; `labels.service.ts:55`; `notifications.controller.ts:100` |
| Cost fields | Technician `GET /api/products/:id` and list contain no cost; report CSV drops cost columns without `inventory.view_cost` | P10; `report-csv.ts:87` |
| Money / stock immutability | `repairos_app` has only INSERT, SELECT on invoices, invoice_lines, payments, refunds, refund_lines, cash_movements, stock_movements, audit_logs, quote_decisions, sms_credit_grants (column-level UPDATE only on invoice cache/void columns); sales idempotency unique on (shopId, scope, key) inside the same transaction | `information_schema` grants |
| Public pages | 22-character (128-bit) tokens, SHA-256 lookup, uniform `404 PUBLIC_LINK_NOT_FOUND`, per-IP / per-token / invalid-token limits on Redis; `/api/public/*` carries `no-store`, `no-referrer`, `noindex`; nonce CSP on `/s/*` `/u/*`; no customer surname, phone or IMEI in the payload | P11; `public.service.ts` |
| Webhooks | Stripe `constructEvent` over raw body (5-minute tolerance); Twilio signature over the configured URL (not Host) + event-id dedup; Resend Svix with timestamp; per-IP limit; fake/none providers have no webhook (404); production refuses `fake`/`none` billing | `stripe.provider.ts:523`, `webhooks.service.ts`, `contracts/billing.ts:665` |
| Uploads | Magic-byte sniffing, sharp re-encode with all metadata stripped, `limitInputPixels`, decode timeout, per-user rate and in-flight limits; logo refuses SVG; served files have `Content-Disposition`, `nosniff`, `CSP: default-src 'none'; sandbox`; keys server-generated and traversal-guarded; HMAC signed URLs with expiry | `files/upload.ts`, `storage/*`, `local-files.controller.ts` |
| Output escaping | Print and email templates escape every interpolation; print HTML shown in `sandbox="allow-modals allow-same-origin"` iframes (no scripts); no `dangerouslySetInnerHTML`; every CSV the app produces goes through `csvCell` (formula guard incl. leading spaces) | grep; `print/src/*.ts`; `report-csv.ts` |
| SSRF | No server-side fetch of user-supplied URLs (logo is an upload, provider hosts fixed) | grep |
| Error responses | 500s, body-parser and Prisma errors mapped to fixed messages; RLS violations → 404 | `api-error.filter.ts` |
| Secrets config | Production refuses weak or default `BETTER_AUTH_SECRET`, `INTERNAL_SSR_SECRET`, `CRON_SECRET`, `STORAGE_SIGNING_SECRET`, missing field key, local storage, fake billing; dev outbox is 404 outside dev/test | `config.ts`, `storage/config.ts`, `dev-outbox.controller.ts` |
