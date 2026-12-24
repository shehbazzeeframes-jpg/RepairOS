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
| Auth | **Better Auth** (email/password, magic link, organizations, roles), sessions in Postgres | Self-hosted, no per-user fees |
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
| Observability | Sentry (errors), PostHog (product analytics, feature flags), structured logs (pino) | |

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
`auth`, `shops` (settings, tax, statuses), `users` (roles, clock-in), `customers`, `devices`, `tickets` (items, status history, notes, attachments, checklist, signatures, approvals), `catalog` (products, services/price list), `inventory` (stock levels, movements, adjustments, purchase orders, suppliers), `sales` (invoices, payments, refunds, registers), `notifications` (templates, message log), `reports`, `billing` (Stripe), `public` (status page, estimate approval; token-based, no session), `audit`.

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

`BILLING_PROVIDER` (`stripe` | `fake` | `none`) chooses the billing provider: `fake` is the default in
development/test and on staging, `none` turns billing off (every shop complimentary, FULL access, plan allowance)
and is only accepted in development/test/staging. The provider `parseBillingEnv` resolves is the only source of
truth (API, worker and notification engine all read it). The old `BILLING_ASSUME_PAID=1` means `BILLING_PROVIDER=none`
only when `BILLING_PROVIDER` is unset in development/test/staging (a warning is logged); with `BILLING_PROVIDER` set it
is ignored (warning); production refuses to start while it is set. Remove it.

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
