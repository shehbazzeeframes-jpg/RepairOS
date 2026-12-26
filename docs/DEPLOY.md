# Deploying RepairOS staging on Vercel

A checklist for putting the **staging** (test) copy of RepairOS online, done entirely in the Vercel dashboard. You do
not need a terminal: every secret can be made in the browser (see "Making a secret" below).

Staging is for testers. It sends **no emails and no SMS/WhatsApp**: emails are kept so testers can read them on the
**Outbox** page, and the app shows a banner saying so. You do not need Resend, Twilio or any other account.

## What runs where

| Piece | Where | What it is |
|---|---|---|
| Web app (the screens) | Vercel project **repair-os** (already exists, folder `apps/web`) | Next.js. Sends every `/api/...` request on to the API project |
| API (the server) | A **second** Vercel project, e.g. **repairos-api** (folder `apps/api`) | NestJS running as Vercel Functions |
| Background work | Same API project: **Vercel Queues** and a daily **Vercel Cron** job | Replaces the always-on "worker" we use on a laptop |
| Database | **Neon** (Vercel Marketplace), connected to the API project | PostgreSQL |
| Cache / rate limits | **Redis** (Vercel Marketplace, "Redis" by Redis Cloud), connected to the API project | Redis 7 |
| Photos, signatures, logos | **Vercel Blob**, a **private** store, connected to the API project | Files are only reachable through short-lived links the API signs |

Why two projects? The web project already works and stays exactly as it is. The API gets its own project so it can
have its own build, its own settings and its own functions. The web app forwards `/api/...` to it, so for the browser
everything still comes from one address (sign-in cookies keep working).

Words used below:
- **Environment variable** ("env var"): a named setting the app reads, e.g. `NODE_ENV = production`. You add them in
  the project's **Settings → Environment Variables**. Tick **Production** (and **Preview** only where we say so).
- **Redeploy**: Vercel → the project → **Deployments** → the newest one → **⋯** → **Redeploy**. Needed after changing
  env vars, because apps read them when they start or are built.
- **Production URL**: the address shown on the project's main page under **Domains**, e.g.
  `https://repair-os-two.vercel.app`. Use the one **without** random letters in it.

## Vercel plan

- **Hobby (free)** is for personal, non-commercial use. It is fine for a staging copy that testers use, but **a paying
  SaaS must be on Pro** (Vercel's terms).
- On Hobby, **cron jobs run at most once a day**, and only roughly on time (within the hour). RepairOS does not rely
  on a frequent cron: customer messages are scheduled through Vercel Queues with the right delay (60-second grace
  period, quiet hours, retries); the daily cron only cleans up and catches anything missed.
- **Pro ($20 per member per month)** adds: commercial use, crons as often as every minute (we then add a 5-minute
  safety-net cron for `/api/cron/notify`), longer function time limits, more included usage, team members, and
  faster builds. Check Vercel's pricing page for Queues, Blob and Functions usage included in each plan.
- Neon and Redis have free plans that are enough for staging.
- **Crons and the plan (Sprint 7 BF5):** `apps/api/vercel.json` holds only the daily cron, because Hobby **rejects a
  deploy** that declares a more frequent cron. After the team moves to Pro (tech lead go-ahead), run
  `node scripts/ops/vercel-crons.mjs --plan pro --write`, set the GitHub repository variable `VERCEL_PLAN=pro`, and
  commit. This adds `/api/cron/hourly` at minute 7 (hourly low-stock digest + notification tick). CI
  (`vercel-crons.mjs --check`) fails any PR that adds a more-than-daily cron while `VERCEL_PLAN` is `hobby`. On
  Hobby, shops that chose the hourly digest get it from the daily catch-up run instead.

## Making a secret

Several settings below are "secrets": long random strings that must stay private. Make each one **separately**
(never reuse one for two settings, except where we say "the same value").

- **Base64 secret (32 bytes)**, for `BETTER_AUTH_SECRET`, `FIELD_ENCRYPTION_KEY`, `INTERNAL_SSR_SECRET`,
  `STORAGE_SIGNING_SECRET`:
  - With a terminal: `openssl rand -base64 32`
  - Without one: open any web page in Chrome, press F12, choose **Console**, paste the line below and press Enter.
    Copy the text it prints (without the quotes). Nothing is sent anywhere.

    ```js
    btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    ```
- **Hex secret (32 bytes)**, for `APP_DB_PASSWORD` and `CRON_SECRET` (letters and digits only, safe inside a
  database address):
  - With a terminal: `openssl rand -hex 32`
  - Without one (browser console as above):

    ```js
    [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')
    ```
- **Demo password** (`DEMO_PASSWORD`): a password you choose for the demo accounts, at least 12 characters, and not
  `Password123!`. You will give it to testers.

Paste secrets only into Vercel's env var screen. Never into chat, email, GitHub or a document.

## Step-by-step (in this order)

### 1. Create the API project

1. Vercel → **Add New… → Project** → pick the same GitHub repository (RepairOS).
2. **Project Name**: `repairos-api` (any name; its address becomes `https://repairos-api.vercel.app` or similar).
3. **Root Directory**: click **Edit**, choose `apps/api`.
4. **Framework Preset**: **Other**. Leave Build/Install/Output settings on their defaults: the file
   `apps/api/vercel.json` sets them (install at the repository root, build with turbo, migrations, functions, cron).
5. Under **Build and Deployment**, keep **"Include files outside the root directory in the Build Step"** turned on
   (the default). The API uses shared code from `packages/`.
6. **Node.js Version**: 22.x (also pinned in `package.json`).
7. Click **Deploy**. This first deploy **will fail** ("Missing required environment variable …"): that is expected,
   the settings come next.

### 2. Add the database (Neon)

1. Vercel → **Storage** (or **Marketplace**) → **Neon** → **Create** / **Install**. Free plan is fine. Region: the one
   closest to you (keep everything in the same region, e.g. Washington D.C. `iad1`).
2. **Connect** it to the **repairos-api** project (Production and Preview). Vercel then adds `DATABASE_URL`
   (pooled), `DATABASE_URL_UNPOOLED` (direct) and a few more `PG…` variables to that project by itself.
3. Do not connect Neon to the web project; the web app never talks to the database.
4. **Check the database roles once (SEC-11, review S6).** The migrations create two `NOLOGIN` roles: `repairos_owner`
   (owns the tables, cannot bypass row-level security) and `repairos_definer` (owns the SECURITY DEFINER functions,
   `BYPASSRLS`). Creating a `BYPASSRLS` role needs a login that has `BYPASSRLS` itself. In the Neon console → **SQL
   Editor**, as the owner role that `DATABASE_URL` uses (usually `neondb_owner`), run
   `SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user;`
   - `rolbypassrls` is `t`: nothing to do.
   - `rolbypassrls` is `f`: from a role that has it, run once
     `CREATE ROLE repairos_definer NOLOGIN NOSUPERUSER BYPASSRLS; GRANT repairos_definer TO neondb_owner;`
     (use your owner role's name). If no role in the project has `BYPASSRLS`, ask Neon support before the first
     production deploy. Without the role the migration stops with
     `SEC-11: role … cannot create repairos_definer with BYPASSRLS` rather than deploy without the protection.
   The backup job's `BACKUP_DATABASE_URL` must be a login with `BYPASSRLS` too (`pg_dump` refuses a dump that RLS
   would filter). Details: `packages/db/README.md`, "Database roles".

### 3. Add Redis

1. Vercel → **Marketplace** → **Redis** (by Redis Cloud) → **Install**. Free plan is fine; same region.
2. **Connect** it to **repairos-api**. Vercel adds `REDIS_URL` (`redis://…` or `rediss://…`, both work).

### 4. Add photo storage (private Blob)

1. Vercel → **Storage** → **Create** → **Blob**. Name it e.g. `repairos-staging-files`, access **Private**.
2. **Connect** it to **repairos-api** (Production and Preview). Vercel adds `BLOB_READ_WRITE_TOKEN`.
3. Nothing else: no CORS rule is needed, because browsers never fetch from Blob directly. They load images through
   the API, which checks a signed, 5-minute link and then streams the file.

### 5. Environment variables of the API project (repairos-api)

Settings → Environment Variables. Tick **Production** for every row (and **Preview** too if you want preview
deployments of the API to start; they never change the database, see "Previews" below).

| Name | Required | Example / format | Where it comes from |
|---|---|---|---|
| `NODE_ENV` | yes | `production` | type it |
| `REPAIROS_ENV` | yes | `staging` | type it. This is what allows staging without email/SMS and the demo data |
| `DATABASE_URL` | yes | `postgresql://neondb_owner:…@ep-…-pooler…neon.tech/neondb?sslmode=require` | added by Neon (step 2) |
| `DATABASE_URL_UNPOOLED` | yes | same without `-pooler` | added by Neon (step 2). Used only by migrations |
| `APP_DB_PASSWORD` | yes | 64 hex characters | **hex secret**. The password of the app's own limited database user (`repairos_app`); the build creates/updates it |
| `REDIS_URL` | yes | `rediss://default:…@redis-….cloud.redislabs.com:12345` | added by the Redis integration (step 3) |
| `BETTER_AUTH_SECRET` | yes | 44 characters ending in `=` | **base64 secret**. Signs sign-in sessions. Changing it signs everyone out |
| `FIELD_ENCRYPTION_KEY` | yes | 44 characters ending in `=` | **base64 secret**. Encrypts device passcodes and public links. **Never change it** once data exists (old passcodes could not be read) |
| `INTERNAL_SSR_SECRET` | yes | 44 characters | **base64 secret**. **The same value** goes on the web project (step 7) |
| `CRON_SECRET` | yes | 64 hex characters | **hex secret**. Vercel sends it to our daily job; anyone without it gets "Not authorized" |
| `APP_URL` | yes | `https://repair-os-two.vercel.app` | the **web** project's production URL (no `/` at the end). Sign-in only works from this address |
| `PUBLIC_WEBHOOK_BASE_URL` | yes | `https://repair-os-two.vercel.app` | same as `APP_URL` (used for "unsubscribe" links in emails) |
| `TRUST_PROXY` | yes | `1` | type it (how the API finds the visitor's IP behind Vercel; see `docs/ARCHITECTURE.md` "Client IP") |
| `EMAIL_PROVIDER` | yes | `disabled` | type it. Emails are not sent; testers read them on the Outbox page |
| `MESSAGING_SMS_PROVIDER` | yes | `none` | type it (no SMS) |
| `MESSAGING_WHATSAPP_PROVIDER` | yes | `none` | type it (no WhatsApp) |
| `STORAGE_PROVIDER` | yes | `vercel-blob` | type it |
| `BLOB_READ_WRITE_TOKEN` | yes | `vercel_blob_rw_…` | added by Blob (step 4) |
| `STORAGE_SIGNING_SECRET` | yes | 44 characters | **base64 secret**. Signs the 5-minute photo links |
| `STORAGE_MAX_UPLOAD_BYTES` | yes | `4194304` | type it (4 MB: Vercel refuses bigger requests; the app shrinks photos below this) |
| `DEMO_SEED` | first deploy only | `1` | type it to load the demo shops; **delete it after the first successful deploy** (otherwise every deploy resets the demo shops) |
| `DEMO_PASSWORD` | with `DEMO_SEED` | 12+ characters | **demo password**. Every demo account signs in with it |
| `LOG_LEVEL` | no | `info` | `debug` for more detail in the logs |
| `DATABASE_POOL_SIZE` | no | `3` | database connections per function instance (default 3 on Vercel, 10 elsewhere; see "Database pool size" below). The startup log shows `Database pool: connection_limit=…` |
| `BILLING_PROVIDER` | no | `fake` | `fake` (default on staging: Subscribe works without Stripe) or `none` (billing off: every shop complimentary). Production requires `stripe` with `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (test-mode keys only on staging). Replaces `BILLING_ASSUME_PAID` (delete it: production refuses to start while it is set) |
| `FLAGS_FORCE_ON` | to test ticket imports | `import.openTickets` | type it to turn on open-ticket import for every staging shop (staging ignores `IMPORT_OPEN_TICKETS`); remove it to go back to the per-shop flag. Comma-separated for more flags. Needs a redeploy |

Do **not** set `RESEND_API_KEY`, `TWILIO_*`, `S3_*`, `R2_*`, `QUEUE_TRANSPORT` (it is automatic on Vercel) or `PORT`.

### 6. Deploy the API

1. repairos-api → **Deployments** → newest → **⋯ → Redeploy**.
2. The build log should show, in order: the turbo build, `prisma migrate deploy` ("All migrations have been
   successfully applied"), `[sync-app-role] SEC-11 owners and FORCE RLS in place`, `[sync-app-role] repairos_app
   password set`, then the seed lines ending with
   `[seed] done. Every demo user signs in with DEMO_PASSWORD.`
3. Open `https://<your-api-address>/api/health`. You should see `{"status":"ok","db":"up","version":"0.1.0"}`.
4. Settings → Environment Variables → **delete `DEMO_SEED`** (keep `DEMO_PASSWORD` or delete it too; it is only read
   by the seed).

### 7. Point the web project at the API

repair-os (the web project) → Settings → Environment Variables (Production, and Preview if you test previews):

| Name | Required | Example | Where it comes from |
|---|---|---|---|
| `API_URL` | yes | `https://repairos-api.vercel.app` | the **API** project's production URL (no `/` at the end) |
| `INTERNAL_SSR_SECRET` | yes | 44 characters | **the same value** as on the API project |
| `NEXT_PUBLIC_DEV_OUTBOX` | yes (staging) | `1` | type it: turns on the **Outbox** page where testers read emails |

Do not set `NODE_ENV` on the web project (Next.js sets it).

Optional (Sprint 7), all baked in at build time, so redeploy after changing them:

| Name | Example | Meaning |
|---|---|---|
| `NEXT_PUBLIC_SENTRY_DSN` | `https://…@o….ingest.de.sentry.io/…` | browser error reports (app pages only; no Session Replay) |
| `SENTRY_DSN` | same project's DSN | web server errors (Next instrumentation) |
| `NEXT_PUBLIC_POSTHOG_KEY` / `NEXT_PUBLIC_POSTHOG_HOST` | `phc_…` / `https://eu.i.posthog.com` | product analytics, app pages only, fixed event list |
| `NEXT_PUBLIC_STATUS_PAGE_URL` | `https://status.example.com` | status page link (hidden when unset) |
| `CSP_MODE` | `enforce` | Content-Security-Policy on app pages: report-only until set (public and print pages always enforce) |
| `CSP_REPORT_SAMPLE_RATE` | `0.1` | share of CSP violation reports sent to Sentry |

Then **Redeploy** the web project. `API_URL` is read while the web app is **built** (Next.js bakes the forwarding
address in), so **every change to `API_URL` needs a redeploy** of the web project.

Leave the web project's build settings as they are: Vercel detects Turborepo and builds `@repairos/web` with the
packages it uses. Node.js 22.x is pinned in `apps/web/package.json` (the project currently defaults to 26.x).

### 8. Smoke test (5 minutes)

1. `https://<api-address>/api/health` → `"status":"ok"`, `"db":"up"`, `"redis":"up"` (`"cron"` says
   `unknown` until the first daily run). Since Sprint 7 the build `version` is shown only to internal callers (SEC-18):
   `curl -H "X-RepairOS-Internal: $INTERNAL_SSR_SECRET" …/api/health`.
2. Open the web app's production URL → the sign-in page loads (no "We couldn't load RepairOS").
3. Sign in as `owner@demo.test` with your `DEMO_PASSWORD`. A blue banner says **"Staging: emails and SMS are not
   sent"**. You see the "Demo Phone Repair" shop with tickets.
   Other demo accounts: `manager@demo.test`, `frontdesk@demo.test`, `tech@demo.test`, `owner.uk@demo.test` (UK
   shop), `owner.pk@demo.test` (Pakistan shop); all use `DEMO_PASSWORD`.
4. **Check-in**: New ticket → new customer → device → issue → Create. The ticket opens.
5. **Photo**: on the ticket, add a photo (a phone picture is fine). It uploads and shows a thumbnail; click it to see
   it full size.
6. **Print**: Print → intake receipt → the preview shows the shop details and the ticket.
7. **Public status link**: on the ticket, copy the customer status link and open it in a private window: it shows
   the status without signing in.
8. **Emails**: Settings → Staff → invite someone (any address). Click **Open outbox** in the banner: the invite email
   is listed, with its link.

## How background work runs (for the tech lead)

- Every write that creates ticket events (check-in, status change, quote) asks for a **notification tick** through
  Vercel Queues (topic `repairos-notify`). The tick plans messages and schedules **one** delayed tick for the next due
  moment (60 s grace, quiet hours, retries); ready messages go to `repairos-messages`, each sent at most once (the row
  is claimed before the provider call). Emails go to `repairos-email` (3 attempts).
- Consumers: `apps/api/api/queues/{notify,messages,email}.js` (configured in `apps/api/vercel.json`).
- Daily at 03:17 UTC, Vercel Cron calls `/api/cron/daily` (Bearer `CRON_SECRET`): passcode sweep, idempotency and
  webhook purges, storage clean-up, and a catch-up tick. On Pro, add `{ "path": "/api/cron/notify", "schedule":
  "*/5 * * * *" }` to `crons` as a safety net.
- Locally nothing changes: `pnpm dev` runs `apps/worker` with BullMQ (`QUEUE_TRANSPORT` defaults to `bullmq` off
  Vercel).

## Database pool size (PERF-06)

Every API and worker process opens at most `connection_limit` database connections (Prisma's pool). The value is, in
order: `connection_limit` in the database URL if present, else `DATABASE_POOL_SIZE` (1 to 100; a bad value stops the
start), else **10** for a long-running process and **3** on Vercel Functions (`VERCEL=1`). Prisma's own default
(`num_cpus × 2 + 1`) is never used. Each process logs the value once at startup, without host or credentials:
`Database pool: connection_limit=3 (default for Vercel Functions (VERCEL=1); set DATABASE_POOL_SIZE to change)`.

**Rule: (instances × pool size, summed over the API and the worker) ≤ the pooler's server pool** (PgBouncer
`default_pool_size`; on Neon the pooler's per-endpoint limit for the compute size; without a pooler, Postgres
`max_connections` minus headroom for migrations and admin). On Vercel every warm function instance has its own pool,
so the instance count is what scales: with Fluid compute and N concurrent instances at the peak, N × 3 must fit.
Going over does not fail fast: in the load test it caused a stall where every request waited for a connection
(loadtest/RESULTS.md, Run 2). Requests that cannot get a connection in time answer 503 with `Retry-After`.

## Previews and redeploys

- Database migrations and the demo seed run **only on production deployments** of the API (`VERCEL_ENV=production`).
  Preview deployments (pull requests) build and start but never change the database.
- Sign-in works only on the web app's production URL (`APP_URL`). Preview URLs of the web app are also behind
  Vercel's login (Deployment Protection), which is fine for staging.
- Leave **Deployment Protection** on its default ("Standard Protection"): it protects preview links but not the
  production URLs. If you ever switch it to "All Deployments", the web app can no longer reach the API.

## Wait for CI before deploying

So that code that fails the checks never goes live: in **each** project, Settings → **Deployment Checks** → **Add
Checks** → choose the GitHub check **checks** (the job of the "CI" workflow, `.github/workflows/ci.yml`; it appears once CI has run on `main`
at least once). Vercel then still builds every push, but only promotes a production deployment to the live URL once CI
has passed. CI itself needs no Vercel token: Vercel deploys from GitHub by itself.

## Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| Web app: **"We couldn't load RepairOS"** | The web app cannot reach the API | Check `API_URL` on the web project (the API's production URL, `https://`, no `/` at the end), then **redeploy the web project**. Open `<API_URL>/api/health` to check the API itself |
| `/api/health` answers **503** "The API could not start" | A setting is missing or wrong | API project → **Logs** (or Deployments → the deployment → **Functions** logs). The first error names it, e.g. `Missing required environment variable CRON_SECRET: QUEUE_TRANSPORT=vercel …` or `INTERNAL_SSR_SECRET must be set to at least 32 random characters` |
| Log: `Missing required environment variable APP_DATABASE_URL (or APP_DB_PASSWORD with DATABASE_URL …)` | `APP_DB_PASSWORD` not set, or Neon not connected | Add it (step 5) and redeploy |
| Log: `Missing required environment variable RESEND_API_KEY and EMAIL_FROM` or `EMAIL_PROVIDER=disabled is only allowed with REPAIROS_ENV=staging` | `REPAIROS_ENV` or `EMAIL_PROVIDER` missing/misspelled | `REPAIROS_ENV=staging`, `EMAIL_PROVIDER=disabled` |
| Log: `Missing required environment variable MESSAGING_SMS_PROVIDER` | SMS setting missing | `MESSAGING_SMS_PROVIDER=none`, `MESSAGING_WHATSAPP_PROVIDER=none` |
| Log: `Missing required environment variable BLOB_READ_WRITE_TOKEN` / `STORAGE_SIGNING_SECRET` | Blob store not connected, or secret missing | Step 4 / step 5 |
| Log: `Refusing to start: Redis rejected EXPIRE NX` or a Redis connection error | Wrong `REDIS_URL` or the Redis database is paused | Reconnect the Redis integration; it must be Redis 7 or later |
| Log: `password authentication failed for user "repairos_app"` | `APP_DB_PASSWORD` changed but the API was not rebuilt on production | Redeploy the API (production): the build sets the new password |
| Build log: `SEC-11: role … cannot create repairos_definer with BYPASSRLS` | The migrating login cannot create a `BYPASSRLS` role | Step 2.4: create `repairos_definer` once, then redeploy |
| Build log (seed): `new row violates row-level security policy` | The migrating login has no `BYPASSRLS`, so the demo seed is subject to RLS like everyone else | Seed from a login with `BYPASSRLS`, or leave `DEMO_SEED` unset (packages/db/README.md, "Database roles") |
| Build log: `Migrations need a direct (unpooled) connection` | `DATABASE_URL_UNPOOLED` missing | Reconnect Neon to the API project |
| Build log: `SeedRefusedError: …` | `DEMO_SEED=1` without `REPAIROS_ENV=staging` or with a short `DEMO_PASSWORD` | Fix the variable named in the message |
| Sign-in fails with "Invalid origin" / cookies not kept | You are on a preview URL, or `APP_URL` is not exactly the address in the browser | Use the production URL; fix `APP_URL` (no `/` at the end) and redeploy the API |
| Photo upload fails with "too large" | The original is very big and the browser could not shrink it | Try again from the camera button; the limit is 4 MB per photo after shrinking |
| Photos don't show | `STORAGE_SIGNING_SECRET` changed (old links stop working for 5 minutes) or Blob token missing | Reload the page; check step 4 |
| Banner missing | `REPAIROS_ENV` not `staging` on the API | Fix and redeploy the API |
| Outbox page is "Not found" | `NEXT_PUBLIC_DEV_OUTBOX=1` missing on the web project (needs a web redeploy) | Add it and redeploy the web project |
| Daily jobs not running | Cron needs a production deployment and `CRON_SECRET` | API project → **Settings → Cron Jobs** shows `/api/cron/daily`; "Run" there to test |

## Billing with Stripe (Sprint 6)

Staging runs `BILLING_PROVIDER=fake` with no Stripe keys: Subscribe opens an in-app test checkout and the test controls
on Settings → Billing move the clock. To try real Stripe on staging (test mode only, `sk_test_…`; the API refuses
`sk_live_…` with `REPAIROS_ENV=staging`), or in production:

1. Stripe dashboard → **Developers → API keys**: copy the secret key into `STRIPE_SECRET_KEY`.
2. Create the products and prices once from a machine with the key in `.env`: `pnpm billing:stripe-setup`. It is
   idempotent: prices are found by lookup key, kept when unchanged, and replaced (new price takes the lookup key, the
   old one is archived) when an amount changes. It also configures the Customer Portal (cancel at period end, payment
   method, invoices, billing address, tax ID). The API refuses to start with `BILLING_PROVIDER=stripe` if any lookup key
   is missing and names it.
3. **Developers → Webhooks → Add endpoint**: `https://<api host>/api/billing/webhooks/stripe` with the events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
   `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`,
   `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`
   (`STRIPE_HANDLED_EVENTS` in `packages/contracts`; others are acknowledged and ignored). Copy its signing secret into `STRIPE_WEBHOOK_SECRET`.
4. **Settings → Billing → Subscriptions and emails → Manage failed payments**: Smart Retries over 2 weeks, then
   **mark the subscription as unpaid** (story B9.4; not "cancel": an unpaid subscription keeps the customer's plan and
   seats, and paying the open invoice from the portal reactivates it). The app's 14-day grace matches the retries;
   UNPAID is read-only (`PAYMENT_FAILED`) until the invoice is paid. Also turn on the customer emails for failed
   payments and expiring cards. `pnpm billing:stripe-setup` can't set these (Stripe has no API for them): set them by
   hand in test mode and again in live mode.
5. Set `BILLING_PROVIDER=stripe` and redeploy. On an environment that ran with `fake` before (staging), run
   `pnpm billing:clear-fake --note "switched to Stripe test mode"` with that environment's `.env` right after the
   redeploy: Stripe doesn't know the fake customer and subscription ids, so Subscribe and the portal would fail for
   those shops until they are cleared. `STRIPE_AUTOMATIC_TAX=1` only once Stripe Tax is set up (R3).

Every webhook is checked against the raw body and the signing secret (wrong or older than 5 minutes → 400), stored by
event id before anything else (a repeat is a no-op), and applied by re-reading the subscription from Stripe, so
out-of-order deliveries are safe. The daily cron (`/api/cron/daily`) re-syncs stale shops, sends the trial emails and
records trial/grace/complimentary endings.

Support actions (each writes an audit entry with actor "system" and your note; run with the target environment's
`.env`):

| Command                                                        | What it does                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `pnpm billing:comp --shop <id> --until 2027-06-30 --note "…"`  | Complimentary access until the date (refused while a live subscription exists) |
| `pnpm billing:extend-trial --shop <id> --days 7 --note "…"`    | Extends the trial by 1–30 days and re-arms the trial emails                    |
| `pnpm billing:sms-credits --shop <id> --adjust 500 --note "…"` | Adds (or with a negative number removes) SMS credits                           |
| `pnpm billing:sync --shop <id>`                                | Re-reads the subscription from the provider                                    |
| `pnpm billing:clear-fake [--shop <id>] --note "…"`             | After switching an environment from `BILLING_PROVIDER=fake` to `stripe`: clears the fake `fcus_…` / `fsub_…` ids (all shops, or one). A fake-paid shop goes back to its trial (read-only if the trial ended) and subscribes for real; complimentary shops stay complimentary |

## Going to production later

Production is a separate pair of projects (or a Vercel custom environment) with `REPAIROS_ENV=production` (or unset):
the API then **refuses to start** without Resend (`RESEND_API_KEY`, `EMAIL_FROM`, `RESEND_WEBHOOK_SECRET`) or without
`BILLING_PROVIDER=stripe` and both Stripe keys (see "Billing with Stripe"), and the demo seed is impossible. Never copy `DEMO_SEED`, `EMAIL_PROVIDER=disabled` or staging secrets to production, and move
to the Pro plan first.

## Production (Sprint 7 §6.7)

**Nothing here is done without the tech lead's explicit go-ahead.** The launch go/no-go is
[`docs/LAUNCH-CHECKLIST.md`](LAUNCH-CHECKLIST.md).

### Projects and plan
- A separate pair of Vercel projects (`repairos-api-prod`, `repairos-web-prod`) or a Vercel custom environment, on
  the **Pro** plan. Production Neon project (plan with ≥ 7 days of point-in-time restore, P5), production Redis and
  a private Blob store, all in **one region** (the same region as the functions).
- **Fresh secrets** for every value (docs/security/secrets-inventory.md). Nothing is copied from staging.

### API variables (in addition to steps 5 and 7 above)

| Name | Production value |
|---|---|
| `REPAIROS_ENV` | unset or `production` (not `staging`) |
| `BILLING_PROVIDER` | `stripe` with live keys (P3), and `BILLING_ASSUME_PAID` unset |
| `EMAIL_PROVIDER` | unset (Resend), with `RESEND_API_KEY`, `EMAIL_FROM` on the verified domain, `RESEND_WEBHOOK_SECRET` |
| `MESSAGING_SMS_PROVIDER` / `MESSAGING_WHATSAPP_PROVIDER` | `none` until messaging is live (P3) |
| `DEMO_SEED`, `DEMO_PASSWORD` | **not set** |
| `SENTRY_DSN` | the API/worker Sentry project's DSN (EU region) |
| `SENTRY_TRACES_SAMPLE_RATE` | leave unset (0.1 in production) |
| `SLOW_QUERY_MS` | `200` (default) |
| `DATABASE_POOL_SIZE` | leave unset on Vercel (3 per function instance) unless the pooler budget says otherwise ("Database pool size" above); set it explicitly (e.g. `10`) for a long-running API or worker on Railway/ECS, sized so instances × value ≤ the pooler's server pool |
| `TRUST_PROXY` | leave unset on Vercel (the platform header is used) |
| `SIGNUP_MODE`, `SITE_PUBLIC`, `PRICES_CONFIRMED` | per the launch decision (beta-ops stories) |

Web: as in step 7 (no `NEXT_PUBLIC_DEV_OUTBOX`), plus the Sentry/PostHog/status variables above and
**`CSP_MODE=enforce`**. Do this on staging first, under the full e2e suite, then in production.

### Crons
Daily `/api/cron/daily`. On Pro, also hourly `/api/cron/hourly` (see "Crons and the plan" above). The daily run
writes a heartbeat to Redis, and `/api/health` reports `"cron":"stale"` (HTTP 503, status `degraded`) when it is
more than 26 hours old.

### Monitoring
- **Sentry** (P4): one organisation in the **EU region**, projects `repairos-api` (API + queue consumers + worker)
  and `repairos-web` (server + browser). Alert rules: a new issue in production emails the tech lead; an error-rate
  spike; `ALERT …` messages (at most one per kind per minute per process). Session Replay stays off.
- **PostHog** (P4): EU cloud project; the tech lead builds the success-metric dashboards (no code).
- **Uptime** (P4, e.g. Better Stack or UptimeRobot free tier): checks every 1–5 min with a 10 s timeout, alerting
  after **2 consecutive failures** (cold starts):
  1. `https://<api>/api/health`: expects HTTP 200 and the body `"status":"ok"`.
  2. The marketing home `/` and the sign-in page `/sign-in`.
  3. The **canary** public status page `https://<web>/s/<canary token>`: expects 200.
  4. A heartbeat monitor for the nightly backup (`BACKUP_HEARTBEAT_URL`, expected every 24 h).
  Alerts go by email and SMS to the tech lead. The provider's hosted status page (e.g. `status.<domain>`) goes in
  `NEXT_PUBLIC_STATUS_PAGE_URL`.

### Canary shop
After the first production deploy, create an internal shop "RepairOS canary" (COMPLIMENTARY via
`pnpm billing:comp`, owner = the tech lead's work address), with one ticket whose customer status link is the uptime
check above. After every production deploy, run the smoke test (step 8) **in the canary shop only**, never in a
pilot's shop.

### Backups
Neon PITR plus the nightly encrypted dump (`.github/workflows/backup.yml`). Setup, the restore drill and the real
restore are in [`docs/runbooks/backup-restore.md`](runbooks/backup-restore.md).

