# Sprint 7: Beta & launch

**Goal: "10 pilot shops live."** Ten real repair shops (US, UK and, if the PK items below are settled, PK) sign up with a pilot code, bring their customers and open repairs across from their old tool or spreadsheet, learn the app from in-app help, and run their counter on RepairOS in **production**. Before they do, the app passes a **security review** with every critical and high finding fixed, a **load test** that shows headroom for 100 shops, and a **restore drill** that proves we can get their data back. The team can see errors (Sentry), product use (PostHog, privacy-first) and uptime, and can talk to pilots (support form, announcements). A **marketing site and pricing page** exist in the web app, but stay unlisted until the product owner confirms prices and legal text.

This story covers what the team can build in two weeks in this repo. Everything that needs money, a real account, a lawyer, an accountant or the product owner's voice is in the **product-owner checklist (§9)**, not in the engineering stories. Engineering never blocks on them: each one has a placeholder, a flag or a "works without it" mode.

**Already done (not repeated here):**
- **Sprint 0–1:** Better Auth email/password sessions (30 days, sliding daily), forgot password, auth rate limits on Redis (review B32), the fixed role matrix incl. the reserved **`data.import`** key (O, M; unused so far), invites, audit log, onboarding wizard with market defaults.
- **Sprint 2:** customers + devices (E.164 phones, IMEI/serial, encrypted passcodes), gapless ticket numbers, GDPR export/erase, `X-Shop-Id` stale-tab guard (API + web header).
- **Sprint 3:** public status/quote pages with nonce CSP, `no-store`, `no-referrer`, `noindex`; token hashing; webhook signature checks (Twilio, Resend); Redis rate limits on public routes; `INTERNAL_SSR_SECRET` client-IP rule; photo uploads re-encoded by sharp; services CSV import (`ImportWizard`).
- **Sprint 4:** the generalised import wizard (Upload → Match columns → Check → Done, header synonyms incl. RepairDesk/RepairShopr/Square where public, 30-minute Redis previews, error CSV, CSV-injection escaping) used for **products**.
- **Sprint 6:** billing (trial, Stripe/fake/none providers, read-only mode, support CLI scripts), the Getting started checklist, empty/loading/error states, axe on every route, the large seed, slow-query logging.

**Deferred and why:**
- **Mandatory 2FA, SSO, passkeys, new-device sign-in emails** → after launch. Optional 2FA with a strong owner prompt is enough for 10 pilots (G2).
- **Import of closed ticket history, invoices, payments and stock history** → after launch. Money and stock records must be real events (CLAUDE.md rules 4 and 5); history is reference data the shop can keep in its old export (G15).
- **A platform admin back office** → after launch. Pilot codes, flags and support stay CLI scripts (G33, as F35).
- **In-app chat widget, a ticketing tool (Zendesk/Intercom), a community forum** → after launch. A form that emails the support inbox is enough for 10 pilots (G22).
- **Separate docs site or CMS** → not planned for MVP. Help and changelog are markdown in the repo (G19).
- **Blog, case studies, comparison pages, localized (Urdu) marketing** → after launch.
- **External penetration test** → after the pilots, before public launch; it costs money (product-owner item P12).
- **Shop deletion / "close my account"** → after launch (Sprint 6 deferral stands); a pilot who leaves is handled by support per the retention decision (P9).
- **Multi-location, Stripe Terminal, online booking, QuickBooks/Xero, AI phone** → **Phase 2** (PRODUCT.md §6). Not touched.
- **FBR POS integration** → Phase 2 review (MARKETS.md); only the pilot check is on the PO list (P7).

Roles: **O** = Owner, **M** = Manager, **FD** = Front desk, **T** = Technician.

Conventions (same as Sprints 1–6): contracts first; every new tenant table has `shopId`, the scoped client, an RLS policy and an isolation test; errors use `ApiError`; side effects after commit; timestamps in UTC shown in shop time; money in minor units.

---

## 0. Permissions for this sprint

**No new permission keys.** `data.import` gets its first enforced meaning. Everything else is either personal (your own account), open to every member, or a CLI support action.

| Key / scope | Sprint 7 meaning | O | M | FD | T |
|---|---|---|---|---|---|
| `data.import` | **Customer + device import** and **open-ticket import** (§3), their templates, dry runs, commit and undo | ✓ | ✓ | — | — |
| `inventory.manage` | Product import (Sprint 4, unchanged) | ✓ | ✓ | — | — |
| (Sprint 3 price-list key) | Services/price-list import (unchanged) | ✓ | ✓ | — | — |
| (own account) | Two-step verification on/off, backup codes, **Sessions** list, sign out other sessions / everywhere (§1.4) | ✓ | ✓ | ✓ | ✓ |
| (any member) | Help center, contextual help, What's new, announcements, **Contact support** form (§4) | ✓ | ✓ | ✓ | ✓ |
| `billing.manage` | Unchanged; the pilot code's complimentary period is shown on Billing (§6.1) | ✓ | — | — | — |
| (public, signed out) | Marketing pages, pricing, legal pages, help center, early-access request form (§5, §6.1) | — | — | — | — |
| (support CLI) | Pilot codes, feature flags, announcements in production, restore drill | tech lead / support only | | | |

Special rules:
- **The owner can see who in the shop has 2FA on** (Settings → Staff, a "2-step" column with On/Off), but **cannot** turn it on or off for someone else, see their sessions or sign them out. Removing a person's access is still **deactivate** (Sprint 1), which already rejects their sessions for this shop.
- **Front desk and technicians can't import**, even customers: an import touches every customer record and is hard to reverse (G13).
- Update `permissions.test.ts`: `data.import` moves from "reserved" to enforced (`SPRINT7_ENFORCED_PERMISSIONS = ['data.import']`); update the snapshot deliberately.

---

## 1. Security review and hardening

### 1.1 Threat model (summary)

| Asset | Who might attack / leak | Main threats | Existing mitigation | Sprint 7 check / fix |
|---|---|---|---|---|
| End customers' personal data (names, phones, emails, addresses), device passcodes, photos, signatures | Another shop's user; an ex-employee; an internet attacker; us (logs, error tools) | Cross-tenant read (IDOR, missing RLS), passcode exposure, photo URL guessing, PII in logs/Sentry/PostHog | Scoped client + RLS, encrypted passcodes, reveal limit + audit, signed 5-minute photo links, log redaction | Route-wide cross-tenant probe (S2), RLS catalogue test (S3), Sentry/PostHog scrubbing (§6.3), EXIF/GPS strip check (S6) |
| Shop money records (invoices, payments, refunds, register) | Staff member (fraud), attacker with a stolen session | Tampering, unauthorised refunds/voids, deleted evidence | Immutable records, audit log, permission matrix | Permission matrix test over every route (S4); audit coverage check |
| Accounts and sessions | Credential stuffing, phishing, shared counter devices | Account takeover, session theft, enumeration | Rate limits, HttpOnly cookies, sliding sessions | 2FA, session list, sign out everywhere, enumeration check (§1.4, S1) |
| Public pages (status, quote approval, unsubscribe) | Anyone with or guessing a link | Token guessing, scraping, lockout, XSS | 128-bit tokens, hashed lookup, nonce CSP, per-IP/token limits | Re-verify (S5) |
| File uploads (photos, logo, CSV imports) | Malicious user | Malware/polyglots, SVG XSS, decompression bombs, oversized files, CSV formula injection | sharp re-encode, size caps, MIME checks, CSV escaping | S6 |
| Webhooks (Stripe, Twilio, Resend) | Forged callers | Fake "paid", fake delivery receipts, replay | Signature + timestamp checks, event-id dedup | S7 |
| Infrastructure accounts (GitHub, Vercel, Neon, Redis, Stripe, Resend, Sentry, PostHog, domain) | Phishing a team member | Full compromise, secret theft | — | **2FA on every account** (PO item P13), least-privilege members, secret inventory (S10) |
| Availability | Abuse, traffic spikes, our own bugs | Outage during shop hours | Rate limits, health endpoint | Load test (§2), uptime check, restore drill (§6) |

### 1.2 Stories

**S1. As an owner, I want the sign-in and session handling checked, so that nobody can take over my account.**
1. Given the review checklist (`docs/security/review-sprint7.md`, written by the code-reviewer and QA), When the review runs, Then it records pass/fail with evidence for each item:
   - session cookie flags: `HttpOnly`, `Secure` in production, `SameSite=Lax`, `__Secure-` prefix, no session id in URLs or logs;
   - CSRF: every non-GET API route requires the trusted `Origin` (Better Auth origin check plus the API's own check for non-auth routes) and a JSON or multipart content type; a cross-site form post is refused (test);
   - **account enumeration:** sign-up, sign-in and forgot password give the same response and similar timing for existing and unknown emails;
   - password rules: minimum 8 (today) becomes **minimum 10** plus a check against a bundled list of the 10,000 most common passwords (`400 PASSWORD_TOO_WEAK` "Choose a less common password."); existing passwords keep working until changed (G4);
   - password change and password reset **revoke every other session** of that user (test);
   - sign-in throttling per IP and per email on Redis, and that it survives two API instances (test with two processes).
2. Given a critical or high finding, Then it is fixed in this sprint and gets a regression test; medium findings are fixed or ticketed in `docs/BACKLOG.md` with a reason; the go/no-go (§8) needs zero open critical/high.

**S2. As an owner, I want proof that another shop can never see my data, so that I can trust RepairOS with my customers.**
1. Given the generated route manifest of every shop-scoped API route with an id parameter, When the **cross-tenant probe** test runs as shop A's owner with ids that belong to shop B, Then every request answers **404** (never 403, 200 or 500) and shop B's rows are unchanged.
2. The probe covers list filters with foreign ids (empty result, as Sprint 6 §8.3), CSV exports, print data, photo links signed for shop B, and the `X-Shop-Id` mismatch (409).
3. A new route without a probe entry fails the test (manifest-driven, like the Sprint 6 read-only route test).

**S3. As the product, I want RLS proven on every tenant table, so that a coding mistake can't leak data.**
1. Given the database after migrations, When the RLS catalogue test runs, Then every table with a `shopId` column has RLS **enabled and forced**, at least one policy using the shop context, and the app role `repairos_app` is not `BYPASSRLS` or a table owner.
2. Every `SECURITY DEFINER` function sets `search_path` explicitly and is listed in an allow-list with the reason; a new one fails the test until listed.
3. A platform table (no `shopId`) must be in an explicit allow-list (users, sessions, webhook events, pilot codes, early-access requests, …).

**S4. As an owner, I want every permission enforced on the server, so that hiding a button is never the only protection.**
1. Given the fixed role matrix, When the generated permission test calls every route as each role, Then a role without the route's key gets `403 FORBIDDEN`, for every route (not a sample).
2. Read-only routes and allow-list from Sprint 6 stay pinned.
3. BUG-S6-04 follow-up: `POST /api/billing/checkout` is refused server-side for a COMPLIMENTARY shop with no end date or more than 14 days left (`409 SUBSCRIPTION_NOT_NEEDED`), not only hidden in the UI.

**S5. Public pages re-check.** Token entropy, uniform 404 for wrong/expired/revoked tokens, limits per IP and per token on Redis, nonce CSP, `no-store`, `noindex`, no third-party scripts (no Sentry browser SDK, no PostHog, no video embeds on `/s/*` and `/u/*`). The quote decision in read-only stays allowed (Sprint 6 QA O3 is **confirmed intended**, G9).

**S6. As an owner, I want uploads to be safe, so that a file can't attack my staff or customers.**
1. Photos: content sniffed by magic bytes, re-encoded by sharp, **all metadata stripped incl. EXIF GPS** (test with a geotagged JPEG), pixel limit set (`limitInputPixels`) against decompression bombs, 4 MB cap.
2. **Logo:** if SVG is accepted today, it is either rasterised server-side or refused; an SVG with `<script>` never reaches a browser as `image/svg+xml` from our origin (test).
3. CSV imports: 4 MB, row caps (§3), UTF-8 check, formula escaping on every CSV the app produces (error files, exports).
4. Served files carry `Content-Disposition` and `X-Content-Type-Options: nosniff`.

**S7. Webhooks re-check.** Stripe, Twilio, Resend: signature over the raw body, timestamp tolerance, constant-time compare, event-id dedup, per-IP limit, no body in logs; a forged or replayed event is refused (tests exist; the review confirms they run against the production build).

**S8. As the product, I want strict security headers on every page, so that injected content can't run.**
1. **Every** response from the web app gets: `Strict-Transport-Security: max-age=31536000; includeSubDomains` (production only), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` (public token pages keep `no-referrer`), `X-Frame-Options: DENY` plus `frame-ancestors 'none'`, `Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=()`.
2. **CSP for the app and marketing pages** (today only `/s/*` and `/u/*` have one): a nonce-based policy from `proxy.ts` (`script-src 'nonce-…' 'strict-dynamic'`, `object-src 'none'`, `base-uri 'none'`, `connect-src 'self'` plus the Sentry and PostHog hosts when configured, `img-src 'self' blob: data:`, `frame-src https://www.youtube-nocookie.com` only on `/help/*`).
3. Rollout (G6): **Report-Only** from the first deploy of this sprint with reports sent to Sentry; **enforced** once staging shows no unexplained violations for 3 days, and in any case before the first pilot signs in. The go/no-go checks it is enforced.
4. Print pages keep working (QA: every print document in Chrome, Safari, Edge with the enforced CSP).

**S9. As the product, I want known-vulnerable dependencies and leaked secrets caught automatically.**
1. CI runs `pnpm audit --prod --audit-level=high`; a high or critical advisory fails the build unless it is in `security/audit-allowlist.json` with a reason and an **expiry date** (max 30 days); an expired entry fails the build.
2. **Renovate** (or Dependabot, whichever needs no paid plan: Dependabot, G7) opens weekly grouped update PRs; security updates daily.
3. **gitleaks** runs in CI on every push, and once over the full git history this sprint; any real finding means **rotating** that secret (not only deleting it from history).
4. A licence check flags copyleft licences (GPL/AGPL) in production dependencies for the tech lead.

**S10. As the tech lead, I want a secrets inventory and rotation runbook, so that a leak is a one-hour fix.**
1. `docs/security/secrets.md` lists every secret (name, where it lives, who can read it, what breaks when it changes, how to rotate). No values.
2. Rotation tested on staging for `BETTER_AUTH_SECRET` (everyone signed out, expected), `INTERNAL_SSR_SECRET`, `STORAGE_SIGNING_SECRET`, `CRON_SECRET`, webhook secrets.
3. `FIELD_ENCRYPTION_KEY` **can't be rotated** today (passcodes and link tokens would be unreadable). Documented as a known limit; key versioning is a backlog item (G8).
4. Production secrets are generated fresh (never copied from staging) and the production `.env` never leaves Vercel's env screen.

**S11. As the tech lead, I want rate limits shared across instances everywhere, so that limits hold on Vercel.**
1. Every limiter still in process memory moves to the Redis store (`rate-limit-store.ts`): **shop creation 5/hour** (`config.ts` says "in-memory, per process"), invite sends 20/day/shop, and any other found by grepping for in-memory stores. Fail-open with the `ALERT rate-limit-fail-open` line as today.
2. Test with two API processes sharing Redis: the 6th shop creation in an hour is `429` whichever process serves it.
3. Close the BACKLOG item "Shared store for rate limits" (if Sprint 6 P6.2 already moved the auth limits, this finishes the rest).

### 1.3 Edge cases (security)
- A CSP violation appears only in Safari for an Astryx component using inline styles: `style-src` allows `'unsafe-inline'` for styles only (styles can't run script); scripts stay nonce-only.
- A pilot's browser extension injects scripts and floods CSP reports: reports are sampled (10 %) and grouped by directive and blocked host in Sentry.
- `pnpm audit` flags a dev-only package: `--prod` ignores it; dev advisories are reviewed weekly, not blocking.
- A cross-tenant probe finds a route answering 403 instead of 404 for a foreign id: it's a finding (it confirms the id exists), fixed to 404.
- A tenant table added later without RLS: the catalogue test fails in CI.

### 1.4 Account security features for pilots

**AS1. As an owner, I want two-step verification, so that a stolen password isn't enough to get into my shop.**
1. Given my profile, When I open **Profile → Security → Two-step verification → Turn on**, Then I confirm my password, scan a QR code (TOTP, any authenticator app) or copy the setup key, enter a 6-digit code, and get **10 single-use backup codes** to copy, download or print (shown once).
2. Given 2FA is on, When I sign in with the right password, Then I'm asked for a 6-digit code or a backup code; 5 wrong codes in 15 minutes lock the 2FA step for 15 minutes (Redis, per user) and the attempt is audited `auth.2fa_failed` (platform audit, no code values).
3. "**Trust this device for 30 days**" is offered and **off by default** (shared counter tablets, G3).
4. Turning 2FA off needs the password and a current code. Regenerating backup codes invalidates the old set.
5. **Owners are prompted, not forced:** a dismissible banner on the dashboard for every owner without 2FA ("Protect your shop: turn on two-step verification"), shown again 14 days after dismissal; the Getting started checklist gets the item "Turn on two-step verification" (owner). Other roles see the option in Profile, no banner (G2).
6. Implementation uses Better Auth's `twoFactor` plugin (TOTP + backup codes, secrets encrypted at rest); no SMS 2FA (SIM-swap risk, cost) (G2).
7. **Lost phone and lost backup codes:** support resets 2FA via CLI `pnpm auth:reset-2fa --email … --note …` after an identity check described in the support runbook (the shop's other owner confirms, or a reply from the account email plus the shop's billing details). It signs out all sessions and emails the user.

**AS2. As any user, I want to see where I'm signed in and sign out other devices, so that a lost tablet or an ex-colleague's browser can't stay signed in.**
1. **Profile → Security → Sessions** lists my active sessions: browser and OS (from the user agent), IP address, "This device" badge, created, last active.
2. **Sign out** on one row revokes that session; **Sign out of all other sessions** revokes all but the current one; both need password re-entry if the current session is older than 1 hour (Better Auth fresh-session rule).
3. Audits `auth.session_revoked` / `auth.sessions_revoked_all` (platform audit, user id, count).
4. A revoked session's next API call answers 401 and the browser lands on sign-in with "You were signed out."
5. Password change/reset revokes all other sessions automatically (S1).

**AS3. As an owner, I want to know when my account's security changes, so that I notice an attack.**
1. Emails to the user (Resend; staging outbox) on: 2FA turned on, 2FA turned off, backup codes regenerated, password changed, 2FA reset by support. Each says "If this wasn't you, reset your password and contact support."
2. No email for ordinary sign-ins (too noisy for shared devices; new-device alerts are deferred).

**AS4. Email verification before money and people.**
1. Sign-up sends a verification email (Better Auth). An unverified owner can use the trial fully, but **Subscribe** and **Invite staff** are blocked with "Verify your email first" + Resend link (`403 EMAIL_NOT_VERIFIED`) (G5).
2. Users who joined through an invite are already verified (Sprint 1).
3. Existing staging accounts are treated as verified by the migration (no lock-out).

Edge cases (account security):
- **Shared counter device with several staff:** each person signs in with their own account; "trust this device" is off by default so a shared device doesn't skip 2FA for everyone. Fast user switching stays out of scope (Sprint 1).
- **Clock skew on the phone:** TOTP accepts ±1 time step (30 s).
- **Owner is the only owner and loses 2FA:** support reset (AS1.7); the shop keeps running for other staff meanwhile.
- **User in two shops:** 2FA and sessions are per user, not per shop.
- **Session list shows a Vercel IP instead of the user's:** IP comes from the same client-IP rule as rate limits (`TRUST_PROXY`); QA checks it on staging.

### 1.5 Data (security)
- Better Auth `twoFactor` table (platform: `userId`, encrypted `secret`, hashed `backupCodes`), `user.twoFactorEnabled`; session rows already hold `ipAddress`, `userAgent`.
- `user.twoFactorPromptDismissedAt?`.
- No new tenant table.

---

## 2. Load and performance test

**Decision (G10): k6.** Scenarios with weighted user journeys, arrival-rate executors, per-endpoint thresholds as pass/fail, and it runs as a Docker image (`grafana/k6`) with no Node dependencies in the repo. autocannon is good for one endpoint at a time but has no scenarios or thresholds.

### 2.1 Targets

Sizing assumption for **100 shops** (10× the pilots): a busy shop has 3 people using the app at once at peak; each active user makes about one API request every 2 seconds (page loads, list refreshes, polling). 100 shops × 3 = 300 active users ≈ **150 requests/second** at peak. The public status page gets bursts when notifications go out.

| Profile | Load | Duration |
|---|---|---|
| **Baseline** | 50 req/s mixed | 15 min |
| **Peak** | 150 req/s mixed | 15 min |
| **Spike** | 300 req/s mixed | 2 min, then back to 50 |
| **Public burst** | 100 req/s on `/s/[token]` across 2,000 tokens, on top of baseline | 5 min |
| **Soak** | 30 req/s mixed | 60 min |

### 2.2 Scenarios (weights within the mix)
1. **Front desk (40 %):** global search (customer by phone, ticket number), open customer, **check in a device** (new or returning customer, Idempotency-Key), ticket list with filters, print data for the intake receipt.
2. **Technician (25 %):** queue, open ticket, change status, add a part line (stock movement), add a note.
3. **Checkout (15 %):** POS cart with a ticket and a retail item, split payment (cash + card), invoice print data; 1 in 20 refunds a line.
4. **Owner/manager (15 %):** dashboard, a 31-day report, one 366-day report per minute per shop at most, a CSV export (≤ 10,000 rows).
5. **Background (5 %):** status changes that plan notifications, so the notification queue and outbox provider run; one 5,000-row customer import per 10 minutes somewhere.

### 2.3 Pass criteria (Peak profile unless said otherwise)
| Measure | Pass |
|---|---|
| p95 latency: list, detail, search, dashboard, status change | **< 300 ms** (PRODUCT.md) |
| p95 latency: check-in, checkout | **< 400 ms** |
| p95 latency: 31-day report | < 300 ms; 366-day < 1,000 ms (Sprint 6 §8.1) |
| Public status page p95 (Public burst) | < 200 ms |
| Error rate (5xx and timeouts) | **< 0.1 %**; 429s only where the scenario deliberately exceeds a limit |
| Deadlock / serialisation retries (40P01/40001) | < 0.1 % of writes; zero 409s caused by retries giving up |
| DB connections | never at the pool limit; no "too many connections" |
| Notification queue | every planned message sent (outbox) within 2 min of its due time |
| Spike | no 5xx after the spike ends; p95 back under target within 1 min |
| Soak | API memory flat (±10 %) over the hour; no growing queue lag |
| Correctness after the run | stock ledger integrity check (Sprint 4 `stockIntegrityCheck`) clean; every invoice's payments add up; no duplicate tickets per Idempotency-Key |

If Peak fails, the report states the highest rate that passes; **the go/no-go needs Baseline to pass with ≥ 3× headroom over measured pilot traffic** (G11).

### 2.4 Where it runs (G12)
1. **Locally / on a dev machine against Docker:** `docker compose --profile loadtest up` starts Postgres 16 and Redis with CPU/memory limits close to the planned production database size (P5), **two** API processes built for production (so shared Redis limits are exercised), the worker, and the web app for the public page. `pnpm loadtest:seed --shops 100` creates 100 shops (10 large-seed-sized, 90 small), users with known passwords, and status tokens. Auth and shop-creation limits are raised only in this profile's env file; one separate scenario checks that limits still trigger 429 at their real values.
2. Scripts live in `loadtest/` (k6 JavaScript/TypeScript), with `loadtest/README.md` and a results template `docs/qa/sprint7-load.md` (numbers, machine, commit, graphs exported as PNG).
3. **CI:** a manual `workflow_dispatch` job runs Baseline only (GitHub runners are too small for Peak); not on every push.
4. **Never against staging or production databases by default.** The k6 scripts refuse to run unless `LOADTEST_TARGET` is `localhost`/a Docker host, or `LOADTEST_I_KNOW=staging-smoke` is set. A **staging smoke** (≤ 5 req/s for 5 minutes, only load-test shops created for it and deleted afterwards) is allowed once, with the tech lead present, to measure Vercel cold starts and Neon latency that Docker can't show. Free-plan quotas on staging must not be exceeded (check first).
5. Local numbers don't prove Vercel: the report lists cold-start p95 from the staging smoke separately and notes the production plan's function concurrency.

### 2.5 Stories
**LT1. As the tech lead, I want a repeatable load test with pass/fail thresholds, so that we know the app holds 100 shops before 10 pilots rely on it.** ACs = §2.1–2.4; thresholds are encoded in k6 so a run exits non-zero on failure.

**LT2. As the tech lead, I want every finding fixed or explained.** Any endpoint over target gets an index, query rewrite or caching fix, or a written reason in `docs/qa/sprint7-load.md`; the slow-query log (Sprint 6) is reviewed after each run.

Edge cases (load): Neon pooled connections behave differently from local Postgres (PgBouncer transaction mode) — the loadtest profile runs PgBouncer in transaction mode too; idempotent check-in repeats under load return the same ticket; a soak run crossing midnight UTC must not double-send the low-stock digest.

---

## 3. Data import help

**What exists:** services/price list import (Sprint 3), product import with stock and cost (Sprint 4). **What's missing:** customers (PRODUCT.md §5.1 lists it) and the repairs that are physically in the shop on switch-over day.

**Decisions:** customers + their devices in **one file** (G13); **open tickets** in a second file, **no closed history, no money, no stock history** (G15); existing customers are **never overwritten** (G14); commit runs as a **background job** in chunks (G16); **undo** within 7 days under clear conditions (G17).

### 3.1 Customer and device import

**IM3. As an owner switching from RepairDesk, another tool or a spreadsheet, I want to import my customers and their devices, so that front desk finds returning customers on day one.**
1. Given `data.import`, **Customers → Import** opens the shared wizard (kind = `customers`): **Upload → Match columns → Dry run → Import → Done**.
2. **Template** download (`repairos-customers-template.csv`) with example rows for the shop's country. Columns: `first_name, last_name, company, phone, phone_2, email, address_line1, address_line2, city, region, postcode, country, notes, marketing_consent, marketing_consent_date, external_id, device_type, device_brand, device_model, imei, serial, device_color, device_notes`.
3. One row = one customer, optionally with one device. **More devices for the same customer = more rows** with the same `external_id` or phone (the customer columns may be blank on the extra rows).
4. **Upload:** UTF-8 / UTF-8 BOM (Windows-1252 detected and converted with a warning), comma or semicolon, RFC 4180, **≤ 4 MB** (Vercel body limit), **≤ 20,000 data rows**; bigger files are split ("This file has 34,000 rows. Split it into files of up to 20,000.").
5. **Match columns:** auto-matching by header synonyms in contracts, incl. the customer export headers of **RepairDesk, RepairShopr, Square, Shopify POS, Lightspeed** where public, and generic ones ("Mobile", "Cell", "Tel" → phone; "Full name" → split on the last space with a warning; "Zip" → postcode). Each file column shows 3 sample values and can be set to **Ignore**. At least a name (first, last, company or full name) **or** a phone must be matched.
6. **When a customer already exists:** **Skip the row** (default) or **Fill in empty fields only** ("Updates are not undone"). There is **no overwrite** option (G14).
7. **Dry run** (nothing written; this is the Check step) shows counts and per-row outcomes: **Create customer**, **Add device to existing customer**, **Fill empty fields**, **Skip (exists)**, **Merge with row 12** (same customer twice in the file), **Error** with per-cell messages; plus non-blocking **warnings**. **Download dry-run result (CSV)** lists every row with its outcome.
8. **Import {n} rows** starts the import; the page shows progress ("4,000 of 12,400") and can be left; **Done** shows created / devices added / filled / skipped / errors with the error CSV, and the batch appears in **Settings → Imports** (history).
9. Audit `customers.imported` (batch id, counts; no personal data). No customer messages are sent by an import, ever.

Matching and validation rules:
- **Phone:** parsed with `libphonenumber-js` using the shop's country as default region, stored E.164; invalid → Error "phone isn't a valid number for {country}" unless another identifier (email) exists, then Warning and phone left empty. PK local `03xx…` numbers become `+92…`.
- **Existing customer match:** phone (E.164, either phone column) first, then email (case-insensitive, trimmed). **Name alone never matches** (two "John Smith"s are normal); a name equal to an existing customer with no phone/email match creates a new customer with the warning "possible duplicate of {customer}".
- **In-file duplicates:** rows with the same `external_id`, phone or email are one customer; conflicting names → Warning, the first row's values win.
- **Email:** syntax check; invalid → Warning, left empty.
- **`marketing_consent`:** only `yes`/`true`/`1` counts as consent; anything else = not consented. Imported consent is stored with source **"Imported"** and the given date (or the import date), so the customer page shows "Consent imported from previous system on …". The Match step tells UK shops: "Only import consent you can prove you collected." (G18)
- **Device:** `device_type` mapped to the shop's device types (phone, tablet, laptop, desktop, console, watch, other; unknown → `other` with a warning); brand/model free text (matched to the catalogue models when an exact name match exists).
- **IMEI:** digits only after stripping spaces/dashes; 15 digits with a valid Luhn check digit; wrong length → Error; Luhn fails → Warning ("check digit doesn't match: kept as typed"). Excel scientific notation (`3.52E+14`) → Error "Excel shortened this number: format the column as text". An IMEI already on another customer's device → Warning (devices change hands), the device is still created.
- **Missing IMEI and serial:** allowed (a device with brand + model only); a row with device columns but no type, brand or model → the device part is skipped with a warning.
- **Passcode columns** (detected by header: passcode, PIN, pattern, password): always **ignored**, the Match step says "Passcodes aren't imported. Ask the customer at the counter." (They are plaintext in the file; Sprint 2 stores them encrypted only from the intake form.)
- Text cells are trimmed and limited to the Sprint 2 field lengths (longer → Error); CSV formula characters are stored as text and escaped in every export.

### 3.2 Open ticket import

**IM4. As an owner switching over, I want to import the repairs currently in my shop, so that I can find, update and check out those devices in RepairOS.**
1. Given `data.import`, **Tickets → Import open repairs** (behind feature flag `import.openTickets`, on for pilots) opens the wizard (kind = `tickets`). It works best after the customer import; customers it can't match are created from the row.
2. **Template** columns: `external_ref` (old ticket number, **required**), `checked_in_at`, `due_at`, `status`, `customer_external_id`, `customer_name`, `customer_phone`, `customer_email`, `device_type`, `device_brand`, `device_model`, `imei`, `serial`, `problem` (**required**), `accessories`, `condition_notes`, `internal_note`, `assigned_to_email`, `estimate`, `deposit_paid`, `priority`.
3. Limits: ≤ 4 MB, **≤ 2,000 rows** (a shop has dozens to a few hundred open repairs).
4. **Match columns** adds a **status mapping** step: every distinct value of `status` in the file is mapped to one of the shop's statuses in an **OPEN, WAITING or READY** category. Values like "Completed", "Picked up", "Cancelled" can only be mapped to **Skip row** ("Only repairs still in the shop are imported").
5. Each ticket gets a **new RepairOS ticket number** (the normal gapless counter) and keeps the old number as **`externalRef`**, shown on the ticket ("Previous system: #4512") and **searchable** in global search.
6. `checked_in_at` (if given) is kept as the ticket's original check-in time so "in shop for 12 days" and due dates are true; imported tickets are **left out of turnaround, technician medians and "Checked in" counts** in reports, and each report's definition line says so (G15).
7. `estimate` (amount in major units) becomes **one custom service line** "Estimate from previous system" at that price, using the shop's default services tax class (Warning shown: "check tax on imported estimates"); it can be edited like any line. No parts are deducted from stock.
8. `deposit_paid` is **not** recorded as a payment (money records must be real events, G15). It becomes a pinned internal note and a ticket badge **"Deposit paid in previous system: $20.00"**; at checkout front desk records it as a tender with the payment method **"Paid before RepairOS"** (an Other method the import creates, switched on, can be switched off later). The help article explains this.
9. `assigned_to_email` matches an active member; no match → unassigned with a warning.
10. **No notifications:** importing writes a timeline event "Imported from previous system (#4512)" and **no** `status_changed` event, so no SMS/email goes out. The next real status change notifies as usual.
11. **No passcodes, photos or signatures** are imported (passcode columns ignored as in §3.1). The ticket shows "Intake checklist and signature: not recorded (imported)".
12. Audit `tickets.imported` (batch id, counts).

### 3.3 Dry run, background commit and undo
1. **Dry run first, always:** the Import button exists only after a dry run of the same file and mapping in the last 30 minutes (preview stored in Redis as today, `IMPORT_PREVIEW_EXPIRED` after).
2. **Commit as a background job** (G16): the API creates an **`ImportBatch`** row (status `QUEUED`), returns `202`, and a job (`repairos-import` Vercel Queue on staging/production, BullMQ locally) applies rows in **chunks of 500**, each chunk one transaction, each row with a stable `rowKey` unique per batch so a retried chunk can't create duplicates. Status: `QUEUED → RUNNING → COMPLETED | COMPLETED_WITH_ERRORS | FAILED`. A `FAILED` batch can be **resumed** (continues from the last committed chunk).
3. Ticket chunks take the ticket counter lock in the usual lock order (customer → ticket → device → counter, Sprint 2).
4. Only **one running import per shop** (`409 IMPORT_IN_PROGRESS`).
5. **Undo (G17):** **Settings → Imports → Undo import** is available for **7 days** after completion, to `data.import`, when:
   - none of the batch's customers, devices or tickets were changed after import, or got new tickets, invoices, payments, messages, notes, photos or status changes;
   - for ticket batches, no ticket was numbered after the batch (otherwise deleting them would leave gaps in the gapless sequence).
   The dialog lists what blocks undo ("12 customers have been used since: ..."). Undo **hard-deletes** everything the batch created (in one background job, chunked), resets the ticket counter for ticket batches, writes `import.undone`, and does **not** revert "fill empty fields" updates (said in the dialog). After 7 days or once blocked, the records stay; the owner can archive or erase customers one by one as today.
6. Read-only shops can't import (`402 SHOP_READ_ONLY`); undo is also blocked in read-only.
7. Every new tenant record created by an import has `importBatchId` (customers, devices, tickets, ticket items, notes).

### 3.4 Support-assisted import
**IM5. As an owner whose old tool exports something messy, I want help getting my data in, so that switching doesn't cost me a weekend.**
1. The import page and the help article offer **"Need help? Send us your export"**, which opens the Contact support form (§4.4) with the topic "Import help" pre-selected and a checklist of what to export from RepairDesk / RepairShopr / spreadsheet.
2. **Support never imports into a shop's account itself** (G18). Support (tech lead during the beta) converts the export offline into the RepairOS template format, then sends it back; the **owner** runs the dry run and import, so the shop sees and approves every row.
3. Files arrive as attachments to the support inbox, not through the app (no file attachments in the support form in the MVP). The support runbook says: work on an encrypted disk, delete the files and the converted copies within **30 days** or when the import is done, whichever is first, and never paste customer data into third-party tools. Whether our DPA covers this processing is a legal item (P10).
4. When a pilot's export format repeats, its headers are added to the synonym list in contracts (a 10-minute PR), so the next shop's file maps automatically.
5. Support CLI `pnpm import:convert --from repairdesk|repairshopr --in … --out …` (optional, cut item 4): a local converter for the two most common formats, built only once pilots provide sample exports.

### 3.5 Edge cases (import)
- **Duplicate customer** in the file and in the shop: in-file rows merge; an existing match skips (or fills empty fields); name-only lookalikes are created with a warning.
- **Missing IMEI:** allowed; device created with brand/model only.
- **Two phone formats for the same person** (`07700 900123`, `+44 7700 900123`): both normalise to the same E.164 and merge.
- **Phone for another country** (a UK shop with a US customer): accepted when the number has a `+` prefix and is valid.
- **Excel date formats** for `checked_in_at` / `due_at`: accepted `YYYY-MM-DD`, `YYYY-MM-DD HH:mm`, and the shop's locale order (`MM/DD/YYYY` US, `DD/MM/YYYY` UK/PK); ambiguous values in the other order are Errors, never guessed. Times without a zone are shop-local.
- **Future check-in date** → Error; **due date in the past** → kept, ticket shows as overdue (warning in the dry run).
- **PKR amounts with decimals** in `estimate` → rounded half-up to whole rupees with a warning (Sprint 4 rule).
- **Same `external_ref` twice** in the file → both rows Error; already imported in an earlier batch → Skip "already imported (T-1042)".
- **Staff member deactivated** mid-import: rows assigned to them become unassigned with a warning.
- **Seat limit, SMS allowance:** imports send nothing and add no users, so neither applies.
- **Import while front desk is checking in:** the counter lock serialises numbering; front desk's check-in waits at most one chunk.
- **Import then the shop's trial ends:** the import already running completes (the switch happens between requests, F20); undo is blocked until the shop subscribes.
- **Customer later erased (GDPR):** erase works as usual; the batch keeps only counts, so nothing personal remains.
- **Refund after stock used / stock history:** not affected; imports create no stock movements.

### 3.6 Data (import)
- **ImportBatch** (new tenant table): `id`, `shopId`, `kind` (`CUSTOMERS | TICKETS`; product/service imports keep their own audit), `status`, `fileName` (no content), `rowCount`, `createdCount`, `updatedCount`, `skippedCount`, `errorCount`, `progressRows`, `mapping` (JSON, column → field), `existingMode` (`SKIP | FILL_EMPTY`), `createdByUserId`, `createdAt`, `completedAt?`, `undoneAt?`, `undoneByUserId?`, `ticketNumberFrom?`, `ticketNumberTo?`, `version`. Isolation test.
- **ImportBatchRow** (new tenant table, kept 7 days then purged by the daily job): `batchId`, `shopId`, `rowKey` (unique per batch), `outcome`, `entityIds` (JSON). Isolation test. No raw row data is kept after commit (personal data stays only in the real tables).
- Columns: `customers.importBatchId?`, `customers.externalId?` (unique per shop when set), `customers.consentSource` gains `IMPORTED`; `devices.importBatchId?`; `tickets.importBatchId?`, `tickets.externalRef?` (unique per shop when set; trigram index for search), `tickets.originalCheckedInAt?`; `ticket_items.importBatchId?`; `ticket_notes.importBatchId?`.
- Error codes: `CSV_INVALID`, `IMPORT_PREVIEW_EXPIRED`, `IMPORT_MAPPING_INVALID`, `IMPORT_TOO_LARGE`, `IMPORT_IN_PROGRESS`, `IMPORT_UNDO_BLOCKED` (with reasons), `IMPORT_UNDO_EXPIRED`, `STALE_RECORD`.

### 3.7 API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/imports/:kind/template.csv` | Template (kind = customers, tickets) | `data.import` |
| `POST /api/imports/:kind/preview` (multipart; optional `mapping`, `existingMode`, `statusMapping`) | Parse, auto-map, dry run | `data.import` |
| `GET /api/imports/previews/:previewId/result.csv` | Dry-run result file | `data.import` |
| `POST /api/imports/previews/:previewId/commit` (Idempotency-Key) | Start the batch → 202 `{ batchId }` | `data.import` |
| `GET /api/imports` · `GET /api/imports/:batchId` | History, progress | `data.import` |
| `GET /api/imports/:batchId/errors.csv` | Error rows | `data.import` |
| `POST /api/imports/:batchId/resume` · `POST /api/imports/:batchId/undo` | Resume a failed batch / undo | `data.import` |

---

## 4. Help center and onboarding

**Decision (G19): the help center lives in the same Next.js app** as a public, statically generated `/help` section built from **markdown files in the repo** (`apps/web/content/help/<slug>.md`). No separate docs site, no CMS: one deploy, one design system, articles reviewed in PRs, readable signed out (prospects, staff who can't sign in).

### 4.1 Help center
**HC1. As a front desk user, I want to look up how to do something, so that I don't have to ask the owner.**
1. `/help` lists articles grouped by area (Getting started, Tickets, Customers, Notifications, Printing & hardware, Inventory, Sales & register, Reports, Billing, Account & security, Importing data), with a search box (client-side index generated at build time; no external search service).
2. An article page shows: title, summary, a **video slot** (§4.3), the body, "Was this helpful? Yes / No" (counted as a PostHog event when analytics is on; no free text), related articles, and "Still stuck? Contact support" (signed in) or "Email support" (signed out).
3. **Frontmatter** per article: `title`, `summary`, `area`, `roles` (who it's for), `markets` (all, or US/GB/PK for market-specific steps), `routes` (app routes it explains, for contextual help), `video` (optional), `status` (`draft | published`), `updated`. Drafts are built only on dev/staging.
4. Market-specific content uses small blocks (`:::market GB … :::`) so one article covers US sales tax, UK VAT and PK GST; signed-in users see their shop's market first, signed-out users see all with headings.
5. Screenshots in `apps/web/public/help/` (staging demo data only, no real customer data); every image has alt text; articles pass axe.
6. **Launch articles (written this sprint, analyst drafts, designer edits, PO approves wording, P15):** Getting started in 15 minutes · Set up tax (US / UK / PK) · Build your price list · Invite your team and roles · Check in a device · Statuses and automatic messages · The customer status page and quote approval · Printing receipts and labels (thermal printer setup, **printer offline / prints blank / wrong paper size**) · Barcode scanners · Products, stock and stock takes · Purchase orders · Checkout, split payments and refunds · Opening and closing the register · Reports and CSV export · Trial, subscription and read-only mode · Import customers and devices · Import open repairs (incl. deposits paid before RepairOS) · Import products and services · Customer data requests (GDPR export and erase) · Two-step verification and sessions · Messaging: email, SMS and WhatsApp (incl. "SMS not live yet" for the beta).

**HC2. As a technician, I want help right where I'm stuck, so that I don't have to search.**
1. A **"?"** icon button (Astryx icon button, label "Help for this page") in the page header of every app page that has an article with a matching `routes` entry; it opens the article in a **side panel** (Astryx drawer/sheet) without leaving the page, with "Open in new tab".
2. The top bar **Help** menu: Help center, What's new (§6.2), Keyboard shortcuts, Contact support, Status page (§6.4).
3. The route → article map is generated from frontmatter at build time; a test fails if a `routes` entry names a route that doesn't exist in the route manifest (Sprint 6 P5).

### 4.2 Onboarding checklist improvements
**OB1. As a new owner, I want a clear first-run path, so that I'm ready for real customers on day one.**
1. The Sprint 6 **Getting started** checklist gains items (still derived from data, F36): **Import your customers** (done when a customers batch completed, or skipped), **Import open repairs** (pilot flag), **Print a test receipt and label** (done when a print log exists), **Turn on two-step verification** (AS1.5), **Watch the 3-minute tour** (done when opened).
2. Every item can be **Skipped** individually ("Not needed"); skipped items count as done for progress; stored per shop in `shop_onboarding_skips` (one row per item key) — the only stored state besides "dismissed".
3. Each item has a "How?" link to its help article.
4. **First sign-in welcome** (owner, once per shop): a dialog with the tour video slot and two buttons, "Show me around later" and "Start setup" (→ checklist). Stored on the membership (`welcomeSeenAt`).
5. Order: Shop details & logo → Tax → Price list → Import customers → Products → Invite team → Print test → Open register → First check-in → 2-step verification → Subscribe.

### 4.3 Video slots
**VD1. As the product owner, I want places for onboarding videos that I can fill later without a developer redesigning pages.**
1. An article's or the welcome dialog's `video` frontmatter: `{ provider: 'youtube' | 'none', id?: string, title, durationSec? }`.
2. With `provider: none` (default until P14 is done) the slot shows a neutral placeholder "Video coming soon" with the article text below; it never looks broken.
3. With an id, the slot shows a poster image and a **Play** button; the player (`youtube-nocookie.com` iframe) loads **only after the click** (no third-party request or cookie before consent-by-click, G27), with captions on by default.
4. Filling a slot is a one-line PR; the list of slots and suggested scripts is in §9 (P14).

### 4.4 Contact support
**CS1. As any user, I want to contact support from inside the app, so that I get help without hunting for an email address.**
1. **Help → Contact support** opens a form: topic (Question · Something's broken · Import help · Billing · Feature idea), message (10–5,000 chars), "You can reply to {my email}".
2. The request automatically includes: shop name and id, my role, market, app version (git sha), current page path (no query string, so no tokens), browser, billing state, and the **request id of the last error** the app showed me (Sprint 6 error page), if any. The form shows this list ("We'll include: …") so nothing is hidden.
3. Submitting sends an email to the support inbox (Resend, after commit; `reply-to` = the user; staging: the outbox) and stores a **SupportRequest** row; the user sees "Thanks. We usually reply within one working day." (wording to confirm, P16) and gets a copy by email.
4. Limits: 5 requests per user per hour (`429`); works in **read-only** shops (allow-listed: a read-only shop must be able to ask for help).
5. No attachments in the MVP ("Reply to our email with screenshots").
6. Audit: none (it's not a shop change); the row is visible to support only.

### 4.5 Data (help and onboarding)
- Content files in `apps/web/content/help/*.md`, `apps/web/content/changelog/*.md` (§6.2).
- **SupportRequest** (new tenant table): `id`, `shopId`, `userId`, `topic`, `message`, `context` (JSON as listed), `createdAt`, `emailedAt?`. Isolation test. Purged after 12 months (retention to confirm in P9).
- **ShopOnboardingSkip** (new tenant table): `shopId`, `itemKey`, `skippedByUserId`, `createdAt`; unique (shopId, itemKey). Isolation test.
- `memberships.welcomeSeenAt?`.

### 4.6 Edge cases (help)
- An article references a feature the shop's market doesn't have (SMS bundles in PK): `:::market` blocks hide it; the article says "not available in Pakistan yet" where relevant.
- A contextual "?" exists for a route but the article is a draft in production: the button is hidden.
- The support email fails to send: the row is stored, the user still sees success, the daily job retries unsent rows and logs `ALERT support-email-failed`.
- A signed-out user (can't sign in) needs help: the sign-in page links to `/help` and shows the support email address.

---

## 5. Marketing site and pricing page

**Decision (G23): public pages in the same Next.js app**, in a `(site)` route group, using Astryx and the brand theme. Signed-out visitors to `/` get the marketing home (a rewrite in `proxy.ts` when there is no session cookie; the app's own auth check still decides access), signed-in users get the dashboard as today. One domain avoids cross-domain cookies and CORS. If the product owner later wants `www.` vs `app.` subdomains, a host-based rewrite is a small change.

**Decision (G24): the site ships unlisted.** Until the product owner confirms prices (P1) and legal has reviewed the texts (P8), production serves the site with `noindex`, robots `Disallow: /`, a "Preview: prices and terms not final" ribbon on pricing and legal pages, and no sitemap submission. A build check refuses `SITE_PUBLIC=1` while any legal page has `status: draft` or `PRICES_CONFIRMED` isn't set. Pilots get direct links.

### 5.1 Pages
**MK1. As a shop owner looking for software, I want to understand RepairOS in one page, so that I can decide to try it.**
1. **Home `/`:** the promise (PRODUCT.md §2), three key benefits (fast check-in, automatic customer updates, get paid at the counter), screenshots from the demo shop, the price ("from $50 / store / month" in the visitor's region), **Start free trial** (or **Request early access** during the beta, §6.1), FAQ (5 questions), footer (Features, Pricing, Help, Status, Terms, Privacy, DPA, Cookies, Contact).
2. **Features `/features`:** sections per PRODUCT.md §5 area (tickets, notifications, POS, inventory, reports, staff), each with one screenshot and 3 bullets; market notes (UK VAT inclusive pricing, PK WhatsApp).
3. Copy is drafted by the analyst/designer and **approved by the product owner** before `SITE_PUBLIC` (P15). The product name is a placeholder until P2.

**MK2. As a shop owner, I want to see the price in my currency, so that I know what I'll pay.**
1. **Pricing `/pricing`:** one plan card (Standard) with monthly/annual toggle, what's included (1 location, 5 users, unlimited tickets/customers/inventory, POS, 300 SMS/month, email notifications, reports), extras (extra users, SMS bundles), "14-day free trial, no card required", "+ tax where applicable", and FAQ (trial, read-only after trial, cancel any time, data export).
2. **Region:** a visible **US / UK / Pakistan** switch; the default comes from the visitor's country header on Vercel (`x-vercel-ip-country`: US → US, GB → UK, PK → Pakistan, anything else → US), overridable with `?region=us|uk|pk` (no cookie). Canonical URL is `/pricing`.
3. Prices come from **`PLAN_DISPLAY_PRICES` in contracts** (the same table the Billing page uses), so site and app can't disagree. PK shows the working figure in USD and, if P1 decides a PKR display price, that instead. SMS bundles don't appear for PK (F32); PK shows "WhatsApp updates included".
4. While `PRICES_CONFIRMED` isn't set, a banner reads "Pricing preview: prices may change before launch." (G24).

**MK3. Legal pages.** `/legal/terms`, `/legal/privacy`, `/legal/dpa` (Data Processing Addendum, for shops as controllers of their customers' data), `/legal/subprocessors` (Vercel, Neon, Redis Cloud, Resend, Twilio/Meta, Stripe, Sentry, PostHog, the uptime provider), `/legal/cookies`. Rendered from markdown with `status: draft` and a **red "Draft – under legal review – not in force"** banner on every page while draft. The analyst writes **structure and placeholders only** (headings, what each section must cover, `[LEGAL: …]` markers), not legal text (G25). The sign-up form links Terms and Privacy ("By creating an account you agree to …"); the link stays, the text is replaced after P8.

**MK4. SEO basics.**
1. Per-page `<title>`, meta description, Open Graph/Twitter cards with a static image per page, canonical URLs, `lang="en"` (one English site; only prices change by region).
2. `sitemap.xml` (site + help pages only) and `robots.txt`: app routes (`/tickets`, `/settings`, …), `/s/*`, `/u/*`, `/invite/*`, `/reset-password` are always disallowed; everything is disallowed while `SITE_PUBLIC` is off.
3. JSON-LD `SoftwareApplication` with an `Offer` per region on `/pricing` (only when public).
4. Lighthouse on staging (mobile and desktop): Performance ≥ 90, Accessibility 100, Best practices ≥ 95, SEO ≥ 95; marketing pages are static (no API call), LCP < 2.5 s.
5. axe AA on every site page; works at 375 px (phones) as well as 1024/1440 px (the app itself stays desktop/tablet).

**MK5. Cookie consent (G27).** The site and app set **no non-essential cookies or storage**: auth cookies are strictly necessary; PostHog runs with in-memory persistence and no cookies (§6.3) and **not at all** on marketing and public pages; video embeds load only on click. Therefore **no cookie banner** is shown in the MVP. `/legal/cookies` lists every cookie and storage key. If legal review (P8) or a later tool requires consent, a banner using Astryx components is a cut-ready follow-up, not built now.

### 5.2 Edge cases (site)
- A signed-in user opens `/pricing`: sees the page with "Go to app" instead of "Start free trial".
- A visitor from Pakistan with a VPN sees US prices: the region switch is one click; the Billing page uses the **shop's country** anyway (B0), so nobody is charged by IP.
- `PLAN_DISPLAY_PRICES` changes: site and Billing page change in the same deploy; the startup check against Stripe amounts (Sprint 6) warns on mismatch.
- Old bookmarks to `/` for signed-in users: unchanged (dashboard).
- Search engines indexing staging: staging always sends `noindex` regardless of flags.

---

## 6. Beta operations

### 6.1 Pilot onboarding: invite codes
**Decision (G28): sign-up in production is by pilot code during the beta** (`SIGNUP_MODE=code`); `open` is one env change for public launch (product owner's call, P11). Reasons: 10 shops is a support capacity limit, prices and legal text aren't final, and a code lets us attach the pilot's commercial terms (complimentary period) without manual steps.

**PB1. As a pilot shop owner, I want to sign up with the code I was given, so that my shop is set up with the pilot terms.**
1. With `SIGNUP_MODE=code`, the sign-up page asks for a **pilot code** first (`/sign-up?code=ABCD-1234` pre-fills it from the link we send).
2. A valid code shows "Welcome to the RepairOS pilot" and continues to the normal sign-up and onboarding wizard; an invalid, used-up or expired code → "This code isn't valid. Check the link or contact us." (`400 PILOT_CODE_INVALID`, same message for every reason; rate limit 10/IP/hour).
3. Codes are created by support CLI `pnpm pilot:code --market US|GB|PK --uses 1 --expires 2027-02-28 [--complimentary-days 60] --note "…"`; a code can preset the market (onboarding country) and gives the new shop, on creation, a **COMPLIMENTARY** billing row until the end of the given days, or the normal 14-day trial when none (commercial terms: P6).
4. **Invited staff never need a code** (invites work as Sprint 1).
5. The shop is tagged `pilotCodeId` (support lookups, feature flags §6.5).
6. Without a code, visitors see **Request early access**: name, shop name, email, country, current tool (optional), "How many staff?" → an `EarlyAccessRequest` row and an email to the support inbox; honeypot field + 3/IP/hour; no captcha vendor (G29). The visitor gets "Thanks, we'll be in touch." and no account.
7. With `SIGNUP_MODE=open`, the code step disappears; codes still work as "promo" links for complimentary periods.

### 6.2 Announcements and What's new
**PB2. As any user, I want to know what changed and about planned downtime, so that nothing surprises me at the counter.**
1. **What's new** (Help menu) lists changelog entries from `apps/web/content/changelog/*.md` (date, title, body, `roles`, optional `help` link), newest first; a dot on the Help menu when there are entries newer than my `lastSeenChangelogAt` (stored on the user; opening the panel updates it).
2. **Announcement banner:** an entry with `banner: true`, `startsAt`, `endsAt` and `severity` (`info | warning`) shows a dismissible banner at the top of the app for its audience during that window (e.g. "Planned maintenance Sunday 03:00–03:30 UTC"); dismissal stored per user per announcement (`user_announcement_dismissals`, platform table). Shown in each user's shop timezone.
3. Shipped with a deploy; no admin UI (G30). Urgent announcements are a hotfix PR with only a markdown file.
4. Changelog entries are customer-facing text: the tech lead writes them, PO can veto; the DoD's "Docs or changelog updated" now means this folder for user-visible changes.

### 6.3 Error monitoring and product analytics (privacy-first)
**PB3. As the tech lead, I want every production error reported with context and without personal data, so that I can fix pilot problems before they call.**
1. **Sentry** in the API (NestJS), worker/queue consumers and the web app (server and browser), enabled only when `SENTRY_DSN` is set (no-op otherwise, so dev and tests need no account).
2. **Privacy:** `sendDefaultPii: false`; no request bodies, no cookies, no headers except an allow-list (user agent, request id); URLs, breadcrumbs and messages pass through the same scrubber as the logs (`log-redact.ts`: tokens in `/invite/…`, `/s/…`, `/u/…`, `?token=`); user context = **user id, shop id, role** only (no name or email); **Session Replay off**; browser SDK not loaded on public pages (`/s`, `/u`) or marketing pages. Test: an error thrown with a customer's phone, email and a passcode in the message reaches the Sentry transport without them (mock transport).
3. Every event is tagged with `release` (git sha), `environment` (`staging`/`production`) and `requestId`, so the request id a user sends from the error page finds the event.
4. Alerts (Sentry rules): new issue in production → email to the tech lead; error rate spike; `ALERT …` log lines (rate-limit fail-open, billing webhook unknown shop, report timeout, support email failed) forwarded as Sentry messages.
5. Traces sampled at 10 % in production (0 % on staging unless debugging), within the free quota (P4).
6. Region: **EU data region** recommended (UK/EU personal data could end up in error text despite scrubbing) — the account is a PO item (P4).

**PB4. As the product owner, I want to know whether pilots actually use the core flows, so that we can measure the success metrics.**
1. **PostHog** in the **app only** (not marketing, public or print pages), enabled only when `NEXT_PUBLIC_POSTHOG_KEY` is set and the shop isn't opted out.
2. **Privacy settings:** `autocapture: false`, `capture_pageview` manual with **path templates** (`/tickets/[id]`, never real ids or query strings), `disable_session_recording: true`, `persistence: 'memory'` (no cookie, no localStorage), `ip: false` (no IP stored), EU host; the distinct id is the **user id**, the group is the **shop id**; no names, emails, phones, ticket text or amounts of individual sales.
3. **Events (explicit list in contracts, `ANALYTICS_EVENTS`):** `ticket_created` (`durationMs`, `path: returning|new` — finally wiring the Sprint 2 DoD item), `ticket_status_changed` (category only), `checkout_completed` (tender count, no amounts), `register_closed`, `report_viewed` (key), `report_exported` (key), `import_completed` (kind, row bucket), `invite_sent`, `subscription_started` (interval), `help_article_viewed` (slug), `help_article_helpful` (slug, yes/no), `support_request_sent` (topic), `onboarding_item_done` (key). Anything else is not sent; a unit test checks every `capture()` call uses a listed event and properties.
4. **Shop owner control:** Settings → General → "Share anonymous usage data with RepairOS to improve the product" (default **on** during the pilot, wording and default to confirm in legal review, P8); off means no events for anyone in that shop.
5. Success-metric dashboards (time to create a ticket median, weekly active shops, trial→paid) are set up in PostHog by the tech lead (no code).

### 6.4 Uptime, status page, health
**PB5. As a pilot, I want to know if RepairOS is down, so that I can switch to paper for an hour without guessing.**
1. `GET /api/health` (exists: db) adds `redis: up|down` and `cron: ok|stale` (stale when the daily job hasn't recorded a run for 26 hours) and `version`; still public, no secrets, no shop data, `Cache-Control: no-store`.
2. An external uptime monitor (P4: UptimeRobot / Better Stack free tier, or the PO's choice) checks every 1–5 minutes: `/api/health` (expects `"status":"ok"`), the marketing home, the sign-in page, and one **canary** public status page (`/s/<token>` of a dedicated "RepairOS canary" shop in production). Alerts by email/SMS to the tech lead.
3. The provider's hosted **status page** (e.g. `status.<domain>`) is linked from the Help menu, the help center footer and the sign-in page; the link comes from `NEXT_PUBLIC_STATUS_PAGE_URL` and is hidden when unset.
4. A "**RepairOS is down — what to do**" help article: write tickets on paper with a number, enter them after; the customer status page may be unavailable.

### 6.5 Feature flags for the beta
**Decision (G31): our own minimal flags, not PostHog flags.** Evaluated on the server, tenant-scoped, sent in `/api/me`, working when PostHog is off and without a network call in the request path.

**PB6. As the tech lead, I want to switch beta features on per shop or everywhere, so that a broken feature can be turned off without a deploy.**
1. Flags are declared in contracts (`FEATURE_FLAGS`: key, description, default, owner, `removeBy` date). Initial flags: `import.openTickets` (default off, on for pilots), `help.videos` (on when any video is set), `security.2faPrompt` (on), `site.earlyAccess` (on during beta).
2. Value = environment kill switch (`FLAGS_FORCE_OFF` / `FLAGS_FORCE_ON` env lists; needs a redeploy, for "off everywhere") → else per-shop override (`shop_feature_flags` row; takes effect on the next request, no deploy) → else the declared default.
3. CLI `pnpm flags:set --shop <id>|--all-pilots --flag <key> --on|--off --note …` (audited as system with the note).
4. `GET /api/me` returns the resolved flags; API routes behind a flag answer `404` when off.
5. A CI check fails when a flag is past its `removeBy` date (flags are temporary).

### 6.6 Backups and restore drill
**PB7. As an owner, I want my shop's data to survive a mistake or an outage, so that I never lose a customer's repair record.**
1. **Primary:** the production Neon plan's point-in-time restore (history length depends on the plan, P5; target **≥ 7 days**).
2. **Secondary (independent of Neon):** a nightly encrypted logical backup (`pg_dump -Fc`, encrypted with a key held outside the storage provider) of the production database to a separate storage account/bucket, kept **30 days**; job failure alerts the tech lead. Runs from GitHub Actions on a schedule with secrets in GitHub's encrypted secrets (no new paid service; storage cost: P5).
3. **Files (photos, signatures, logos) in Vercel Blob are not versioned:** a weekly copy to the same backup bucket is a **cut item** (cut item 6); until then the risk is accepted and written down (photos are evidence but not money records).
4. **Restore drill (before the first pilot, then monthly):** restore last night's dump into a new Neon branch/database, run `prisma migrate status`, row counts per table vs production at dump time, the RLS catalogue test, and the staging smoke test (DEPLOY.md §8) against it; restore one shop's data to a point in time (PITR) into a branch and compare. Record date, duration and problems in `docs/ops/restore-drills.md`. Targets: **RPO ≤ 24 h** from dumps (minutes with PITR), **RTO ≤ 4 h**.
5. **Runbook** `docs/ops/runbook.md`: incident steps (who to call, how to roll back a deploy on Vercel, how to restore, how to post to the status page and the announcement banner), and the "restore one shop's accidentally deleted records" procedure (from a branch, by support, with the owner's written request).
6. Redis holds no data we can't lose (rate limits, previews, outbox on staging); documented.

### 6.7 Production environment
**PB8. As the tech lead, I want a production environment separate from staging, so that pilots' real data never mixes with test data.**
1. A production pair of Vercel projects (or custom environment) per DEPLOY.md "Going to production later": `REPAIROS_ENV` unset, `BILLING_PROVIDER=stripe` (P3), Resend live with the sending domain verified (P3), messaging providers explicitly `none` until P3 messaging is done, fresh secrets (S10), Pro plan (P4), production Neon/Redis/Blob in one region.
2. `docs/DEPLOY.md` gets a **Production** section: variables, the hourly cron (§7 BF5), backups, Sentry/PostHog/uptime variables, `SIGNUP_MODE`, `SITE_PUBLIC`, `PRICES_CONFIRMED`, the go/no-go link.
3. Production refuses to start with `DEMO_SEED`, `EMAIL_PROVIDER=disabled`, `BILLING_PROVIDER=fake|none`, `BILLING_ASSUME_PAID`, or a `sk_test_` Stripe key (new) — tests for each.
4. A **canary shop** in production (internal, COMPLIMENTARY) for the uptime check and post-deploy smoke.

### 6.8 Edge cases (operations)
- **Pilot code shared publicly:** codes are single-use by default; multi-use codes have a use limit and expiry; support can revoke (`pilot:code --revoke`).
- **A pilot needs more than 5 users on a complimentary period:** support adjusts with the existing billing scripts (extra seats aren't sold on COMPLIMENTARY; a per-shop seat override via CLI is part of `billing:comp --seats n`, small addition).
- **Sentry quota exhausted** by an error loop: client-side rate limit (`maxBreadcrumbs`, sample rate, `ignoreErrors` for browser extension noise); the app never blocks on Sentry.
- **PostHog down or blocked by an ad blocker:** events are dropped silently; nothing in the app depends on them.
- **Uptime monitor false alarm from a Vercel cold start:** monitor timeout 10 s and 2 consecutive failures before alerting.
- **Backup job runs during the load test:** it only runs against production.
- **Changelog banner in a read-only shop:** still shown (reading is allowed).

---

## 7. Bug fixes and leftovers

**BF1. Create-shop and other in-memory limits** → covered by S11 (Redis store, two-process test). Close the BACKLOG item.

**BF2. FLAG-01 depends on the time of day.** The Sprint 1 real-stack test "Still open" passes only when "now − 15 h" falls on the previous New York day (QA Sprint 6). Fix: the test creates the open time entry relative to a **frozen/shop-local clock** (or computes "14 h + 1 min before now" and asserts the flag rule, not the calendar day). Run with `--repeat-each=20` at two different simulated times. Also fix the known flakes: `audit.test.ts` "no PII" matching `5555` inside generated ids (assert on the seeded phone in full, E.164), Playwright trace-artifact `ENOENT` (retry only for that infra error or disable traces on the flaky specs), and the env-dependent INV-01 / PWD-01 / A11Y-public (the real-stack config sets `NEXT_PUBLIC_DEV_OUTBOX=1` for its web build or skips with a clear reason).

**BF3. Dashboard statement budget: measured 32 vs story 8.** Decision (G34): the story's "≤ 8 statements" target is replaced by the **latency target** (p95 < 300 ms at the Peak profile, §2.3) plus a regression guard. The tiles keep using the report functions (tile and report must agree, F36: worth more than statement count). This sprint reduces the count where it is cheap: auth/session + membership + billing access in **one** statement for every request (also speeds up every other route), and registers + queue badges in one; new guard **≤ 20**, recorded in the test. Update Sprint 6 §P1.5 note and the decision log.

**BF4. Low-stock rule mismatch.** Sprint 4 (C7 + C22, `isLowStock`, list filter, digest, dashboard summary) counts **negative stock as low even without a reorder point** and suggests `max(reorderQty ?? 0, reorderPoint − (onHand + onOrder) + 1, 1)` (`suggestReorderQty`, covered rows start unticked). The Sprint 6 Low stock report (IR2.1, `lowStock` in `stock-cash-report.ts`) needs a reorder point and suggests `reorderQty` else `reorderPoint − onHand − onOrder`. Decision (G35): **one rule and one helper, Sprint 4's**, everywhere: the report includes negative products without a reorder point (in a "Below zero" group), uses `suggestReorderQty` (which lifts stock above the reorder point, so the product stops being low), and shows covered rows as "Covered by open POs" with suggestion 0 in the report and CSV. A shared test asserts list filter = digest = dashboard tile = report count on one fixture. Update Sprint 6 IR2.1.

**BF5. Hourly scheduler for the low-stock digest.** Production on Vercel Pro (P4) gets an hourly cron `/api/cron/hourly` that sends the digest at **08:00 shop time** (shops whose local hour is 8 and that haven't had today's digest); the daily 03:17 UTC catch-up stays as the safety net (and is still the only path on staging/Hobby). Add the Pro-only `*/5` `/api/cron/notify` safety net from DEPLOY.md at the same time. If production isn't on Pro by go/no-go, the daily path stays and the help article says "your low-stock email arrives in the early morning".

**BF6. `BILLING_ASSUME_PAID` removal.** Delete the variable from the staging API project (DEPLOY.md already says so) and redeploy; confirm the startup warning is gone in the logs; then remove the compatibility code (`BILLING_ASSUME_PAID=1` meaning `none` when `BILLING_PROVIDER` is unset) so the variable has no effect anywhere, while production keeps **refusing to start** if it is set. Update ARCHITECTURE.md "SMS allowance" section and `.env.example`.

**BF7. Sprint 6 QA follow-ups:** server-side refusal of checkout for complimentary shops (S4.3); O3 quote approval in read-only confirmed intended (G9; note in the story); O6 members' past-due banner from day 7 vs day 8 — pin "≥ 7 whole days" with a test at exactly 7 days.

**BF8. Backlog items to verify and close (each: confirm shipped with its test, or finish it):**
- Stale-tab "You're now working in {shop}" banner and the two-tab Playwright test (BACKLOG; Sprint 6 P6.1).
- Shared Redis store for auth limits (Sprint 6 P6.2) — S11 finishes the rest.
- TIMESTAMP(3) vs `CURRENT_TIMESTAMP` audit of SQL functions (Sprint 3 review): the security/quality review lists every function checked.
- Pickup-signature mode and tax-mode banner UIs (Sprint 4 API done, "UI: web").
- Brand theme tokens (DECISIONS 2026-11-25: "brand colour and logo applied as theme tokens in Sprint 7") — wired when P2 delivers the name/logo/colour; until then neutral theme.

**BF9. Pilot bug triage.** Bugs reported by pilots during the sprint: severity S1 (data loss, money wrong, can't check in / check out, cross-shop leak) fixed same day with a hotfix; S2 next deploy; S3 backlog. The QA engineer keeps `docs/qa/sprint7.md` with the pilot bug list.

---

## 8. Launch checklist: go / no-go for the 10 pilots

Run by the tech lead with the product owner; every line has evidence (link to test run, doc or screenshot). **Any "no" on a ★ line is a no-go.**

**Security**
- ★ Security review done (`docs/security/review-sprint7.md`); **0 open critical/high** findings.
- ★ Cross-tenant probe, RLS catalogue test, permission matrix test green in CI on the release commit.
- ★ CSP **enforced** on app, site and public pages; headers verified on production.
- ★ `pnpm audit` / gitleaks clean (or allow-listed with expiry); production secrets fresh, inventory complete.
- ★ 2FA on every infrastructure account (GitHub, Vercel, Neon, Redis, Stripe, Resend, Sentry, PostHog, domain registrar, uptime) (P13).
- 2FA and session list available to users; owners prompted.

**Reliability**
- ★ Load test: Baseline passes; Peak result recorded; ≥ 3× headroom over expected pilot traffic.
- ★ Restore drill done within the last 14 days, RTO/RPO met, recorded.
- ★ Nightly backup ran successfully at least 3 nights in a row; failure alert tested.
- ★ Sentry receives errors from web, API and queue consumers in production (test error); scrubbing test green.
- ★ Uptime monitor and status page live; alert reaches the tech lead (test).
- Runbook written; rollback of a deploy rehearsed once on staging.

**Product**
- ★ Production environment up per §6.7; canary shop passes the DEPLOY.md smoke test in production.
- ★ Email sending live (Resend, verified domain, SPF/DKIM/DMARC) (P3).
- ★ Billing decision for pilots in place: pilot codes with complimentary periods (P6), or Stripe live (P3); no pilot can be charged by mistake (`fake`/`none` impossible in production, Subscribe hidden and refused for complimentary shops).
- ★ Customer import and open-ticket import pass QA in US, UK and PK formats incl. undo.
- ★ Help center has the launch articles published (P15 approved); contextual help on the check-in, ticket, POS, register and import pages.
- Sprint 6 QA and Sprint 7 QA: no open S1/S2 bugs.
- Messaging: either SMS/WhatsApp live (P3) or pilots told clearly that customer updates are email + WhatsApp click-to-chat for now (help article, onboarding call).

**Legal and commercial** (product owner)
- ★ Terms and Privacy reviewed by a lawyer and published, or pilots sign a written pilot agreement that covers the same (P8).
- ★ DPA available to pilots (UK GDPR / processor terms) (P8, P10).
- ★ Pilot terms decided (price/complimentary period, length, feedback expectations) (P6).
- PK pilots only: PK price confirmed (P1) and FBR check done with those shops (P7); else PK pilots wait.
- Accountant items (deposits tax point, subscription tax) answered before any pilot **pays** (P9); not needed for complimentary pilots.

**Support**
- ★ Support inbox monitored, reply target agreed (P16); support runbook (2FA reset, import help, restore one shop) written.
- Each pilot gets an onboarding call slot and a feedback check-in after week 1 (PO).

---

## 9. Product-owner checklist (not engineering stories)

| # | Item | Owner | Needed by | Engineering placeholder until done |
|---|---|---|---|---|
| P1 | **Confirm prices**: US $50/$480, UK £40/£384, PK (working $20/$192 USD, or a PKR display price), extra users $5/£4, SMS bundle $15/£12 (BACKLOG, Sprint 6 R1) | Product owner | Before `SITE_PUBLIC` and before any paid pilot; PK before PK pilots | `PLAN_DISPLAY_PRICES` working figures; "Pricing preview" banner; `PRICES_CONFIRMED` unset |
| P2 | **Product name, logo, brand colour** ("RepairOS" is a placeholder, PRODUCT.md) and the **domain** to buy | Product owner | Before `SITE_PUBLIC`; domain before production email | Neutral theme; staging URL |
| P3 | **Accounts that cost money or need registration**: Stripe account for the legal entity (test + live keys, statement descriptor, portal branding, dashboard settings in DEPLOY.md); Resend account + domain DNS; Twilio (US toll-free verification / 10DLC, UK numbers), WhatsApp sender + Meta template approval (lead time weeks) | Product owner (tech lead assists with settings) | Resend before go-live; Stripe before a paid pilot; messaging when ready | `fake` billing on staging; complimentary pilots; outbox/`none` messaging; email + WhatsApp click-to-chat |
| P4 | **Vercel Pro**, Sentry, PostHog, uptime/status-page accounts (free tiers where possible; EU data regions recommended for Sentry and PostHog) | Product owner approves spend; tech lead sets up | Before go-live | SDKs no-op without keys; status link hidden |
| P5 | **Production database plan** (Neon paid plan with ≥ 7-day PITR, compute size) and backup storage bucket | Product owner approves spend | Before go-live | Load-test Docker limits use the proposed size |
| P6 | **Pilot terms**: complimentary length (suggest 60 days), what pilots get after (e.g. launch discount via Stripe promotion code), which 10 shops (suggest 4 US, 4 UK, 2 PK only if P1/P7 done), written pilot agreement | Product owner | Before codes are issued | `pilot:code` CLI supports any length |
| P7 | **FBR Tier-1 check** with PK pilot shops (BACKLOG) | Product owner | Before PK pilots | PK pilots wait if unanswered |
| P8 | **Legal review**: Terms of service, Privacy policy, DPA, subprocessors list, cookie statement (incl. "no banner" decision G27 and the analytics default in PB4.4), subscription terms (auto-renewal, cancellation, unused annual time), invoice wording and refund policy text (Sprint 5), UK/PK specifics | Lawyer, via product owner | Before `SITE_PUBLIC`; pilot agreement may cover pilots earlier | Draft pages with red banner; build refuses `SITE_PUBLIC` while drafts exist |
| P9 | **Data retention** for read-only/cancelled shops and support requests (Sprint 6 Q4); **accountant**: deposits tax point, tax on RepairOS subscriptions / Stripe Tax (Sprint 6 Q3) | Product owner + lawyer + accountant | Before paid launch | No automatic deletion (F33); `STRIPE_AUTOMATIC_TAX` off |
| P10 | **Support handling of customer files** (support-assisted import) covered by the DPA and a short internal policy | Product owner + lawyer | Before offering assisted import | Owners import their own files; support only converts |
| P11 | **Go/no-go sign-off** for pilots, and later the **public launch** decision (`SIGNUP_MODE=open`, `SITE_PUBLIC=1`) | Product owner | End of sprint / later | Code-only sign-up, unlisted site |
| P12 | **External penetration test** (budget, vendor) | Product owner | After pilots, before public launch | Internal review only |
| P13 | **2FA on every infrastructure account** and a list of who has access to production | Product owner + tech lead | Before go-live | — |
| P14 | **Record onboarding videos** (suggested: 3-min product tour; check in a device; checkout and register close; set up tax for your country; import your customers; printer setup). Upload unlisted to YouTube and send the ids | Product owner | Any time; slots show "Video coming soon" | `video.provider: none` |
| P15 | **Approve customer-facing copy**: marketing pages, help articles, changelog style, security emails | Product owner | Before pilots (help) / before `SITE_PUBLIC` (site) | Drafts on staging |
| P16 | **Support inbox address and reply-time promise** ("one working day"?), who answers | Product owner | Before go-live | Support email env var; copy says "We'll reply by email" |

---

## US / UK / PK specifics
| Topic | US | UK | PK |
|---|---|---|---|
| Import phone default region | +1 | +44 | +92 (`03xx` → `+923xx`) |
| Import date order | `MM/DD/YYYY` | `DD/MM/YYYY` | `DD/MM/YYYY` |
| Imported marketing consent | Stored as imported | Stored as imported + "only import consent you can prove" note | Stored as imported |
| Pricing page | USD $50 / $480 | GBP £40 / £384, "+ VAT" | USD working figure (P1), no SMS bundles, WhatsApp included |
| Help articles | Sales tax setup, 10DLC note | VAT inclusive pricing, VAT invoice | GST + provincial services tax, WhatsApp, FBR note |
| Pilots | Yes | Yes | Only after P1 and P7 |

---

## Cross-cutting contract/data changes (summary)
- **contracts:** `SPRINT7_ENFORCED_PERMISSIONS`; import kinds, template columns, header synonyms (customers, tickets), `ImportBatch` DTOs, phone/IMEI/date parsing helpers (pure, unit-tested per market); `FEATURE_FLAGS`; `ANALYTICS_EVENTS`; `PLAN_DISPLAY_PRICES` reused by the site; support request DTOs; pilot code and early-access DTOs; new error codes (`PASSWORD_TOO_WEAK`, `EMAIL_NOT_VERIFIED`, `PILOT_CODE_INVALID`, `IMPORT_*`, `SUBSCRIPTION_NOT_NEEDED`); audit actions `customers.imported`, `tickets.imported`, `import.undone`, `auth.2fa_enabled|disabled|failed|reset`, `auth.session_revoked`, `auth.sessions_revoked_all`, `flags.changed`.
- **db:** tenant tables **ImportBatch**, **ImportBatchRow**, **SupportRequest**, **ShopOnboardingSkip**, **ShopFeatureFlag** (5 isolation tests); platform tables **PilotCode**, **EarlyAccessRequest**, **UserAnnouncementDismissal**, Better Auth **twoFactor**; columns listed in §1.5, §3.6, §4.5, `users.lastSeenChangelogAt`, `shops.pilotCodeId`; RLS catalogue and SECURITY DEFINER allow-list tests.
- **api:** imports module (preview, background commit, undo), support module, pilot codes in sign-up, flags in `/api/me`, 2FA/sessions via Better Auth plugin, Redis limiters (S11), health additions, Sentry, security headers check, checkout refusal for complimentary shops, single-statement auth context (BF3), low-stock rule unification (BF4), hourly cron (BF5), `BILLING_ASSUME_PAID` removal (BF6).
- **worker / Vercel:** `repairos-import` queue consumer; daily job purges `ImportBatchRow` (> 7 days) and retries unsent support emails; hourly cron on Pro.
- **web:** `(site)` route group (home, features, pricing, legal), `/help` (markdown, search, side panel), "?" help links, What's new + announcement banner, Contact support, Profile → Security (2FA, sessions), Getting started additions + welcome dialog, import wizards (customers, tickets, history/undo), pilot code sign-up and early access, CSP for all pages, Sentry + PostHog wiring.
- **email:** security notifications (AS3), support request + copy, early-access notification, import finished ("Your import is done: 12,400 customers").
- **ops:** `loadtest/`, `docs/security/*`, `docs/ops/runbook.md`, `docs/ops/restore-drills.md`, backup workflow, DEPLOY.md production section.

## Lock order (extends `packages/db/README.md`)
Imports follow the Sprint 2 order per chunk: **shop → status → customer → ticket → device → ticket counter**, rows of one level sorted by id; `import_batches` is locked `FOR UPDATE` **before** the shop-level rows only for status/progress updates in their own short transaction (never inside a chunk). Undo locks the batch, then the ticket counter (to check and reset numbering), then deletes in reverse order (notes/items → tickets → devices → customers).

## Definition of Done for Sprint 7
- [ ] Security: review document with evidence; 0 open critical/high; cross-tenant probe over every id route; RLS catalogue + SECURITY DEFINER tests; permission test over every route; CSP enforced everywhere with print pages verified; headers; audit + gitleaks in CI; secrets inventory; Redis limiters with a two-process test.
- [ ] Account security: 2FA (TOTP + backup codes, lockout, trust-device off by default, support reset), sessions list and revoke, revoke on password change, security emails, verification before subscribe/invite, password strength rule.
- [ ] Load test: k6 scripts, seed, Docker profile, results document with all §2.3 measures; Baseline passes.
- [ ] Imports: customers + devices and open tickets in US/UK/PK formats; dry run, background commit with resume, undo with every blocking rule, no notifications, no passcodes, consent source, error CSV; tenant isolation for the new tables; 20,000-row customer file completes on staging within the function limits.
- [ ] Help: launch articles published on staging, contextual help on the main pages, route map test, video slots, Contact support (incl. read-only), Getting started additions + welcome dialog.
- [ ] Site: home, features, pricing (region switch, prices from contracts), legal drafts with banners, SEO basics, robots/noindex rules, Lighthouse and axe targets; `SITE_PUBLIC` build guard.
- [ ] Beta ops: pilot codes + early access, What's new + banners, Sentry (scrub test) and PostHog (event allow-list test) wired and no-op without keys, health additions, uptime + status link, feature flags, nightly backup + restore drill recorded, runbook, production environment and canary.
- [ ] Bug fixes BF1–BF8 done or explicitly re-ticketed with a reason.
- [ ] Docs: DEPLOY.md production section, ARCHITECTURE.md (security headers, flags, observability, imports), BACKLOG.md (closed items moved to done), decision log (G1–G35), changelog entries.
- [ ] ROADMAP Definition of Done (Astryx only, axe, 1024 px, CI green, code review).
- [ ] Go/no-go (§8) held with the product owner.

## Riskiest items (in order)
1. **External dependencies** (P3–P5, P8): production can't take pilots without Resend, a production DB plan and a legal minimum. Mitigation: placeholders everywhere, complimentary pilots, a pilot agreement instead of public terms; raise P-items on day 1.
2. **CSP enforcement breaking pages** (Astryx, Next scripts, print). Mitigation: Report-Only first, print QA in three browsers.
3. **Open-ticket import correctness** (numbering, undo, deposits). Mitigation: feature flag, dry run mandatory, undo rules, QA fixtures per market.
4. **Load test realism** (Docker vs Vercel/Neon). Mitigation: PgBouncer in the profile, staging smoke for cold starts, headroom rule.
5. **Scope:** security + imports + help + site + ops in two weeks. Watch the cut order.

**Cut order if the sprint slips** (first cut first):
1. `import:convert` support converter (IM5.5).
2. JSON-LD and OG images (keep titles, descriptions, robots).
3. Features page (keep home and pricing).
4. Welcome dialog (keep the checklist additions).
5. Help side panel (the "?" opens the article in a new tab instead).
6. Weekly Blob file backup (risk accepted in writing).
7. Announcement banner (keep What's new).
8. Session list UI (keep "sign out everywhere" button and revoke-on-password-change).
9. Open-ticket import (pilots re-enter open repairs; customers import stays).

**Never cut:** security review with critical/high fixed, cross-tenant probe, RLS test, enforced CSP, Redis limiters, 2FA for owners, customer + device import with dry run and undo, the launch help articles, Contact support, Sentry with scrubbing, uptime check, nightly backup + restore drill, production environment, pilot codes, go/no-go.

---

## Decisions (analyst, G1–G35)
Sprints 1–6 used D, A, B, C, E, F, so this sprint uses **G** (the Sprint 6 screen-spec gaps G1–G28 live in `docs/screens/sprint6.md`; refer to these as "story G…" where ambiguous).

| # | Decision | Reason |
|---|---|---|
| G1 | **No new permission keys**; `data.import` (O, M) is enforced for customer and ticket imports. | The key was reserved in Sprint 1 for exactly this. |
| G2 | **Optional TOTP 2FA for everyone, owners prompted (banner + checklist), not mandatory; no SMS 2FA.** Mandatory 2FA per shop is after launch. | Owners hold billing, exports and erase; Better Auth ships the plugin; forcing it on day one adds pilot friction and support load; SMS 2FA costs money and is weak to SIM swaps. |
| G3 | **"Trust this device" off by default.** | Counter tablets are shared; trusting the device would skip 2FA for everyone on it. |
| G4 | **Minimum password 10 characters plus a common-password list**, existing passwords grandfathered until changed. | Cheap, offline, blocks credential-stuffing favourites without breaking existing users. |
| G5 | **Email verification required before Subscribe and Invite**, not before using the trial. | Keeps sign-up to check-in under a few minutes, while making billing emails and account recovery reach a real address. |
| G6 | **CSP everywhere, Report-Only first, enforced before the first pilot signs in.** | Only public pages had a CSP; enforcing blind could break Astryx or print pages for real shops. |
| G7 | **Dependabot + `pnpm audit` gate with expiring allow-list + gitleaks**, no paid scanners. | Free with GitHub; expiry stops "temporary" exceptions living forever. |
| G8 | **`FIELD_ENCRYPTION_KEY` rotation is a documented limit**, key versioning goes to the backlog. | Re-encrypting passcodes and tokens is a data migration not needed for 10 pilots; the risk is written down. |
| G9 | **Public quote approval keeps working in read-only** (Sprint 6 QA O3 confirmed). | The customer did nothing wrong (F20); the shop sees the decision when it unlocks. |
| G10 | **k6** for load testing. | Scenarios, arrival rates and thresholds as pass/fail; Docker image, no repo dependencies; autocannon is single-endpoint. |
| G11 | **Targets sized for 100 shops (≈ 150 req/s peak); go/no-go needs Baseline passing with ≥ 3× headroom over measured pilot traffic.** | 10× the pilots shows the architecture holds for the first months; a fixed headroom rule avoids arguing about numbers on launch day. |
| G12 | **Load tests run against Docker locally; staging only as one low-rate smoke with the tech lead; never production.** | Free-tier staging quotas and shared data must not be hurt; Docker can mimic the DB size and PgBouncer. |
| G13 | **Customers and devices import from one file** (one device per row, repeat the customer for more devices). | That's how most exports and spreadsheets look; two linked files confuse owners. |
| G14 | **Existing customers are never overwritten**: Skip (default) or fill empty fields only. | The shop's current data is usually newer than an old export; overwrites can't be undone safely. |
| G15 | **Import open tickets only, with new numbers and the old number searchable; no closed history, no invoices, payments or stock; deposits become a note plus a "Paid before RepairOS" tender at checkout; imported tickets are left out of turnaround and check-in counts.** | Money and stock must be real events (CLAUDE.md 4 and 5); open repairs are what the counter needs on day one; history would distort reports. |
| G16 | **Imports commit as a background job in 500-row chunks with per-row keys, resumable.** | Vercel function time limits; 20,000 customers in one transaction would time out; per-row keys make retries safe. |
| G17 | **Undo within 7 days, only if nothing created by the batch was used and (for tickets) no later ticket was numbered; undo hard-deletes creations, not "fill empty" updates.** | A clean undo removes the fear of trying; the conditions protect real work and the gapless ticket sequence. |
| G18 | **Imported marketing consent is stored with source "Imported"; passcodes are never imported; support converts files but the owner imports.** | Consent needs provenance (UK GDPR/PECR); plaintext passcodes in a CSV must not enter the system; the shop stays the controller and approves its own data. |
| G19 | **Help center in the same Next app, public `/help`, markdown in the repo, build-time search, no CMS or separate site.** | One deploy and design system; PR review for content; readable signed out. |
| G20 | **Contextual help = "?" in the page header mapped from article frontmatter routes, opening a side panel.** | Help where the user is stuck without leaving a half-filled form; the route map is tested. |
| G21 | **Getting started gains import, test print, 2FA and tour items, each skippable; skips stored per shop.** | Real shops don't need every step; the checklist must reach "done" honestly. |
| G22 | **Contact support is a form that emails the support inbox with automatic context (incl. last error request id), no attachments, works in read-only.** | Enough for 10 pilots; context saves a round trip; a read-only shop needs help most. |
| G23 | **Marketing pages live in the same Next app in a `(site)` route group; `/` shows the site to signed-out visitors and the dashboard to signed-in users.** | Same theme and components, one domain, no cross-domain cookies; subdomain split stays possible later. |
| G24 | **The site ships unlisted (noindex, robots disallow, preview banners) until prices and legal texts are confirmed; a build guard enforces it.** | Publishing prices and terms is outward-facing and belongs to the product owner and lawyer. |
| G25 | **Legal pages contain structure and `[LEGAL: …]` placeholders only, with a red draft banner.** | Legal text must come from a lawyer; placeholders let layout, links and sign-up wiring ship now. |
| G26 | **Pricing region from the visitor's country header with a visible switch; prices from `PLAN_DISPLAY_PRICES`.** | Site and app can never disagree; the charge always follows the shop's country, not the IP. |
| G27 | **No cookie banner: no non-essential cookies or storage (PostHog memory persistence, app only; videos load on click).** Flagged for legal review. | UK PECR consent applies to non-essential storage; avoiding it is simpler and kinder to users than a banner. |
| G28 | **Beta sign-up by pilot code** (`SIGNUP_MODE=code`), codes can set market and a complimentary period; early-access form otherwise; open sign-up is a later PO decision. | Support capacity, unconfirmed prices and draft legal text; codes attach pilot terms without manual steps. |
| G29 | **No captcha vendor**: honeypot + Redis rate limits on early access and pilot code checks. | No third-party script or cookies; volumes are tiny during the beta. |
| G30 | **Changelog and announcements are markdown files shipped with deploys**; per-user last-seen and dismissals stored. | No admin UI needed; urgent notices are a one-file hotfix. |
| G31 | **Own minimal server-side feature flags** (contracts declaration, per-shop rows, CLI, `/api/me`), with `removeBy` dates. | Tenant-scoped, no network call in requests, works with analytics off; expiry keeps flags temporary. |
| G32 | **Sentry and PostHog with strict privacy** (no PII, scrubbed URLs, no replay, no autocapture, event allow-list, memory persistence, EU region recommended, off on public/marketing pages, owner opt-out); both no-op without keys. | End-customer data must not leak to vendors; the success metrics need only counts and durations. |
| G33 | **Support actions stay CLI scripts** (pilot codes, flags, 2FA reset), audited as system with a note. | Same reasoning as F35; 10 pilots don't justify a back office. |
| G34 | **Dashboard: replace "≤ 8 statements" with the latency target plus a ≤ 20 regression guard**, after merging auth/membership/billing into one statement. | Tile/report agreement (F36) is worth more than a statement count; latency is what users feel. |
| G35 | **One low-stock rule and one suggestion helper (Sprint 4's) everywhere**, incl. negative stock without a reorder point in the report. | The list, digest, tile and report showed different counts for the same shop; Sprint 4's suggestion lifts stock out of "low". |

## Open questions
Everything above is decided for engineering. The remaining questions are the **product-owner checklist (§9, P1–P16)**: prices, name/brand/domain, paid accounts (Stripe, Resend, Twilio/WhatsApp, Vercel Pro, Sentry, PostHog, uptime, database plan, backup storage), pilot terms and selection, FBR check, legal review (terms, privacy, DPA, cookies/analytics default, subscription terms, invoice wording), retention and accountant items, support inbox and reply promise, video recording, copy approval, infrastructure 2FA, the go/no-go and the later public launch.
