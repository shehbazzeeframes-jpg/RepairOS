# @repairos/db

Prisma schema, migrations, seed and the tenant-scoped client for RepairOS.

## Commands

| From the repo root | What it does |
|---|---|
| `pnpm db:migrate` | `prisma migrate deploy` + `prisma generate` + `app_secure_schema()` (SEC-11 owners and FORCE RLS) + set the `repairos_app` password from `APP_DATABASE_URL` |
| `pnpm db:seed` | Idempotent dev seed (see below) |
| `pnpm db:seed:perf` | Perf dataset (50k customers, 100k tickets) in the dev/scratch DB; NOT part of `db:seed` (see `PERF.md`) |
| `pnpm --filter @repairos/db seed:perf:s6` | Sprint 6 perf rows on top of `db:seed:perf` (invoices, sessions, parts, stock); `perf:explain:s6` prints the plans (see `PERF-S6.md`) |
| `pnpm --filter @repairos/db perf:explain` | EXPLAIN ANALYZE of the list/search queries on that dataset, as the app role |
| `pnpm --filter @repairos/db migrate:dev` | Create/apply a new migration while developing (`prisma migrate dev`) |
| `pnpm --filter @repairos/db generate` | Regenerate the Prisma client (also runs on `pnpm install`) |

All scripts read the root `.env`.

### Seed

Every demo user's password is `Password123!`.

| Shop | Country | Users |
|---|---|---|
| Demo Phone Repair | US | `owner@demo.test` (Owner), `manager@demo.test` (Manager), `frontdesk@demo.test` (Front desk), `tech@demo.test` (Technician), `former@demo.test` (Technician, **deactivated**: sees the "access removed" state) |
| Lahore Mobile Clinic | PK | `owner.pk@demo.test` (Owner) |
| Camden Phone Fix | GB | `owner.uk@demo.test` (Owner) — Sprint 3 |

The US shop also gets a pending invite for `new.hire@demo.test` (its token is random and unknown: use
"Resend" or "Copy invite link" to get a working link), about two weeks of time entries (one 14h45m
"Long shift", one closed on deactivation, one manual correction) and the audit events of those actions.
Seed-owned time entries, invites and audit events are recreated on every run.

The PK shop is a second tenant for isolation testing (its owner is not a member of the US shop).

Sprint 2 (`src/seed-tickets.ts`): both shops get the default ticket statuses and settings, then demo repair data:
36 customers / 45 devices / 44 tickets (T-1001 to T-1044) in the US shop and 8 / 9 / 9 in the PK shop, across every
status (incl. overdue, urgent, unassigned, a deactivated assignee, cancelled with a reason, two warranty tickets),
with issues, checklists, accessories, notes and timeline events. US phones are fictional `555-01xx` numbers, PK
phones `+92 3xx`. With a valid `FIELD_ENCRYPTION_KEY`, PIN/pattern devices get an encrypted passcode (try "Show
passcode" on an open ticket). **Re-running replaces all customers, devices and tickets of these two shops** and
resets their ticket counter to 1001.

Sprint 3 A (`src/seed-pricing.ts`): every demo shop gets a realistic price list (e.g. iPhone 13 screen $199 / £179 incl.
VAT / Rs 24,999), parts with costs and linked default parts, quote and print settings, sample terms v1, and lines on
its first open tickets (amounts from the contracts tax engine, as the API stores them). The US shop also has one quote
(Q1, copied link) awaiting approval. Re-running replaces the price list, parts and lines of these shops.

## Database roles

| Env var | Role | Used by | RLS |
|---|---|---|---|
| `DATABASE_URL` | migrating login (`repairos` locally, `neondb_owner` on Neon) | migrations, seed | bypassed only if the login itself is superuser/`BYPASSRLS`; otherwise enforced (it reaches the tables as a member of `repairos_owner`) |
| `APP_DATABASE_URL` | `repairos_app` | API, worker, support CLIs | **enforced** |
| none (`NOLOGIN`) | `repairos_owner` | owns every table in `public` except `_prisma_migrations` | **enforced** (FORCE, no `BYPASSRLS`) |
| none (`NOLOGIN`) | `repairos_definer` | owns every `SECURITY DEFINER` function in `public` | bypassed (`BYPASSRLS`): the functions filter by shop themselves |

**SEC-11 (review S6).** Every tenant table and `shops` has `FORCE ROW LEVEL SECURITY`, and its owner is
`repairos_owner` (`NOLOGIN NOSUPERUSER NOBYPASSRLS`), so the table owner sees no tenant row without `app.shop_id`
(and only that shop's rows with it). The SECURITY DEFINER functions (cross-shop jobs, token lookups, search, erase)
need every shop, so they belong to `repairos_definer` (`NOLOGIN BYPASSRLS`); the allow-list with reasons is in
`apps/api/test/schema.test.ts`, which also proves that `repairos_owner`, and a non-bypass login that is a member of it,
read zero rows of every tenant table. Migration `20270104090000_sec11_force_rls_roles` creates both roles if missing,
grants the migrating login membership (`INHERIT` on `repairos_owner`, `SET` only on `repairos_definer`; role
attributes such as `BYPASSRLS` are never inherited), and creates `app_secure_schema()`. `scripts/sync-app-role.ts`
calls `app_secure_schema()` after every `prisma migrate deploy`, so tables and DEFINER functions added by later
migrations get the same owners and FORCE. A new tenant table still needs its own `ENABLE ROW LEVEL SECURITY` and
policy in its migration.

A **superuser or `BYPASSRLS` login always bypasses RLS**, FORCE or not (local Docker's `repairos`). That is why the
API, the worker and the support CLIs use `repairos_app`, and why the owner URL is for migrations and the seed only.

**Hosted Postgres (Neon and similar).** Creating a `BYPASSRLS` role needs a superuser or, on PostgreSQL 16+, a
`CREATEROLE` role that has `BYPASSRLS` itself. Check the migrating login first:
`SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user;`
- `rolbypassrls` or `rolsuper` true: nothing to do, the migration creates the roles.
- otherwise: create `repairos_definer` once from a role that has `BYPASSRLS` (on Neon, the SQL editor as a
  `neon_superuser` member that has it, or ask Neon support):
  `CREATE ROLE repairos_definer NOLOGIN NOSUPERUSER BYPASSRLS; GRANT repairos_definer TO <migrating login>;`
  Without it the migration stops with `SEC-11: role … cannot create repairos_definer with BYPASSRLS` (error 42501)
  instead of leaving FORCE off. Re-run `pnpm db:migrate` afterwards.
- A migrating login without `BYPASSRLS` is subject to RLS on the tenant tables. The dev/staging seed then needs a
  bypass login (or `SET ROLE repairos_definer` in its session); migrations that backfill tenant rows must
  `SET LOCAL ROLE repairos_definer` around the backfill.
- **Backups** (`scripts/ops/backup.sh`, `BACKUP_DATABASE_URL`) need a login with `BYPASSRLS` (or superuser): FORCE
  now binds every other login, and `pg_dump` stops with "query would be affected by row-level security policy"
  rather than write a partial dump. A restore with `--no-owner` is followed by `pnpm db:migrate`, whose
  `app_secure_schema()` step puts the owners back.

The migration `*_rls_app_role` creates `repairos_app` (`LOGIN NOSUPERUSER NOBYPASSRLS`, no password),
grants it `SELECT/INSERT/UPDATE/DELETE` on all tables (plus default privileges for tables created by later
migrations), revokes access to `_prisma_migrations`, and revokes `UPDATE/DELETE` on `audit_logs`
(append-only). `*_audit_log_restrict` revokes `DELETE` on `shops` (deleting a shop would cascade its data
away) and makes `audit_logs.shopId` `ON DELETE RESTRICT`, so audit history also blocks owner-role deletes. `scripts/sync-app-role.ts` (part of `db:migrate`) sets the role's password from
`APP_DATABASE_URL`, so the password lives only in `.env`. Roles are cluster-wide, so
`APP_DATABASE_URL` and `APP_DATABASE_URL_TEST` must use the same password.

The API calls `assertAppRole()` at startup and refuses to start if its role is a superuser, has
`BYPASSRLS`, or owns the `shops` table. `APP_DATABASE_URL` is required (no fallback to `DATABASE_URL`).

In production, run migrations as the owner role and give the API only `APP_DATABASE_URL`. If the
migration user cannot `ALTER ROLE`, set the password out of band and leave `APP_DATABASE_URL` unset
when running `db:migrate` (the sync step is skipped).

## Tenancy: two layers

Every Prisma model is classified in `src/models.ts` (a unit test fails on any unclassified model):

| Kind | Models | Scoped client behaviour |
|---|---|---|
| tenant | every model with a `shopId` field, **derived from the Prisma DMMF** (today: Location, Membership, TaxRate, AuditLog, Invitation, BusinessHours, TimeEntry, the 12 Sprint 2 tables and `TicketIdempotencyKey`) | `shopId` injected/enforced |
| shop | `Shop` | scoped by `id` |
| auth | `User`, `Session`, `Account`, `Verification` | `Session`/`Account`/`Verification` throw; `User` is read-only and limited to members of the current shop |
| global | none yet (`GLOBAL_MODELS`) | unchanged |

Auth tables are only touched through the base client, by Better Auth and the API's auth guard.

### 1. `forShop(shopId)` Prisma extension (application layer)

`src/scope-args.ts` rewrites the args of every operation on a tenant model:

- `where` gets `AND: [{ shopId }]` (or `{ id }` for `Shop`) on reads, counts, aggregates, updates,
  deletes and upserts. A caller filter on another shop is kept and ANDed, so it matches nothing.
- `create` / `createMany` / upsert `create` get `shopId` set; a different `shopId` or a `shop: { connect }`
  relation throws `TenantScopeError`.
- `update` data that tries to change `shopId` throws `TenantScopeError`.

A new model with `shopId` is scoped automatically. Give its table an RLS policy in the same migration
(the API test `test/schema.test.ts` fails if any table with a `shopId` column lacks RLS or a policy) and
add an isolation test. A model without `shopId` must be added to `AUTH_MODELS` or `GLOBAL_MODELS` on purpose.

### 2. Postgres Row-Level Security (backstop)

Each tenant table has `ENABLE ROW LEVEL SECURITY` and a policy
`"shopId" = app_current_shop_id()` (`USING` + `WITH CHECK`), where

```sql
app_current_shop_id() = NULLIF(current_setting('app.shop_id', true), '')
app_current_user_id() = NULLIF(current_setting('app.user_id', true), '')
```

Two extra read-only policies let a user see *their own* memberships and the shops they belong to
(needed for `/api/me` and the shop switcher before a shop is chosen):
`memberships_self_read` (`"userId" = app_current_user_id()`, any status, so `/api/me` can report
`accessRemoved`) and `shops_member_read` (only through an **ACTIVE** membership, Sprint 1 Risk #1).

`app_invitation_by_token_hash(hash)` is a `SECURITY DEFINER` function that maps an invite token hash to
`(id, shopId)` only, for the public invite page (no shop context yet). The API then reads the invite
through the scoped client for that shop.

### Partial unique indexes (hand-written SQL)

Prisma cannot express these, so they live only in the migrations. Keep them if a later
`prisma migrate dev` proposes dropping them:

| Index | Guarantees |
|---|---|
| `invitations_pending_email_key` | one PENDING invite per `(shopId, lower(email))` |
| `time_entries_one_open_key` | one open time entry (`clockOutAt IS NULL`) per `(shopId, userId)` |
| `tax_rates_default_goods_key` / `tax_rates_default_services_key` | one default goods / services rate per shop |
| `customer_phones_one_primary_key` / `customer_phones_one_whatsapp_key` | one primary and at most one WhatsApp phone per customer |
| `ticket_statuses_name_key` | status names unique per shop, case-insensitively |
| `tickets_ready_first_ready_idx`, `products_active_name_idx` | Sprint 6 polish: Ready tickets oldest first, product list by name (see `PERF-S6.md`) |
| `ticket_events_printed_idx` | PERF-01: "has this shop ever printed?" (dashboard Getting started) without scanning the shop's timeline (enum `=` cannot be an index condition under RLS) |
| `customers_active_name_idx`, `customers_active_last_visit_idx`, `devices_imei_idx`, `devices_serial_idx`, `devices_*_trgm_idx`, `tickets_warranty_idx` | partial query indexes (see `PERF.md`) |

`customers."searchText"` is a `GENERATED ALWAYS` column (Prisma: `@ignore`). `prisma migrate diff` reports it as
`ALTER COLUMN "searchText" DROP DEFAULT`: that is the generation expression; never apply it.

With no `app.shop_id` set, the app role sees **zero** tenant rows and cannot write any.

### How the settings are applied

The settings are transaction-local (`set_config(name, value, true)`, i.e. `SET LOCAL`), so they can never
leak to another request through the connection pool.

```ts
import { createPrismaClient, tenantDb, userTx } from '@repairos/db';

const prisma = createPrismaClient(process.env.APP_DATABASE_URL);
const db = tenantDb(prisma, { shopId, userId });

// Single operation: the extension wraps it in a batch transaction
//   [SELECT set_config('app.shop_id', ...), <query>]
await db.client.taxRate.findMany();

// Several operations, atomically: set_config runs once, then fn(tx).
// AsyncLocalStorage holds the transaction: inside fn, `db.client` (and any tenantDb for the same shop)
// is routed to `tx`, so it sees the uncommitted writes and rolls back with them.
await db.tx(async (tx) => {
  await tx.location.create({ data: { shopId, name: 'Main' } });
  await tx.auditLog.create({ data: { shopId, action: 'x', entityType: 'Shop', entityId: shopId } });
});

// Cross-shop reads for one user (memberships list), no shop selected:
await userTx(prisma, userId, (tx) => tx.membership.findMany({ where: { userId } }));
```

`db.client` exposes model delegates only: `$transaction`, `$queryRaw*`, `$executeRaw*`, `$extends`,
`$connect`/`$disconnect` throw (`$transaction` on an extended client is not atomic, because every op is
wrapped in its own batch transaction on its own connection). Use `db.tx` for transactions and raw SQL.

`forShop(shopId)` is still exported as the low-level extension, but application code should use `tenantDb`.

### Known limits

- Nested writes (`shop.create({ data: { locations: { create: [...] } } })`) and `include`d relations are
  not rewritten by the extension; RLS still enforces them. Prefer flat, explicit writes.
- `$queryRaw` / `$executeRaw` bypass the extension; inside `db.tx` RLS still applies.
- A batch-wrapped single operation (a `db.client` call outside `db.tx`) is `BEGIN` / `set_config` / query / `COMMIT`:
  four round trips and a pool checkout of its own (PERF-01 below). Request paths use `db.tx`.
- Referential-integrity checks bypass RLS by design in Postgres (FKs to `shops` always validate).

## PERF-01: one transaction per request (Sprint 7 load test)

Under load (50 req/s, a small pool behind PgBouncer in transaction mode) every `db.client` call outside `db.tx` queued
for a connection of its own, which gave P2024/P2028 "Unable to start a transaction in the given time" errors and
sessions left idle in transaction. The fix keeps the tenant mechanism exactly as it is and changes how often it is
paid for:

- **`$allOperations` outside `tx()` stays a batch transaction** `[set_config, query]`. It is the only safe form: the
  settings must be `SET LOCAL` (a session-level `SET` would stay on a pooled connection, and PgBouncer in transaction
  mode hands the server connection to another client after each transaction), and `set_config(..., true)` only lasts
  until the end of the transaction, so it cannot be sent in autocommit before the query. Prisma has no way to put the
  two in one statement. So the out-of-`tx` path cannot get cheaper, and the hot paths simply do not use it.
- **Hot paths run in one scoped `tx()`** (reads included); the queries inside are issued together (`Promise.all`) so
  the connection is not left waiting on the event loop between them. Do not run two transactions of one request in
  parallel (that doubles the connections a request holds) and never open a second transaction while one is open.
- `tenantDb(..., { onStandalone })` reports every scoped call that ran outside `tx()`; the API counts them
  (`PrismaService.standaloneOps`) and `apps/api/test/perf-round-trips.test.ts` requires zero on the hot paths, with
  budgets for statements, round trips and transactions per route.
- **`sessionWithMemberships(base, token)`** (`src/session-auth.ts`): the auth guard's session, user and memberships in
  one batch transaction. The first statement reads the session and user and sets `app.user_id` to the session's own
  user (`SET LOCAL`); the second reads `memberships` under RLS with that user (as `userTx`). No session row → no
  `set_config` → the second statement sees nothing.
- Index `ticket_events_printed_idx` (partial, `type = 'printed'`): the dashboard checklist's "ever printed?" check.

## Sprint 3 B: messaging/public

Migration `20261211090000_sprint3_messaging_public` (schema section "Sprint 3 B: messaging/public"):

| Table | Kind | Notes |
|---|---|---|
| `shop_messaging_settings`, `messaging_accounts`, `notification_templates`, `shop_whatsapp_template_statuses`, `messages`, `sms_usage_months`, `public_ticket_links`, `notification_outbox`, `ticket_notification_states` | tenant (RLS + isolation tests in `apps/api/test/isolation-sprint3b.test.ts`) | status/channel columns are text + CHECK |
| `whatsapp_template_library` | global (read-only seed of the 6 UTILITY templates) | app role: SELECT only |
| `provider_webhook_events` | platform (RLS on, no app writes) | only through the DEFINER functions below |

- **Transactional outbox.** `AFTER INSERT` trigger on `ticket_events` (`created`, `status_changed`, `cancelled`,
  `reopened`, `approval_requested`) copies the event into `notification_outbox` in the same transaction, only when the
  event is written inside an app shop context (seed/maintenance writes and all pre-migration events never notify, B33).
  The worker consumes each row once (`FOR UPDATE SKIP LOCKED`, `processedAt`, `messages.sourceEventId` unique).
- **DEFINER lookups** (ids + shopId only, `search_path` pinned): `app_pending_notification_outbox`, `app_due_messages`,
  `app_messaging_account_by_webhook_key` (webhooks resolve the shop from the URL key), `app_public_link_by_token_hash`
  (public pages), `app_message_by_provider_id` (Resend), `app_record_webhook_event` / `app_mark_webhook_event_processed`
  / `app_take_pending_webhook_events` (idempotency and early status callbacks), `app_purge_messaging` (daily).
  Review M4: a webhook event is recorded (`app_record_webhook_event`) in the same transaction that applies it, as its
  first statement (a duplicate delivery waits on the `(provider, eventId)` unique index, like the idempotency key at
  level 0); a failure rolls the record back, so the provider's retry is processed. Review L3
  (`20261212100000_take_pending_webhook_events_by_shop`): `app_take_pending_webhook_events(shopId, provider, id)`
  returns only that shop's events, and only from that shop's context.
- **Index** `messages_shopId_sentAt_idx` (review L7, `20261212110000_messages_sent_at_index`): the hourly/daily
  automatic-message limits count by `sentAt`.
- **Partial unique indexes:** `public_ticket_links_active_status_key` (one active status link per ticket),
  `public_ticket_links_active_opt_out_key` (one active unsubscribe link per customer), `messaging_accounts_live_key`.
- `customers.emailBouncedAt` (Resend bounce; cleared when the email changes). Enum values added: `ConsentPurpose.SERVICE`,
  `ConsentSource.INBOUND_KEYWORD/EMAIL_UNSUBSCRIBE/EMAIL_COMPLAINT`, `TicketEventType.message_received/public_link_shared/public_link_revoked`.
- Default templates are created by `ensureMessagingDefaults` (@repairos/notifications) at shop creation, on first use and by
  `pnpm db:seed` (second step).

## Sprint 2 data (customers, devices, tickets)

Migration `20261201090000_sprint2_customers_tickets`. Read with `docs/stories/sprint2-customers-and-tickets.md` and
`PERF.md`.

Migration `20261202090000_ticket_idempotency_keys` adds `ticket_idempotency_keys` (tenant table, RLS): one row per
(shop, user, `Idempotency-Key`) for POST /api/tickets. The API inserts it first in the check-in transaction with
`ON CONFLICT DO NOTHING` (a concurrent duplicate waits, then finds the committed row and returns that ticket); a key
older than `IDEMPOTENCY_WINDOW_MINUTES` is deleted and reused. Rows are small and never read after 10 minutes; the
worker deletes them daily (below).

Migration `20261203100000_daily_maintenance` adds the two functions the worker's daily `maintenance` queue calls as
the app role **without a shop context** (so they are SECURITY DEFINER and act on every shop; fixed, idempotent
clean-ups that return a count only):

| Function / helper | What |
|---|---|
| `app_sweep_unused_passcodes(minAge)` / `sweepUnusedPasscodes(db)` | Code review H1 backstop: deletes the passcode of every device with no non-closed ticket in shops with `deletePasscodeOnClose` on (passcodes set < 1 h ago are left alone). Locks each device (`SKIP LOCKED`) and re-checks; writes `passcode_deleted` on the device's last closed ticket |
| `app_purge_ticket_idempotency_keys(olderThan)` / `purgeExpiredIdempotencyKeys(db, minutes)` | Deletes idempotency keys older than the window (never younger than 10 minutes) |

Migration `20261204090000_lock_order` re-creates `app_erase_customer` (otherwise unchanged) so that it takes its locks in
the lock order below.

### Lock order

Every Sprint 2 write takes its row locks in this order (helpers in `apps/api/src/repair/locks.ts`). A transaction may
skip levels, but never takes a lock of an earlier level after one of a later level; several rows of one level are
locked in **one statement, sorted by id** (`ORDER BY "id" COLLATE "C"`).

| # | Rows | Mode | Taken by |
|---|---|---|---|
| 0 | `ticket_idempotency_keys` row | insert (unique index) | check-in with an `Idempotency-Key`, first statement |
| 1 | `shops` row | `FOR UPDATE` (`lockShop`); ticket-status configuration takes `FOR NO KEY UPDATE` | settings, staff, time clock, status create/update/reorder |
| 2 | `ticket_statuses` | `FOR SHARE` when a ticket is pointed at the status (`statusId`, `statusIdBeforeClose`); `FOR UPDATE` when the status itself changes | ticket writes; status update (one) and reorder (all) |
| 3 | `customers` | `FOR UPDATE` | ticket writes (the ticket's customer, plus the new one on a customer change), erase, customer edit/archive/consents, device create/edit |
| 4 | `tickets` | `FOR NO KEY UPDATE` for writes, `FOR SHARE` for reads that must not race a write | ticket writes; erase (its tickets and every ticket whose text it redacts); status re-categorisation (every ticket in the status); passcode reveal and the warranty original/root (`FOR SHARE`) |
| 5 | `devices` | `FOR UPDATE` | check-in on an existing device, ticket device change (old + new), passcode delete on close, device edit/archive, erase (the customer's devices), reveal (view counter) |
| 6 | `shop_ticket_settings` row | `UPDATE` / `FOR UPDATE` | ticket number (check-in: `assignTicketNumber`, the LAST statement of the transaction, after products / stock levels; imports: `nextNumber + n`, last of a chunk), Settings → Tickets |
| 7 | `public_ticket_links` (Sprint 3 B) | `FOR UPDATE` sorted by id (erase); insert through the partial unique index (`ON CONFLICT DO NOTHING`) | Copy link / first message (`ensureStatusLink`), Reset link, erase |
| 8 | `messages` (Sprint 3 B) | `FOR UPDATE` (one row, or sorted by id on erase) | scheduler advance, send claim/result, status webhooks, retry/mark-sent/dismiss/link, erase |
| 9 | `ticket_notification_states` (Sprint 3 B) | `INSERT … ON CONFLICT DO UPDATE` | mute, "New reply", "Message failed" flags |
| 10 | `sms_usage_months` row (Sprint 3 B) | `FOR UPDATE` (last) | SMS segment charge when a message becomes QUEUED, refund on provider rejection |

Sprint 3 B notes: `notification_outbox` rows are taken `FOR UPDATE SKIP LOCKED` as the first statement of the outbox
consumer (never waits, so it cannot join a cycle). Paths that change a customer from a message (STOP keyword, email
bounce/complaint, `RECIPIENT_OPTED_OUT`) lock the customer (3) before the message (8). Review L1: the send-result transaction holds the message
and records `RECIPIENT_OPTED_OUT` in a **second** transaction (customer → message → fallback). Review M3: the send
claim takes the customer `FOR SHARE` (3) before the message (8) and re-checks opt-out/address/quiet hours there; an
opt-out skips the customer's QUEUED messages of that channel (sorted by id, after the customer lock). Phase A's ticket items / quote /
attachments sit between tickets (4) and devices (5) as the story says; nothing in phase B locks them.

Per path (all through `tenantDb(...).tx`):

| Path | Locks |
|---|---|
| Check-in | key → INITIAL status → customer → warranty original + root (`FOR SHARE`) → device → (lines) products / stock levels → number (last statement, PERF-07) |
| Ticket edit (incl. customer/device change) | both customers → ticket → old + new device |
| Status change / collect / cancel | target + current status (`FOR SHARE`) → customer → ticket → device (passcode on close) |
| Reopen | target status → customer → ticket (a reopen racing an erase waits for it, then reopens: allowed for an erased customer) |
| Assign | ticket |
| Passcode reveal | ticket (`FOR SHARE`) → per-user advisory lock → device |
| Device edit | customer → device |
| `app_erase_customer` | customer → tickets it may rewrite (sorted) → the customer's devices (sorted) |
| Status update | shop (`NO KEY UPDATE`) → status (`FOR UPDATE`) → its tickets (sorted, category change only) → FK cascade |
| `app_sweep_unused_passcodes` | devices only, `SKIP LOCKED` (never waits); its timeline insert takes `KEY SHARE` on a ticket, which no ticket lock above blocks |

**Ticket number last (PERF-07, migration `20270106090000_perf07_ticket_number_last`).** Check-in inserts the ticket
with a provisional negative number (`provisionalTicketNumber`, random, unique among in-flight check-ins; a collision
reruns the transaction), writes everything else, reads its response, and only then takes the real number with
`assignTicketNumber`: ONE statement that increments `shop_ticket_settings.nextNumber` and writes it to the ticket. The
counter row is therefore locked only for that statement and the COMMIT (it used to be held while the issues,
checklist, lines, stock, photos and the response were written and read). A failure anywhere before rolls nothing of
the counter, so numbers stay gapless. `tickets_number_check` allows negative numbers only so the provisional insert
works; the deferred constraint trigger `tickets_number_assigned` refuses to COMMIT any ticket whose number is still
below 1. Nothing in the transaction may use the ticket's number before it is assigned (the response is patched with
`withAssignedNumber`). The counter is a leaf lock: no path takes another lock after it.

How a path knows what to lock: it reads the ticket without a lock, takes the locks top-down, then reads it again; if
the customer or the statuses it needs changed in between, it throws `TxRetryError` and the transaction is rerun.
Why the modes: inserting a note, event or warranty ticket takes `KEY SHARE` on the referenced ticket through its
foreign key, and any tenant insert takes `KEY SHARE` on its shop. `FOR NO KEY UPDATE` does not conflict with
`KEY SHARE`, so these implicit locks never form a cycle with the explicit ones. A ticket's status FK
`(shopId, statusId, statusCategory)` is `ON UPDATE CASCADE`: re-categorising a status writes its tickets, which is why
statuses come before tickets.

Erase also locks other customers' tickets (for redaction) without their customer row. That is safe because no
transaction waits for a customer while holding a ticket, and tickets are always locked in id order.

**Safety net.** `tenantDb(...).tx(fn)` reruns the whole transaction when Postgres aborts it with a deadlock (`40P01`) or
a serialization failure (`40001`), or `fn` throws `TxRetryError`: at most 2 retries, after a jittered 20–40 ms and
40–80 ms (`withTxRetry`, `src/retry.ts`). The API logs each retry at warn (`Transaction retry 1/2 after deadlock
(40P01) shop=… user=…`) and answers a conflict that survives the retries with 409 `CONFLICT`. Every attempt is a new
transaction, so a failed attempt's `Idempotency-Key` row, ticket number and audit rows roll back with it. Nothing outside
the database may happen inside `fn`: queue emails/jobs after `tx()` returns, or with `afterCommit(fn)` (runs once,
after the final commit; dropped on rollback or retry). Pass `{ retry: false }` to `tenantDb` to turn the retry off.

Status races left behind the status lock (a ticket write hitting the status FK or the `closedAt` CHECK) map to 409
`CONFLICT` ("This status was changed at the same time…"); the status update maps its CHECK violations to
`STATUS_IN_USE`. Tests: `apps/api/test/lock-order.test.ts` (each race made deterministic) and
`apps/api/test/stress-races.test.ts` (50 rounds of mixed concurrent writes on one customer).

### Sprint 3 A lock order additions (pricing, lines, quotes, attachments, printing)

Migration `20261210090000_sprint3_pricing_attachments_print`. The Sprint 2 order is extended (story: shop → status →
customer → ticket → ticket items / quote / attachments → device → counters):

| # | Rows | Mode | Taken by |
|---|---|---|---|
| 1b | `shop_counters` row `pricelist` | `INSERT … ON CONFLICT DO UPDATE` (row lock), first statement | every service create/edit/archive/restore and the CSV import commit (they take no other lock; an import preview's version is checked under it) |
| 4b | `ticket_items`, `quote_revisions`, `quote_decisions`, a ticket's `attachments`, `staged_uploads` being claimed (`FOR UPDATE`, sorted by id) | written only while holding the ticket's row lock (level 4) | line add/edit/remove, estimate → line, quote send/decision, photo upload/edit/delete, signatures, print log, check-in, Collect with a pickup signature |
| — | `storage_cleanup` | plain inserts/deletes, never waited on | the orphan guard (own committed transaction before a file is stored) and deletions (after commit); the worker uses `app_due_storage_cleanup` (`SKIP LOCKED` on staged uploads) |
| — | `shop_print_settings` row | `FOR UPDATE` | terms publishing (serialises publishers of a shop; no other lock) |

| Path | Locks |
|---|---|
| Line write | ticket (`FOR NO KEY UPDATE`; `itemsVersion` checked under it) |
| Quote send / staff decision | target + current status (`FOR SHARE`) → customer → ticket → (staged signature) |
| Photo upload / edit / delete, signature, print log | ticket |
| Check-in (Sprint 3) | key → INITIAL status → customer → warranty tickets → staged uploads → device → number |
| Collect with a pickup signature | statuses → customer → ticket → staged signature → device |
| Erase (Sprint 3 part) | after `app_erase_customer` (customer → tickets → devices): the customer's attachments and decisions. Safe although after the devices: every writer of those rows holds the ticket lock, which erase already holds |

Grants: `quote_revisions` has no DELETE; `quote_decisions` is append-only except `UPDATE ("ip", "userAgent", "signerName", "reason")` (erase; review M5, migration `20261212090000_erase_quote_decisions`: the name is nulled, the reason becomes `[erased]`);
`terms_versions` is SELECT/INSERT only. `tickets.pricesIncludeTax` is set by a BEFORE INSERT trigger from the shop (B7).
Functions: `app_ensure_quote_defaults(shopId)`, `app_due_storage_cleanup(limit)` / `app_finish_storage_cleanup(ids)`
(DEFINER, worker). Both compare `TIMESTAMP(3)` columns with one UTC clock truncated to milliseconds
(`20261210100000_storage_cleanup_same_clock`): a value written from `CURRENT_TIMESTAMP` into a `TIMESTAMP(3)` column is
*rounded* and can be up to 0.5 ms later than `CURRENT_TIMESTAMP`, so never compare it with the raw `CURRENT_TIMESTAMP`
in the same transaction.

### Sprint 4 lock order additions (inventory and purchasing)

Migration `20261223090000_sprint4_inventory`. Stock changes ONLY through `applyStockMovements(tx, opts, moves)`
(`src/stock.ts`), inside the caller's `tenantDb(...).tx`. The order (a path may skip levels, never go back up):

| # | Rows | Mode | Taken by |
|---|---|---|---|
| 0b | `stock_idempotency_keys` row | insert (unique index), first statement | adjust, manual receive, product create with opening stock, PO receipt, create-from-low-stock (C26) |
| 1b | `shop_counters` row `products` | `INSERT … ON CONFLICT DO UPDATE` (like `pricelist`) | product create/edit/archive/restore, CSV import commit |
| 4 / 4b | ticket, then its `ticket_items` | as Sprint 3 | part add / quantity change / remove / cancel (they then call the helper) |
| 4c | `suppliers` | `FOR UPDATE` | supplier edit/archive |
| 4d | `purchase_orders` **or** `stock_counts` | `FOR NO KEY UPDATE` (one row) | PO edit/order/cancel/close/receive; count save/post/cancel |
| 4e | `purchase_order_lines` / `stock_count_lines` | `FOR UPDATE`, sorted by id | PO line edit and receipt; count line save and post |
| 4f | `products` | `FOR NO KEY UPDATE`, sorted by id (`applyStockMovements`; product edits of cost/tracking) | every stock write |
| 4g | `stock_levels` | `INSERT … ON CONFLICT DO NOTHING`, then `FOR UPDATE` sorted by productId (`applyStockMovements`) | every stock write |
| — | `stock_movements`, `purchase_order_receipts` | insert only (append-only) | every stock write; PO receipt |
| 6b | `shop_inventory_settings` row | `UPDATE … RETURNING` (`nextPurchaseOrderNumber`, SKU counter), last | PO create, product create (SKU), digest markers (worker), Settings → Inventory |

Why products before levels: every stock writer locks the product row first, so writers of one product serialise there
and the level insert/lock after it is uncontended; the new average cost is written to the row already held. The
product lock is `FOR NO KEY UPDATE`, which does not conflict with the `KEY SHARE` that inserting a ticket line, service
part or PO line takes through its FK. Sorted ids in one statement make overlapping multi-product writes deadlock-free
(tested: `apps/api/test/stock-ledger.test.ts`).

| Path | Locks |
|---|---|
| Ticket part add / qty change / remove | ticket → ticket items → products → levels (helper) |
| Ticket cancel with "return parts" | statuses → customer → ticket → device (passcode on close) → products → levels |
| Ticket reopen (parts taken out again) | statuses → customer → ticket → products → levels |
| Check-in with part lines | … → device → ticket insert (provisional number)/lines → products → levels (one helper call for all lines) → ticket number (last statement, PERF-07) |
| Adjust / manual receive | key → products → levels |
| PO receipt | key → PO → PO lines → receipt insert → products → levels (helper) |
| PO create | (supplier `FOR SHARE`) → settings (number, last) |
| Count post | count → count lines → products → levels |
| Product archive (review S4-5) | `products` counter (1b) → the product (4f, `lockProducts`) → open-PO check. A PO line add holds the product `FOR SHARE`, so the archive either sees its line or the add sees the archive |
| Product CSV import commit (review S4-2/S4-3) | `products` counter (1b) → every Update row's product in ONE sorted statement (4f) → inserts (suppliers, categories, products, models) → one `UPDATE … FROM (VALUES …)` per 500 rows → levels (helper) → SKU counter (6b). At most one retry |

Review S4-6: PO receipts (tracking on), "Create POs from low stock" (`makePreferred`) and receipts' average cost change
products without the `products` counter (taking it there would put 1b after 4d). Instead the CSV commit re-reads, under
its 4f lock, the fields each Update row writes (`track_stock`, `supplier`, `cost`, and `active=no` vs open PO lines)
and fails just those rows (they land in the error CSV) when they moved since the preview.

Review S4-8: the on-order / "covered by PO" rule is `poCoverageByProduct` (`src/po-coverage.ts`; open = DRAFT,
ORDERED, PARTIALLY_RECEIVED, a closed-short PO is RECEIVED), used by the API (via `purchasing/po-read.ts`) and the
low-stock digest. On-hand everywhere is the primary location's level. `app_stock_integrity_check(p_shop_id)` is forced
to `app_current_shop_id()` when a tenant context is set (migration `20261224090000_stock_integrity_tenant_scope`).

Implementation note (Sprint 4 API): on every ticket path products and levels are taken **last**, after the device lock
(cancel) and the device/ticket-number locks (check-in). The earlier draft of the cancel row put products before the
device; the API never takes a device after a product, so the order above is the one enforced.

Grants: `stock_movements` and `purchase_order_receipts` are SELECT/INSERT only, and a trigger refuses any UPDATE of a
movement (owner role included); `stock_levels`, `stock_counts`, `suppliers`, `purchase_orders` and
`shop_inventory_settings` have no DELETE. Functions: `app_stock_integrity_check(shopId | NULL)` /
`stockIntegrityCheck(tx, shopId)` (DEFINER: rows where Σ movements ≠ on-hand, for the nightly check),
`app_ensure_inventory_defaults(shopId)` / `ensureInventoryDefaults` (shop creation), and
`app_purge_ticket_idempotency_keys` now purges `stock_idempotency_keys` too. The helper stamps all rows of a call with
one JS clock sent as a UTC `timestamp` (no `CURRENT_TIMESTAMP` comparisons, so no `TIMESTAMP(3)` rounding trap).

Data migration: every Sprint 3 product becomes `trackStock = false` (no levels, no movements; C19); its single
compatible device is copied to `product_compatible_models` position 0 (the old columns stay, read-only, until Sprint 6);
each shop gets its `shop_inventory_settings` row; one primary location per shop is enforced (`locations_one_primary_key`).

### Sprint 5: POS & money (lock order, money records)

Migration `20261226090000_sprint5_pos_money`; helpers in `src/sales.ts` (exported from `@repairos/db`) and
`apps/api/src/repair/locks.ts`. Eleven tenant tables: `shop_sales_settings`, `registers`, `register_sessions`,
`register_session_notes`, `cash_movements`, `invoices`, `invoice_lines`, `payments`, `refunds` (credit notes and
deposit refunds), `refund_lines`, `sales_idempotency_keys`. All have `shopId`, RLS (`<table>_tenant`), `@@unique([shopId,
id])` and composite FKs only (no Prisma relations). A money row's `(shopId, sessionId, registerId)` references
`register_sessions (shopId, id, registerId)`, so its register is always its session's register.

**Lock order additions** (a path may skip levels, never go back up):

| # | Rows | Mode | Taken by |
|---|---|---|---|
| 0c | `sales_idempotency_keys` | `claimSalesIdempotencyKey` (insert, unique index), FIRST statement | every money write (R1) |
| 1c | `registers` | `FOR UPDATE` (`lockRegisters`) | register edit/archive, session open (number = max + 1) |
| 1d | `register_sessions` | `FOR SHARE` when money is recorded in it; `FOR UPDATE` on close, count attempt, note (`lockRegisterSession`) | checkout, deposit, payment, refund, void, cash movement / close |
| 2 | `ticket_statuses` | as Sprint 2 | collect on checkout, void with un-collect |
| 3 | `customers` | `FOR KEY SHARE` (`lockCustomersKeyShare`) for money rows; `FOR UPDATE` (`lockCustomers`) only when the path refreshes the customer's counters (checkout that collects, void that may un-collect, ticket status/cancel paths); erase keeps `FOR UPDATE` | every money row with a customer: checkout, deposit, invoice payment, deposit refund, refund, void |
| 4 / 4b | tickets, ticket items | as Sprint 3 | checkout of tickets, void, warranty lines |
| 4b-1 | `invoices` | `FOR NO KEY UPDATE`, sorted (`lockInvoices`) | take payment, refund, void |
| 4b-2 | `invoice_lines`, `payments`, `refunds`, `refund_lines`, `cash_movements`, notes | insert only | — |
| 4f / 4g | products, stock levels | `applyStockMovements` (SALE / SALE_RETURN) | retail lines, restock |
| 6c | `shop_sales_settings` | `UPDATE … RETURNING` (`nextInvoiceNumber`, `nextCreditNoteNumber`), LAST | checkout, credit note; settings edits (`lockSalesSettings`) |

Why customers KEY SHARE: an invoice/payment insert takes KEY SHARE on the customer through its FK *after* the tickets
(level 4), which would conflict with erase's customer `FOR UPDATE` out of order. Taking it explicitly at level 3 keeps
one order. Products stay `FOR NO KEY UPDATE`, so an invoice line's FK KEY SHARE on a product never waits for stock.
The checkout writes SALE movements (4f/4g) before it takes the number (6c) and inserts the invoice: the
`stock_movements` → `invoices` / `refunds` FKs are `DEFERRABLE INITIALLY DEFERRED` (pre-generated ids, checked at
commit). Paths: checkout = key → session (share) → statuses → customer → tickets → items → products → levels →
number → invoice/lines/payments → `recomputeInvoiceBalance` → `recomputeTicketPayment`; refund/void = key → session
(share) → statuses → customer → tickets → items → invoice → products → levels → credit-note number.

**Idempotency storage (R1, review fix):** a completed key stores its `resultId` and only the response's actor-neutral
facts (`changeMinor`, `emailQueued`, `exceedsExpectedCash`, payment ids, …) in `responseJson.body`, never the rendered
response. A replay re-renders the response for the CURRENT actor from `resultId` (`runIdempotent(…, replay)` in
`apps/api/src/registers/idempotency.ts`), so an owner's costs / margins or expected cash are never replayed to someone
else. A different body under the same key is still `422 IDEMPOTENCY_KEY_REUSED`.

**Returns (SA1.6):** `SALE_RETURN` takes a caller-supplied `unitCostMinor` (the sale line's cost; refund and void pass
it) and never changes the average. A refund decides restockability from the stock the line took (its SALE movements,
or the ticket item's net TICKET_USE for a ticket part) minus earlier returns, not from today's `trackStock`, and passes
`allowUntracked: true`.

**Money records are immutable** (CLAUDE.md rule 4); the app role's grants and the triggers (which bind the owner too):

| Table | App role | Trigger |
|---|---|---|
| `invoice_lines`, `refund_lines`, `cash_movements`, `register_session_notes` | SELECT, INSERT | `app_sales_append_only`: any UPDATE refused |
| `payments`, `refunds` | SELECT, INSERT | `app_sales_unlink_only`: only `customerId → NULL` inside erase |
| `invoices` | SELECT, INSERT, UPDATE of `paidMinor`, `creditedMinor`, `refundedMinor`, `balanceDueMinor`, `status`, `voidedAt`, `voidedByUserId`, `voidReason`, `voidNote` | `app_invoices_guard` (BEFORE INSERT OR UPDATE): other columns immutable, void columns set once, `customerId` only unlinked by erase, and the cached columns ALWAYS recomputed by `app_invoice_compute` (so a wrong value cannot be written) |
| `register_sessions` | SELECT, INSERT, UPDATE of the close columns, `countAttempts`, `zReport`, `version` | `app_register_sessions_guard`: opening columns immutable, count attempts append-only, CLOSED never changes, and (migration `20261228093000_sprint5_review_fixes`) a close's `expectedCashMinor` must equal `app_session_expected_cash` (`REGISTER_EXPECTED_CASH_MISMATCH`); `register_sessions_closed_check` requires every close column at OPEN → CLOSED |
| `registers`, `shop_sales_settings`, `sales_idempotency_keys` | SELECT, INSERT, UPDATE (no DELETE) | settings: invoice/credit-note counters can only go up (`INVOICE_NUMBER_TOO_LOW`) |

Erase (R4): `eraseCustomer` calls `app_erase_customer_sales` (DEFINER) after `app_erase_customer`; it sets the
transaction-local GUC `app.erasing_customer` and nulls `customerId` on the shop's invoices, payments and credit notes.
The bill-to snapshot (`billToName`, `billToAddress`, `billToEmail`, `buyerTaxId`) is kept (tax records).

Functions: `app_invoice_compute(shop, invoice, total, depositsApplied, voided)` (invoker; mirror of contracts
`invoiceBalance`, `apps/api/test/sales-foundation.test.ts` keeps them equal), `app_recompute_ticket_payment(ticketIds)`
(invoker; tickets' `invoiceId`, `depositMinor`, `balanceDueMinor`, `paymentState`, no version bump),
`app_ensure_sales_defaults(shopId)` (invoker; settings row with market payment methods and variance threshold, "Main
register" at the primary location; shop creation + migration backfill), `app_erase_customer_sales(customerId)`
(DEFINER, scoped), and `app_purge_ticket_idempotency_keys` now also purges sales keys older than 7 days.

TypeScript (`src/sales.ts`): `ensureSalesDefaults`, `nextInvoiceNumber` / `nextCreditNoteNumber` (gapless,
`{ number, prefix }`), `nextRegisterSessionNumber`, `recomputeInvoiceBalance` (no-op UPDATE; returns the cached columns),
`recomputeTicketPayment`, `eraseCustomerSales`, `salesRequestHash` (canonical JSON → sha256), `claimSalesIdempotencyKey`
(`claimed` / `replay` / `mismatch`), `completeSalesIdempotencyKey`, `sessionExpectedCash` (calls `app_session_expected_cash`, the SQL
mirror of contracts `expectedCash`). `applyStockMovements` moves gain `invoiceId`, `invoiceLineId`, `refundId` (required for SALE /
SALE_RETURN by `stock_movements_sale_check`).

Seed (`src/seed-sales.ts`): every demo shop gets a closed session #1 with a Z-report (cash sale with change, split
tender card + other method, a balance due, a full refund with CN-00001 and restock, a bank pay-out, a small shortage
with a note) and an open session #2 with a deposit on an open ticket. Re-running deletes the shop's sales rows (the
owner may; the app role never can) and recreates the settings row, so numbers restart at 1.

### Sprint 6: billing, SMS credits, reports (lock order, grants)

Migration `20261229090000_sprint6_billing_reports`; helpers in `src/billing.ts` and `src/reports.ts` (exported from
`@repairos/db`); the pure rules (access state, banners, trial end, SMS allowance, seats, prices) are in contracts
`billing.ts` and are the single source of truth.

Tables (all with `shopId`, RLS `<table>_tenant`):

| Table | What | App role |
|---|---|---|
| `shop_billing` | one row per shop: plan, stored status (TRIALING / ACTIVE / PAST_DUE / UNPAID / CANCELED / COMPLIMENTARY; TRIAL_ENDED and COMPLIMENTARY_ENDED are derived), `trialEndsAt`, Stripe ids/status, `pastDueSince`, `extraSeats` (0–20), pending checkout session, `complimentaryUntil`, `version` | SELECT, INSERT, UPDATE (no DELETE) |
| `sms_credit_grants` | append-only ledger of SMS bundle purchases (`BUNDLE`, unique `stripeCheckoutSessionId`, so a bundle is granted once) and support grants/corrections (`SUPPORT`) | SELECT, INSERT |
| `shop_sms_credits` | cached balance (`balance >= 0` CHECK), primary key `shopId` | SELECT, INSERT, UPDATE of `balance`, `updatedAt` |
| `billing_webhook_events` | platform-level Stripe event log (unique `eventId`, nullable `shopId`, no FK so an unknown shop is still recorded). RLS like `provider_webhook_events`: rows are readable only in their shop's context; writes only through DEFINER functions | SELECT |

Also: `shops.taxReviewedAt` (G16, set when the tax settings are saved), `shops.gettingStartedDismissedAt`,
`sms_usage_months.creditSegments`, `messages.creditCharged`, `tickets.firstReadyAt` + `firstReadyAssigneeUserId`
(set once by trigger `tickets_first_ready` on the first move into a READY-category status; never changed after; a
later re-categorisation of a status does not count). Indexes for the reports (story §8.2): `tickets_first_ready_idx`,
`tickets_first_ready_assignee_idx`, `invoices_staff_date_idx`, `refunds_business_date_idx`, partial
`invoice_lines_technician_idx` and `register_sessions_closed_idx`.

**Lock order additions** (a path may skip levels, never go back up):

| # | Rows | Mode | Taken by |
|---|---|---|---|
| 1a | `shop_billing` | `FOR UPDATE` (`loadBillingSnapshot(tx, shopId, 'update')`) when applying a subscription, seats or support changes; `FOR SHARE` (`'share'`) for seat checks on invite / reactivate; plain read on every request | webhook apply, billing actions, seat checks |
| 11 | `shop_sms_credits` | `FOR UPDATE` (`lockSmsCredits`), LAST, after the SMS usage month row (level 10) | SMS send that spills over the monthly allowance, bundle grant (after the grant insert), returns on failed sends |

Consumption order (B7): the monthly allowance first (`sms_usage_months.segments`), then credits
(`consumeSmsCredits` takes at most the balance and returns what it took; `creditSegments` / `messages.creditCharged`
record it so a failed send returns the same credits with `returnSmsCredits`). Read-only shops have allowance 0 and
never spend credits.

Functions:

| Function | Security | Use |
|---|---|---|
| `app_trial_ends_at(start, timezone, days = 14)` | invoker, IMMUTABLE | End of the 14th shop-local day (23:59:59.999 local); mirror of contracts `trialEndsAtFor` (`apps/api/test/sprint6-foundation.test.ts` keeps them equal) |
| `app_ensure_billing_defaults(shopId)` | invoker | TRIALING row ending 14 shop-local days from now + the credits row (balance 0), if missing (shop creation, migration backfill, seed) |
| `app_backfill_first_ready(shopId \| null)` | invoker, not granted to the app role | Sets `firstReadyAt` / assignee from the status history (migration and seed) |
| `app_record_billing_webhook_event(eventId, type, shopId)` → boolean | DEFINER | Inserts the event once (false on a duplicate); call inside the processing transaction, so a rollback releases it for Stripe's retry |
| `app_mark_billing_webhook_event_processed(eventId, shopId)` | DEFINER | |
| `app_purge_billing_webhook_events(before)` → int | DEFINER | Daily cleanup |
| `app_billing_shop_by_stripe_ids(customer, subscription)` → shopId | DEFINER | Webhook → shop lookup (no shop context yet) |
| `app_billing_due_shops(now)` → shopIds | DEFINER | Daily job: trials ending / ended, past-due grace ending, complimentary ending. Migration `20261230090000_sprint6_billing_due_shops` adds PAST_DUE shops whose 14-day grace ended (up to 22 days) and COMPLIMENTARY shops that ended in the last 7 days, so the read-only transition is recorded. Review fix `20261231090000_sprint6_billing_due_shops_live`: a final (`canceled` / `incomplete_expired`) subscription is no longer re-synced (it used to overwrite a support COMPLIMENTARY period) |
| `app_billing_fake_shops()` → shopIds | DEFINER | `pnpm billing:clear-fake`: shops still holding fake-provider ids (`fcus_…` / `fsub_…`) after an environment moved from `fake` to `stripe` |
| `app_owned_shops_billing()` → snapshot rows | DEFINER | GET /api/me / extra-shop rule (F28): billing snapshots of the shops the current user (`app.user_id`, `userTx`) owns as ACTIVE OWNER, one query |

Backfill: every existing shop gets a 14-day trial **from the migration** (not from its creation date, so no live shop
turns read-only on deploy); `seed_shop_%` shops become COMPLIMENTARY. The seed sets the demo shops COMPLIMENTARY on
every run and backfills first-Ready times from the seeded history (closed tickets: Received → In repair → Ready →
Collected).

TypeScript: `ensureBillingDefaults`, `loadBillingSnapshot` (one statement; a shop without a row reads as TRIALING
from its `createdAt`), `grantSmsCredits`, `lockSmsCredits`, `consumeSmsCredits`, `returnSmsCredits`,
`recordBillingWebhookEvent`, `markBillingWebhookEventProcessed`, `billingShopByStripeIds`, `billingDueShops`,
`purgeBillingWebhookEvents`, `backfillFirstReady`; `reportTx(db, fn, { statementTimeoutMs })` runs a report in one
REPEATABLE READ, READ ONLY transaction with a local `statement_timeout` (10 s; CSV exports 30 s) and turns a
timeout (57014) into `ReportTimeoutError` (API: 503 REPORT_TIMEOUT).

### Sprint 7: imports (tables, lock order, grants)

Tenant tables (RLS `*_tenant`, isolation tests in `apps/api/test/imports.test.ts`):

- **`import_batches`**: one customer or ticket import (`kind` CUSTOMERS | TICKETS; `status` QUEUED → RUNNING →
  COMPLETED | COMPLETED_WITH_ERRORS | FAILED, UNDOING → UNDONE; CHECKs), counts, `mapping` (column → field, no file
  content), `existingMode` SKIP | FILL_EMPTY, `ticketNumberFrom/To`, `version`. Unique `(shopId, previewId)` and
  `(shopId, idempotencyKey)` (a repeated commit returns the same batch). **`import_batches_one_active_key`**: partial
  unique on `(shopId)` WHERE status IN (QUEUED, RUNNING, UNDOING): one running import or undo per shop (409
  IMPORT_IN_PROGRESS). The app role has no DELETE (history).
- **`import_batch_rows`**: one row per file row, `rowKey` = `r<line>` unique per batch, `outcome`, `entityIds`,
  value-free `messages`; `payload` (what to write) only until the row is applied (`CHECK appliedAt IS NULL OR payload
  IS NULL`). Composite FK `(shopId, batchId)` ON DELETE CASCADE. Purged 7 days after the batch finished by
  `app_purge_import_batch_rows(days)` (SECURITY DEFINER, pinned search_path; worker `import-row-purge` and the API
  daily cron).
- Columns: `importBatchId` on customers, devices, tickets, ticket_items, ticket_notes (composite FKs to the batch,
  partial indexes); `customers.externalId` (unique per shop, case-insensitive, when set); `tickets.externalRef`
  (unique per shop, case-insensitive, + trigram index), `tickets.originalCheckedInAt`, `tickets.importedDepositMinor`
  (a note, never money); `TicketEventType.imported` (not in the outbox trigger's list, so imports never notify).

Lock order (extends the Sprint 2 order):

| Step | What | How | Where |
|---|---|---|---|
| pre | `import_batches` row | `FOR UPDATE`, in its OWN short transaction (start, progress/completion, resume, undo request), never inside a chunk | runner, service |
| chunk | per-batch advisory lock | `pg_try_advisory_xact_lock(hashtextextended('import-batch:<id>'))`, first statement; busy → the job re-queues | `ImportRunner.chunk` |
| 2 | `ticket_statuses` | `FOR SHARE` (mapped statuses) | ticket chunks |
| 3 | `customers` | `FOR UPDATE`, sorted: every existing customer the chunk matches (new ones are inserted) | both kinds |
| 5 | `devices` | `FOR UPDATE`, sorted: existing devices reused by ticket rows | ticket chunks |
| 6 | `shop_ticket_settings` | ONE `UPDATE … SET nextNumber = nextNumber + n RETURNING`, LAST lock of the chunk | ticket chunks |
| 6c | `shop_sales_settings` | `lockSalesSettings`, own short transaction before the first chunk ("Paid before RepairOS") | ticket batches with deposits |

A chunk is at most 500 rows in one transaction (front desk's check-in waits at most one chunk for the counter).
`refreshCustomerCounters` at the end of a ticket chunk re-locks only customers the chunk already holds. **Undo**
(review S5) runs in steps, each a transaction that starts with the batch row `FOR UPDATE`:
- a **ticket batch** (≤ 2,000 rows) in one step: blockers recomputed → batch customers + customers of batch tickets
  (3) → batch tickets (4) → batch devices (5) → counter `FOR NO KEY UPDATE` (6) → deletes (tickets cascade to their
  notes, lines, events; then devices; then customers) → counter reset to `ticketNumberFrom` only when `nextNumber` is
  still `ticketNumberTo + 1` → UNDONE + audit. (The story lists the counter before the deletes; taking the row locks
  first keeps the global order, and the deletes take no new locks.)
- a **customer batch** (≤ 20,000): step 1 recomputes the blockers and sets `undoStartedAt`; each next step takes up to
  `IMPORT_UNDO_CHUNK` (1,000) unused batch customers (3, sorted) → their batch devices (5) → "used" re-checked under
  the locks → deletes; then the batch's devices on other customers (5) the same way; the last step marks UNDONE.
  Anything used while the undo runs is kept (`lastError`, audit `keptCustomers` / `keptDevices`).

`import_batches.undoStartedAt` (undo deletes started) and `rowsPurgedAt` (set by `app_purge_import_batch_rows` with
the rows it deletes; errors.csv is then 410) come from migration `20270105120000_sprint7_review_imports_beta`, with
`app_stale_import_batches(activeMinutes, undoMinutes, limit)` (SECURITY DEFINER, pinned search_path, refuses a tenant
transaction): ids, shopId, status and `undoStarted` of batches stuck in QUEUED / RUNNING / UNDOING across shops.
`sweepStaleImports(db, { enqueue, … })` locks and re-checks each one in its shop's tenant transaction, then re-sends the
run (QUEUED / RUNNING), re-sends the undo (deletes started) or puts the batch back to its completed status (undo
never started), audits `import.recovered`, and enqueues after the commit. Used by the worker's daily `import-sweep`
(onto the API's BullMQ `import` queue) and the API's daily and hourly crons.

### Sprint 7: support-email retry

`support_requests` (tenant table, RLS `support_requests_tenant`, no DELETE for the app role) records its own send
state: `emailedAt` (null = the support inbox has not received it) and `emailAttempts` (every try, the first one in
POST /api/support/requests included). `app_support_emails_due(maxAttempts, minAgeMinutes, maxAgeDays, limit)`
(SECURITY DEFINER, pinned search_path, refuses a tenant transaction; migration
`20270103090000_sprint7_support_email_retry`) returns ids + shopId of unsent requests across shops.
`retrySupportEmails(db, { send, … })` claims one attempt per request in that shop's tenant transaction
(`emailAttempts` compare-and-increment, so two runs never send the same attempt), sends, then sets `emailedAt`. Used by
the worker's daily `support-email-retry` and the API's daily cron with the contracts `SUPPORT_EMAIL_*` bounds.

`early_access_requests` (platform table, no RLS, no DELETE for the app role) does the same since the Sprint 7 review:
`emailedAt` only once the support inbox got it, `emailAttempts` every try. `retryEarlyAccessEmails(db, { send, … })`
(worker `early-access-email-retry`, API daily cron, contracts `EARLY_ACCESS_EMAIL_*` bounds) reads due rows directly
(partial index on unsent rows) and claims each attempt with the same compare-and-increment.

### Rules built into the schema

- **Same-shop references.** Child rows reference parents through composite FKs `(shopId, parentId)` →
  `(shopId, id)`, so a row can never point at another shop's customer, device, status, ticket or note, even through
  a bug that bypasses the scoped client (FK checks bypass RLS). A ticket's device must belong to the ticket's customer
  (`(shopId, customerId, deviceId)` → devices); its assignee and note authors must be members of the shop
  (`(userId, shopId)` → memberships).
- **The denormalised status category cannot drift.** `tickets (shopId, statusId, statusCategory)` references
  `ticket_statuses (shopId, id, category)` `ON UPDATE CASCADE`: changing a status's category re-categorises its
  tickets in the same statement. `CHECK ((statusCategory = 'CLOSED') = (closedAt IS NOT NULL))` also refuses moving
  an in-use status to/from CLOSED (the API maps that to `STATUS_IN_USE`).
- **Leakproof filter columns.** `statusCategory` / `category` are `text` + `CHECK` (values = contracts
  `STATUS_CATEGORIES`; db exports `TICKET_STATUS_CATEGORIES`), not enums: under RLS an enum `=` cannot be an index
  condition (`PERF.md`, finding 1).
- **Append-only.** The app role cannot `UPDATE`/`DELETE` `ticket_events`, nor `UPDATE` `customer_consent_events`
  (erasure deletes consent history, so `DELETE` stays).
- **CHECKs**: E.164 phones (`digits` = e164 without `+`), IMEI 15 digits, serial `[A-Z0-9]{4,30}`, passcode columns
  all-or-nothing and only for PIN/PASSWORD/PATTERN, ticket prefix `[A-Z-]{0,5}`, turnaround 0-30, erased ⇒ archived,
  ≤ 10 tags, note body 1-2000.

### Database functions

| Function | Security | Use |
|---|---|---|
| `app_ensure_ticket_defaults(shopId)` | invoker (RLS applies) | Inserts the 9 default statuses (mirrors contracts `DEFAULT_TICKET_STATUSES`; `apps/api/test/sprint2-db.test.ts` fails if they drift) and the settings row, if missing. Called by the migration backfill, `ShopsService.create` and the seed |
| `app_search_customers(q, e164, includeArchived, limit, matchDevices)` | DEFINER, scoped to `app_current_shop_id()` | Customer ids + score (name/email words, phone exact/substring, IMEI/serial) |
| `app_search_devices(q, limit)` | DEFINER, scoped | Device ids + owner + score by IMEI/serial |
| `app_erase_customer(customerId)` | DEFINER, scoped | Anonymises a customer (A11) and replaces the customer's names, email, address, postcode, IMEI/serial and phones (any common format) with `[erased]` in ticket text, issue labels, notes, timeline data and audit payloads (A11-b). Matching rules and the over-matching trade-off (whole words, 2+ characters; single names only in the customer's own records) are documented at the top of migration `20261203090000_erase_redacts_free_text` |
| `app_redact_text`, `app_redact_jsonb`, `app_erase_*_pattern`, `app_erase_may_match`, `app_regex_escape` | invoker, not granted to the app role | Helpers of `app_erase_customer` |
| `f_unaccent(text)`, `app_like_escape(text)` | immutable helpers | Search normalisation |

Every DEFINER function pins `search_path = pg_catalog, public, pg_temp` (checked by `apps/api/test/schema.test.ts`)
and returns nothing without a shop context.

### TypeScript helpers (`@repairos/db`)

All take the transaction client of `tenantDb(...).tx(fn)` (type `RawSqlTx`), so they run in the caller's transaction:

| Helper | What |
|---|---|
| `nextTicketNumber(tx, shopId)` | Gapless number: `UPDATE shop_ticket_settings SET "nextNumber" = "nextNumber" + 1 ... RETURNING`; rolls back with the transaction |
| `ensureTicketDefaults(tx, shopId)` | Calls `app_ensure_ticket_defaults` |
| `customerSearchSql` / `searchCustomers`, `deviceSearchSql` / `searchDevices`, `ticketSearchSql` / `searchTickets` | Parameterised search SQL (`SELECT "id", "score"` subqueries to join into list queries) |
| `eraseCustomer(tx, customerId)` | Calls `app_erase_customer`; throws `EraseCustomerError` (`CUSTOMER_NOT_FOUND`, `CUSTOMER_ERASED`, `CUSTOMER_HAS_OPEN_TICKETS` + count); returns counts for the `customer.erased` audit event |
| `parseFieldKeyring`, `encryptField`, `decryptField`, `passcodeAad`, `passcodeColumns`, `passcodeFromRow`, `needsReencryption`, `CLEARED_PASSCODE_COLUMNS` | Passcode encryption (below) |
| `TicketEventDataByType` | What `ticket_events.data` stores per event type (ids only, resolved into the contract's `TicketTimelineItem` at read time) |

### Passcode encryption (A15)

AES-256-GCM, 96-bit random IV, 128-bit tag, stored as `passcodeCiphertext` / `passcodeIv` / `passcodeTag` (bytea) +
`passcodeKeyVersion`. Encrypt with AAD `passcodeAad(shopId, deviceId)` so a ciphertext copied to another device or
shop does not decrypt. Patterns are encrypted as contracts `formatPattern(p)` ("1-5-9-6").

`FIELD_ENCRYPTION_KEY` is one base64 32-byte key (`openssl rand -base64 32`, version 1) or, for rotation,
`v2:<new>,v1:<old>` (current first): old values keep decrypting, and `needsReencryption()` finds them for a
re-encryption script (tooling out of scope). The API's `loadConfig` refuses to start in production with a missing,
placeholder, short or malformed key; in development/test an unset or placeholder key gives
`config.fieldEncryption = null`. Key bytes are never on the keyring object (so not in logs or config dumps).

### Contract → column map

| Contract (packages/contracts) | Table.column |
|---|---|
| `CustomerDetail.kind/firstName/lastName/businessName/businessContactName/displayName/email` | `customers.*` (same names; `email` stored lower-cased) |
| `addressLine1/addressLine2/city/region/postcode/notes/tags/preferredChannel/serviceOptOut*` | `customers.*` (same names; `preferredChannel` is null only after erasure) |
| `openTicketCount/lastVisitAt/archivedAt/version/createdBy.userId` | `customers.openTicketCount/lastVisitAt/archivedAt/version/createdByUserId` |
| `ConsentSummary` (current state) | `customers.marketingSmsAt/marketingEmailAt/marketingWhatsappAt` (granted-at, null = not granted) + latest `customer_consent_events` row per channel for `source`/`recordedBy` |
| `ConsentEvent.channel/purpose/state/source/note/recordedBy.userId/createdAt` | `customer_consent_events.*` (`recordedByUserId`) |
| `CustomerPhone.e164/label/isPrimary/position`, `CustomerDetail.whatsappPhoneId` | `customer_phones.*`; `whatsappPhoneId` = id of the phone with `isWhatsapp` |
| `Device.type/brand/model/colour/imei/serial/notes/lockType/archivedAt/createdAt/updatedAt` | `devices.*` |
| `Device.passcodeOnFile/passcodeSetAt/passcodeViewCount/passcodeLastViewedAt/passcodeLastViewedBy` | `passcodeCiphertext IS NOT NULL`, `passcodeSetAt`, `passcodeViewCount`, `passcodeLastViewedAt`, `passcodeLastViewedByUserId` |
| `TicketStatus.name/category/systemRole/colour/position/isHidden/notifyCustomer/requiresNote` | `ticket_statuses.*` |
| `TicketSettings.defaultTurnaroundDays/numberPrefix/nextNumber/deletePasscodeOnClose` | `shop_ticket_settings.*`; `highestUsedNumber` = `max(tickets.number)` |
| `TicketDetail.number/priority/statusChangedAt/dueAt/dueHasTime/closedAt/cancelReason/cancelNote/reopenCount/version` | `tickets.*` |
| `status` / `statusBeforeClose` (StatusRef) | `tickets.statusId` (+ `statusCategory`) / `tickets.statusIdBeforeClose` |
| `estimate` (Money `{ amountMinor, currency }`) | `tickets.estimateMinor` + `tickets.currency` (shop currency snapshot) |
| `CreateTicketInput.warrantyOfTicketId`, `TicketDetail.warrantyOf` / `warrantyTickets` | `tickets.warrantyOfTicketId` (and its reverse) |
| `CancelTicketInput.returnedConfirmed` | `tickets.returnedConfirmed` |
| `assignee` (UserRef) | `tickets.assigneeUserId` |
| `issues` (`{ code, label }[]`) | `ticket_issues (code, label, position)` |
| `checklist` (`Record<ChecklistItemKey, ChecklistResult>`) | `ticket_checklist_items (itemKey, result, position)` |
| `accessories` (`AccessoryCode[]`), `accessoriesOther` | `ticket_accessories.code`, `tickets.accessoriesOther` |
| `description`, `conditionNotes`, `createdBy.userId` | `tickets.description/conditionNotes/createdByUserId` |
| `TicketNote.body/visibility/author.userId/createdAt/editedAt` | `ticket_notes.*` (`authorUserId`) |
| `TicketTimelineItem.type/actor/createdAt/data` | `ticket_events.type` (same enum values) / `actorUserId` / `createdAt` / `data` per `TicketEventDataByType`; `note_added.data.note` and `status_changed.data.noteId` come from `ticket_events.noteId` |
