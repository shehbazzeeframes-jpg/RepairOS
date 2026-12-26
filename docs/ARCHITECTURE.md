# Architecture & Tech Stack

## Decisions
| Area | Choice | Why |
|---|---|---|
| Language | **TypeScript (strict)** everywhere | One language for every agent; shared types end to end |
| Monorepo | **pnpm workspaces + Turborepo** | Shared packages, cached builds, parallel agent work |
| Web app | **Next.js (App Router) + React 19** | Required by Astryx (React ≥ 19); also serves public pages (ticket status, estimate approval) |
| Design system | **Astryx** (`@astryxdesign/core`, `@astryxdesign/theme-neutral` → custom brand theme, `@astryxdesign/cli`) | Mandated. Ships precompiled CSS, so no StyleX compiler unless we swizzle components or write StyleX ourselves |
| Data fetching / forms | TanStack Query, React Hook Form + Zod | Caching and optimistic updates for a busy front desk |
| API | **NestJS** (REST, OpenAPI generated) | Strong module conventions, so each agent owns clear domain modules; ready for a future mobile app and public API |
| Validation / contracts | **Zod** schemas in `packages/contracts`, shared by API and web | Single source of truth; generated typed client |
| Database | **PostgreSQL 16** | Relational data (tickets, stock, money) |
| ORM | **Prisma** | Typed queries, migrations |
| Multi-tenancy | Shared DB, `shop_id` on every tenant row, Prisma client extension that scopes queries + Postgres **Row-Level Security** as a backstop | Cheap to run, safe |
| Auth | **Better Auth** (email/password + the `twoFactor` TOTP plugin), sessions in Postgres; shops, memberships and roles are our own tables. A RepairOS "auth front" sits in front of it (see Auth front) | Self-hosted, no per-user fees |
| Background jobs | **BullMQ + Redis** (Redis **7 or later**: the shared rate limits use `EXPIRE NX`; the API refuses to start on an older Redis) | SMS/email sending, reminders, low-stock alerts, report exports |
| SMS | **Twilio** (abstracted behind a `MessagingProvider` interface) | Swap providers per market later |
| Email | **Resend** (React Email templates) | |
| Subscription billing | **Stripe Billing** + Customer Portal; webhooks update `subscription_status` | $50/store/month, trial, usage add-ons (SMS) |
| Card payments at POS | Phase 2: Stripe Terminal + Connect (platform fee = revenue) | Highest revenue add-on |
| File storage | S3-compatible (**Cloudflare R2**), signed URLs | Device photos, logos, signatures |
| Printing | HTML/CSS print templates (80 mm thermal receipt, A4 invoice, 2"×1" label), barcodes via `bwip-js` | Works with any printer through the browser; PrintNode later |
| Search | Postgres full-text + trigram (customer name, phone, IMEI, ticket #) | No extra service for the MVP |
| Testing | Vitest (unit), Supertest (API integration against real Postgres in Docker), Playwright (E2E) | |
| Quality | ESLint, Prettier, `tsc --noEmit`, Astryx `is-my-code-good` review, axe accessibility checks | |
| CI/CD | GitHub Actions: lint → typecheck → test → build → preview deploy | |
| Hosting (MVP) | Staging: everything on **Vercel** (web project + API project on Vercel Functions, Vercel Queues + Cron instead of the worker, Neon Postgres, Marketplace Redis, private Vercel Blob; see `docs/DEPLOY.md`). Alternative: API, worker, Postgres, Redis on Railway. Move to AWS (ECS + RDS) after product-market fit | Low cost, fast setup |
| Observability | Sentry (errors), PostHog (product analytics), structured logs (pino). Feature flags are our own (`shop_feature_flags`, see Feature flags) | |

## Repository layout
```
repair-shop-mvp/
├─ apps/
│  ├─ web/            # Next.js + Astryx (staff app + public status/approval pages)
│  ├─ api/            # NestJS REST API
│  └─ worker/         # BullMQ job processors (messaging, alerts, exports)
├─ packages/
│  ├─ contracts/      # Zod schemas, DTO types, API client
│  ├─ db/             # Prisma schema, migrations, seed, tenant extension
│  ├─ ui/             # App-specific composites built ON Astryx (TicketStatusBadge, MoneyInput…)
│  ├─ print/          # Receipt / label / invoice templates
│  └─ config/         # eslint, tsconfig, prettier presets
├─ e2e/               # Playwright tests
├─ docs/              # Product, architecture, roadmap, team
└─ docker-compose.yml # postgres, redis (dev emails go to .outbox/, viewable at /dev/outbox)
```

## API modules (NestJS) → owner
`auth` (Better Auth + the auth front), `account` (sessions, 2FA prompt, support CLIs), `beta` (sign-up config, pilot codes, early access, Contact support, feature flags, onboarding), `imports` (customer + device and open-ticket imports), `shops` (settings, tax, statuses), `users` (roles, clock-in), `customers`, `devices`, `tickets` (items, status history, notes, attachments, checklist, signatures, approvals), `catalog` (products, services/price list), `inventory` (stock levels, movements, adjustments, purchase orders, suppliers), `sales` (invoices, payments, refunds, registers), `notifications` (templates, message log), `reports`, `billing` (Stripe), `public` (status page, estimate approval; token-based, no session), `audit`.

## Core data model (first cut)
- **Shop** (tenant) → **Location** (1 in MVP, ready for many)
- **User**, **Membership** (user ↔ shop, role), **TimeEntry**
- **Customer** → **Device** (type, brand, model, IMEI/serial, encrypted passcode)
- **Ticket** (number per shop, status, priority, assignee, due date, warranty_of) → **TicketItem** (service | part, qty, price, tax), **TicketStatusChange**, **TicketNote** (internal/public), **Attachment**, **ChecklistResult**, **Signature**, **Approval**
- **Product** (part/accessory, sku, barcode, cost, price, serialized?) → **StockLevel** (per location), **StockMovement** (reason, ref)
- **Service** (price list entry, device model, linked parts)
- **Supplier**, **PurchaseOrder** → **PurchaseOrderLine**
- **Invoice** → **InvoiceLine**, **Payment** (method, amount), **Refund**; **Register** → **RegisterSession** (opening/closing cash)
- **NotificationTemplate**, **MessageLog**
- **Subscription** (Stripe ids, status, seats, sms_quota)
- **AuditLog** (actor, action, entity, before/after)

Money is stored as integer minor units plus a currency code. All timestamps are UTC, displayed in the shop's time zone.

## Rules that prevent costly mistakes
1. Tenant scoping is never done by hand in a controller. It always goes through the scoped Prisma client.
2. Stock changes only via `StockMovement` (stock levels are derived/updated in the same transaction).
3. Money changes (invoice, payment, refund) are immutable records plus audit log, never edited in place.
4. Contracts first: a feature starts with Zod schemas in `packages/contracts`, then the API, then the UI.
5. UI uses Astryx components and tokens only. No hand-rolled buttons, inputs, tables or colours. Check `npx astryx search <thing>` before building any component.

## Logging and secrets in URLs
Invite links (`/invite/<token>`) and password-reset links (`/reset-password?token=…`, reached through the API's
`/api/auth/reset-password/<token>` callback) carry bearer tokens in the URL.
- **API:** pino-http logs a redacted URL for `/api/invites/<token>` and `/api/auth/reset-password/<token>`, drops their
  `query`/`params`, masks `?token=` everywhere and in the `Location` response header, and never logs the `Referer`
  header (it holds the page URL). Better Auth's logger and the error filter go through the same scrubber
  (`apps/api/src/common/log-redact.ts`). The worker never logs job data. A test asserts no token reaches the log.
- **Web host (Vercel, or `next start` behind any proxy/CDN):** its request logs **will** record `/invite/<token>` and
  `/reset-password?token=…`, because those are page URLs. Keep the web host's request-log retention short (days, not
  months), restrict who can read those logs, and never forward them to third-party log sinks without URL scrubbing.
  Invite tokens expire after 7 days and reset tokens after 1 hour, and both are single-use.

## Client IP (rate limits, quote decisions)
Per-IP rate limits (auth, public status page, invalid-token guard, unsubscribe, webhooks) and the IP recorded with a
quote decision use the client IP the API computes:

1. **Server-rendered public page (review H1).** The web server renders `/s/[token]`, so every customer would otherwise
   arrive from the web server's IP and one attacker could lock everyone out. The web's server-side loader sends the
   browser's IP in `X-RepairOS-Client-IP` together with `X-RepairOS-Internal: <INTERNAL_SSR_SECRET>`. The API uses the
   forwarded IP only when the secret matches (constant-time compare) and the value is an IP address; otherwise both
   headers are ignored. Both headers are dropped from the API logs. `INTERNAL_SSR_SECRET` is required in production and
   must be the same on both apps (dev/test default `dev-internal-ssr-secret-not-for-production`).
2. **Everything else:** express `req.ip`, governed by `TRUST_PROXY` (express `trust proxy`): the API walks
   `X-Forwarded-For` from the right and stops at the first address that is not trusted.

| Host | `TRUST_PROXY` | Why |
|---|---|---|
| Local dev (`next dev`/`next start` on the same machine, `/api` rewrite) | `loopback` (default) | Only the local Next proxy may set `X-Forwarded-For` |
| Single VM behind nginx (web + API on the box, nginx terminates TLS) | `loopback` | nginx and Next both connect from 127.0.0.1; nginx must **set** (not append to) the header: `proxy_set_header X-Forwarded-For $remote_addr;` |
| Vercel (web) → Vercel (API project, staging) | `1` | Vercel's edge is the single hop in front of the API function and sets `X-Forwarded-For` itself; same reasoning as the Railway row |
| Vercel (web) → Railway (API) | `1` | Railway's edge is the single hop in front of the API and appends the connecting address; with 1 hop the API takes the address Railway saw (the Vercel function for `/api` rewrites, which is why the SSR page uses the secret header above). Browser calls that go through the Vercel `/api` rewrite share Vercel egress IPs: keep those limits per user/token where possible |

**Never `true`.** `true` trusts every hop, so `req.ip` becomes the left-most `X-Forwarded-For` entry, which the client
writes itself: anyone could pick a fresh IP per request and walk around every per-IP limit (or frame another IP). A
hop count or an address list only trusts what the platform itself appends. A test
(`apps/api/test/public-client-ip.test.ts`) checks that a spoofed `X-Forwarded-For` from a non-loopback peer is ignored
with `loopback`.

## Rate limits and Redis
Rate limits shared by all API instances live in Redis (`apps/api/src/common/rate-limit-store.ts`): public page per IP
and per token, invalid tokens per IP, quote decisions per token, unsubscribe per IP, manual sends, provider webhooks per
IP (`WEBHOOK_RATE_LIMIT_MAX`, default 600/min, review L10), sign-in/sign-up/reset (review B32) and uploads per user.
Redis 7+ (or a compatible service that supports `EXPIRE NX`) is required: the startup check probes `EXPIRE NX` on a
throw-away key (review L6). If Redis is unreachable at request time the limit **fails open** and
the API logs a warn-level line starting `ALERT rate-limit-fail-open name=<limit>`: alert on it in the log platform.

## SMS allowance until billing exists
Superseded in Sprint 6: the allowance now follows the shop's **billing access state** (contracts `billingAccess`,
computed per request from `shop_billing`, one indexed read; no job flips it):

| Access | Monthly SMS allowance |
|---|---|
| TRIALING (trial not ended) | `SMS_SEGMENTS_TRIAL` (default 50) |
| paid (ACTIVE, PAST_DUE in grace, COMPLIMENTARY) | `SMS_SEGMENTS_PLAN` (default 300) |
| READ_ONLY (trial ended, payment failed, canceled, complimentary ended) | 0, even with an override; credits are not spent |

The per-shop override (`shop_messaging_settings.smsMonthlyAllowance`) wins while the shop has FULL access. Beyond
the month's allowance a send spends **SMS credits** (bundles of 1,000 segments; `sms_credit_grants` ledger and
`shop_sms_credits` balance, lock level 11, see `packages/db/README.md`). Owners still get the 80 % / 100 % emails
(once per month per threshold, `sms_usage_months.warnedAt` / `usedUpAt`).

## Billing provider (Sprint 6, updated Sprint 7 BF6)
`BILLING_PROVIDER` (`stripe` | `fake` | `none`) chooses the billing provider, resolved by `parseBillingEnv`
(`packages/contracts/src/billing.ts`). That result is the only source of truth: the API reads it in
`loadBillingConfig` (`config.billing.provider`, and `createApp` copies it over `config.notify.billingProvider`), and the
notification engine's `loadNotifyConfig` (used by the worker) calls the same function.

| Where | Unset | Allowed values |
|---|---|---|
| development / test | `fake` | `stripe`, `fake`, `none` |
| staging (`REPAIROS_ENV=staging`) | `fake` | `stripe` (test-mode key only), `fake`, `none` |
| production | the API refuses to start (`BILLING_PROVIDER=stripe is required`); the notification engine assumes `stripe` | `stripe` only, with a live key (PB8.3 refuses `sk_test_`/`rk_test_`) |

`none` turns billing off (every shop complimentary, FULL access, plan allowance). **`BILLING_ASSUME_PAID` is removed
(BF6):** it has no effect anywhere. In development/test and on staging it is tolerated with a startup warning;
production refuses to start while it is set. Delete it from every environment and use `BILLING_PROVIDER=none`
instead.

## Read-only mode (Sprint 6, F20)
`ReadOnlyGuard` (global, after `AuthGuard` and `PermissionGuard`, `apps/api/src/billing/read-only.guard.ts`) answers
`402 SHOP_READ_ONLY { details: { reason } }` to every **shop-scoped non-GET** route of a READ_ONLY shop, except routes
marked `@AllowedWhenReadOnly(action)` (contracts `READ_ONLY_ALLOWED_ACTIONS`: print logs and print data, previews,
passcode reveal, customer erase, register close, clock-out, staff deactivation; `/api/billing/*` will be marked
`billing`). Public routes (status page, quote approval, unsubscribe, webhooks) and signed-in-only routes (`/api/me`,
create a shop, accept an invite) are never blocked. `apps/api/test/sprint6-foundation.test.ts` pins the allow-list.
GET `/api/me` carries `billing` (mode, reason, banner as data, status, trial) for the web's `useCanWrite()` and the
banner, and `deployment.billingProvider`.

## Runtime mode
The API and worker refuse to start without an explicit `NODE_ENV`. Any value other than `development` or `test` is
treated as production: `RESEND_API_KEY` and `EMAIL_FROM` are required (the worker also requires `APP_DATABASE_URL`).
The dev outbox API (`/api/dev/outbox`) is served only with `DEV_OUTBOX=1`, the file outbox provider and
`NODE_ENV` development/test; it is a 404 otherwise. `REPAIROS_ENV=staging` marks a tester deployment of a production
build: it alone allows `EMAIL_PROVIDER=disabled` (emails recorded, shown on `/dev/outbox` to signed-in addressees and
shop owners/managers) and the demo seed; `GET /api/me` reports it and the web app shows a staging banner.

## Auth front (Sprint 7)
Everything in front of Better Auth on `/api/auth/*` is `apps/api/src/auth/auth-front.ts`:
- **Route allow-list.** Only the routes the apps use are reachable (`ALLOWED_AUTH_ROUTES`: sign-up, sign-in, sign-out,
  password reset and change, send/verify email, the five 2FA routes). Every other Better Auth route (`get-session`,
  `list-sessions`, `update-user`, `revoke-*`, `change-email`, `delete-user`, …) answers 404. JSON bodies only (415
  otherwise), at most 64 KB. Session tokens are removed from Better Auth's JSON answers.
- **Rate limits** in the shared Redis store (see Rate limits and Redis), all answering the same `429 RATE_LIMITED`:
  sign-in per IP (5 × `AUTH_RATE_LIMIT_MAX`/min), per IP + email (`AUTH_RATE_LIMIT_MAX`/min) and **per account from any
  IP** (`SIGN_IN_ACCOUNT_MAX` failures, default 20, per `SIGN_IN_ACCOUNT_WINDOW_SECONDS`, default 900; SEC-01).
  Successful sign-ins are not counted. The per-account limit logs `ALERT auth-account-throttled user=<id>` (the user
  id, never the email): alert on it. Sign-up, reset/change/verification email and the 2FA routes have their own
  per-IP or per-IP + email buckets.
- **Password policy** (sign-up, reset, change): 10–128 characters (contracts `PASSWORD_MIN_LENGTH` /
  `PASSWORD_MAX_LENGTH`) and not on the common-password list (`apps/api/src/auth/common-passwords.ts`, checked
  case-insensitively); otherwise `400 PASSWORD_TOO_WEAK { details.reason }`. Sign-in never checks the policy, so
  older shorter passwords keep working until they are changed.
- **Sign-up** never signs in (`autoSignIn: false`, SEC-06): a new and an existing email get the same answer, and the
  web signs in afterwards. `SIGNUP_MODE` (`code` by default in production, `open` in development/test and on staging)
  requires a pilot code or a pending invite for the same email.
- **Email verification.** A verification email is sent on sign-up (link valid 24 h; resend through
  `send-verification-email`, whose callback is forced to the web app). `@RequireVerifiedEmail()` answers
  `403 EMAIL_NOT_VERIFIED` on billing checkout / plan change / SMS bundle checkout and on sending or re-sending staff
  invites. Accounts that existed before Sprint 7 were marked verified.
- **Two-step verification** (Better Auth `twoFactor`, TOTP + 10 single-use backup codes). 2FA turns on only after the
  first correct code. Turning it off needs the password **and** a current code or backup code. 5 wrong codes lock the
  2FA step for 15 minutes (Better Auth's per-user `accountLockout`, stored in `two_factors`, so every instance sees it;
  429 with `Retry-After`), plus a per-IP Redis limit. "Trust this device" lasts 30 days and is off unless the client
  asks for it. Support can reset a user's 2FA with `pnpm auth:reset-2fa` (audited).
- **Sessions** are Better Auth rows in Postgres (30 days). `GET /api/me/sessions` lists them (never a token);
  `DELETE /api/me/sessions/:id` and `POST /api/me/sessions/revoke-others` revoke them and need the password when the
  current session is older than 1 hour (`403 SESSION_NOT_FRESH`). Changing the password always revokes the other
  sessions; a password reset revokes all of them. Account events (2FA, sessions, password, pilot codes) go to the
  append-only `platform_audit_logs`; 2FA on/off, new backup codes, a password change and a support 2FA reset also
  email the user (the email never holds codes).

## Origin check on API writes (Sprint 7, SEC-04)
`originGuard` (`apps/api/src/common/origin-guard.ts`, mounted in `app.factory.ts`) is CSRF defence in depth on top of
SameSite=Lax cookies. Every non-GET/HEAD/OPTIONS request under `/api/` must come from the web app, except the prefixes
that authenticate requests another way (`/api/auth` (Better Auth's own origin check), `/api/webhooks`,
`/api/billing/webhooks`, `/api/cron`, `/api/public`):
- `Origin` present: it must equal the origin of `APP_URL`;
- `Origin` absent: `Sec-Fetch-Site` must be `same-origin` or `none`; with neither header, only requests without a
  cookie pass (scripts and health checks without a session);
- otherwise `403 FORBIDDEN`. A body that is not JSON or multipart gets `415`.

The web app calls the API through its same-origin `/api` proxy, so its requests carry the right `Origin`. A server-side
caller that sends a session cookie must also send `Origin: <APP_URL>`.

## Row-Level Security: FORCE and SECURITY DEFINER (Sprint 7, SEC-11)
Every tenant table (every table with `shopId`) and `shops` has RLS policies on `app_current_shop_id()`, and the app
role `repairos_app` is never the table owner (`assertAppRole`). Every one of these tables also has **`FORCE ROW LEVEL
SECURITY`**, applied unconditionally (migration `20270104090000_sec11_force_rls_roles`, re-applied after every
migration by `app_secure_schema()`; review S6). For FORCE to bind, the owner must not bypass RLS, so:
- the tables are owned by **`repairos_owner`** (`NOLOGIN`, no superuser, no `BYPASSRLS`): without `app.shop_id` the
  owner sees no tenant row, with it only that shop's rows;
- the SECURITY DEFINER functions (cross-shop jobs, token lookups, search, erase) are owned by **`repairos_definer`**
  (`NOLOGIN`, `BYPASSRLS`), because they must see every shop for their one job; each filters by shop itself
  (`app_stock_integrity_check` answers only for the current tenant context, review S8).
A superuser or `BYPASSRLS` login always bypasses RLS, FORCE or not; the migration/seed login on local Docker is one.
The API, the worker and the support CLIs connect as `repairos_app`. `apps/api/test/schema.test.ts` asserts the owners,
FORCE, the platform-table list and the SECURITY DEFINER allow-list (each with a reason, `search_path` pinned with
`pg_temp` last), and proves that `repairos_owner` (and a non-bypass member of it) reads zero rows of every tenant
table without a shop context. Hosted Postgres needs a login that can create a `BYPASSRLS` role, or the role created
once by hand: `packages/db/README.md` ("Database roles") and `docs/DEPLOY.md` (step 2).

## Feature flags (Sprint 7, PB6)
Flags are declared in contracts `FEATURE_FLAGS` (key, description, default, owner, `removeBy`; a contracts test fails
once a flag passes its `removeBy` date). A flag's value is the first of these that applies:
1. env `FLAGS_FORCE_OFF` (comma-separated keys; needs a redeploy, "off everywhere"; wins over ON);
2. env `FLAGS_FORCE_ON`;
3. the shop's row in `shop_feature_flags` (tenant table), set with
   `pnpm flags:set (--shop <id> | --all-pilots) --flag <key> (--on | --off | --clear) --note "…"` (audited
   `flags.changed` in the shop; takes effect on the next request);
4. the declared default.

There is no global row: "global" is the default plus the env switches. Unknown keys in the env lists stop the API from
starting. `FeatureFlagsService` (`apps/api/src/beta/feature-flags.service.ts`) resolves them: `forShop(shopId)` in its
own transaction, `inTx(tx)` inside one, `global()` without a shop. `GET /api/me` returns `flags` for the active shop.
`@RequireFlag(key)` makes a route 404 while the flag is off. Current flags: `import.openTickets` (default off),
`help.videos` (off), `security.2faPrompt` (on), `site.earlyAccess` (on).

## Imports (Sprint 7, §3)
Customer + device imports and open-ticket imports (`apps/api/src/imports/`, shapes in
`packages/contracts/src/imports.ts`, API notes in `docs/stories/sprint7-import-api-notes.md`):
- **Access:** every route needs `data.import` (Owner, Manager). In a read-only shop every POST is
  `402 SHOP_READ_ONLY`; history, templates and CSVs stay readable.
- **Open-ticket gate:** ticket routes (template, preview, and the preview and batch routes of a TICKETS import) are a
  404 while the `import.openTickets` flag is off for the caller's shop (`ImportsService.assertKind`). Env
  `IMPORT_OPEN_TICKETS` is a development/test override ORed with the flag (default on there); production builds,
  staging included, ignore it with a startup warning. `FLAGS_FORCE_OFF=import.openTickets` beats both.
- **Dry run first:** the upload (≤ 4 MB; ≤ 20,000 customer or ≤ 2,000 ticket rows) is parsed, mapped and evaluated
  without writing; the preview (cells, rows, mapping) lives in Redis in 500-row chunks for 30 minutes. Passcode-like
  columns are always ignored; every CSV the API writes escapes formula characters.
- **Commit is a background job** (`Idempotency-Key`, 202): 500-row chunks, one transaction each, resumable after a
  failure. Transports: the API's own BullMQ `import` worker with `QUEUE_TRANSPORT=bullmq` (`IMPORT_WORKER=0` turns it
  off), or the Vercel Queue `repairos-import`. One import or undo runs per shop at a time (partial unique index on
  `import_batches`; 409 `IMPORT_IN_PROGRESS`). Lock order: `packages/db/README.md`.
- **Never overwrites:** existing customers are matched (external id, phone, email; never a name alone) and skipped, or
  only their empty fields filled. Imported tickets get new gapless numbers, keep `externalRef`, send no customer
  messages, and a deposit is a note, never a payment.
- **Undo** within 7 days of completion, in one transaction, only while nothing created by the batch has been used
  since (blockers listed in the detail).
- **Retention:** `import_batch_rows` (working data) are purged 7 days after the batch finished (worker
  `import-row-purge`, API daily cron); the batch keeps counts and a value-free error list only.

## Contact support emails (Sprint 7, CS1)
`POST /api/support/requests` stores the request in `support_requests` (tenant table), then sends it to `SUPPORT_EMAIL`
in-process and records `emailedAt` (sent) and `emailAttempts`. A failed send still answers 201. The daily
`support-email-retry` (worker `maintenance` queue; on Vercel, the daily cron) resends unsent requests: at most
`SUPPORT_EMAIL_MAX_ATTEMPTS` (5) attempts in all, for requests between 15 minutes and 14 days old. Every failed
attempt logs `ALERT support-email-failed` (request id and attempt only): alert on it. The worker needs
`SUPPORT_EMAIL` too; without it there is no retry.
