# Secrets inventory (Sprint 7 §1.6)

Every secret RepairOS uses: where it lives, who can rotate it, and what breaks when it rotates. **Values are never
in git, docs, tickets or chat.** They live only in the platform secret stores listed here. Names and meanings are in
`.env.example`; production setup is in `docs/DEPLOY.md`.

Rules:

1. **Production values are fresh.** Never copy a staging or local value to production (S10). The launch checklist
   line "production secrets fresh" is checked against this table.
2. **One owner per secret** rotates it and updates this table's "Last rotated" column. Rotation happens at once
   after any suspected leak, and yearly otherwise.
3. **2FA on every account** in the "Account" column (launch checklist, P13).
4. `NEXT_PUBLIC_*` values are public by design: they are compiled into browser JavaScript. Only the Sentry DSN and
   the PostHog project key may be `NEXT_PUBLIC_*`.
5. CI and local stacks use clearly fake values (e.g. `ci-only-secret-not-used-anywhere-else-000`, the load-test
   `loadtest/config/api.env`). gitleaks allow-lists exactly those values (`.gitleaks.toml`, `.gitleaksignore`).

## Application secrets

| Secret | Used by | Stored in (production) | Account | Owner | Rotation impact | Last rotated |
|---|---|---|---|---|---|---|
| `BETTER_AUTH_SECRET` | API (sessions, tokens) | Vercel `repairos-api`, Production env, Sensitive | Vercel | Tech lead | Signs everyone out; outstanding reset/invite links stop working; **every stored 2FA secret and backup code becomes unreadable**, so users with 2FA on cannot sign in until support resets their 2FA. Follow [Rotating `BETTER_AUTH_SECRET`](#rotating-better_auth_secret-2fa-secrets-and-backup-codes) | – (create at launch) |
| `FIELD_ENCRYPTION_KEY` | API (device passcodes, AES-256-GCM) | Vercel API, Sensitive | Vercel | Tech lead | Rotate by **adding** a key: `FIELD_ENCRYPTION_KEY="v2:<new>,v1:<old>"` (new first). Never drop the old entry until a re-encryption script has moved every value (`needsReencryption`), or stored passcodes become unreadable | – |
| `INTERNAL_SSR_SECRET` | Web SSR → API (public pages, internal health version) | Vercel API **and** web, same value | Vercel | Tech lead | Change both at once and redeploy both; public pages 401 in between | – |
| `CRON_SECRET` | Vercel Cron → API `/api/cron/*` | Vercel API (Vercel sends it as Bearer) | Vercel | Tech lead | Next cron run 401s if only one side changed | – |
| `STORAGE_SIGNING_SECRET` | API (signed photo URLs) | Vercel API | Vercel | Tech lead | Existing signed URLs expire early (short-lived anyway) | – |
| `DATABASE_URL` / `DATABASE_URL_UNPOOLED` | API migrations / owner role | Vercel API (set by the Neon integration) | Neon | Tech lead | Reset in Neon → update Vercel → redeploy | – |
| `APP_DATABASE_URL` / `APP_DB_PASSWORD` | API runtime role `repairos_app` (RLS) | Vercel API | Neon | Tech lead | `pnpm db:migrate` (sync-app-role) sets the new password; redeploy | – |
| `REDIS_URL` | API, worker (limits, queues) | Vercel API (Upstash/Redis integration) | Upstash / Redis provider | Tech lead | Rate-limit counters reset; no data loss | – |
| `BLOB_READ_WRITE_TOKEN` | API (private Blob photos) | Vercel API (set by the Blob integration) | Vercel | Tech lead | Reconnect the store; redeploy | – |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | API (if `STORAGE_PROVIDER=s3`) | Vercel API | R2 / S3 | Tech lead | Create the new key, deploy, then revoke the old one | – |
| `RESEND_API_KEY` | API (email) | Vercel API | Resend | Tech lead | Emails fail until redeployed with the new key | – |
| `RESEND_WEBHOOK_SECRET` | API (delivery webhooks) | Vercel API | Resend | Tech lead | Webhooks 401 until both sides match | – |
| `STRIPE_SECRET_KEY` | API (billing) | Vercel API; **live key only in production** (`sk_live_`) | Stripe | Product owner + tech lead | Roll in the Stripe dashboard (it keeps the old key for a grace period) | – |
| `STRIPE_WEBHOOK_SECRET` | API (Stripe webhooks) | Vercel API | Stripe | Tech lead | Webhooks fail signature until updated | – |
| `TWILIO_AUTH_TOKEN` (+ SIDs) | API/worker (SMS, WhatsApp) | Vercel API (when messaging is live, P3) | Twilio | Tech lead | Secondary token lets you swap without downtime | – |
| `META_WHATSAPP_ACCESS_TOKEN`, `META_WHATSAPP_APP_SECRET`, `META_WHATSAPP_VERIFY_TOKEN` | API (WhatsApp Cloud) | Vercel API (when live) | Meta Business | Tech lead | Webhook verification and sends fail until updated | – |
| `SENTRY_DSN` | API, worker, web server | Vercel API + web (not really secret, but keep it server-side) | Sentry | Tech lead | Errors go nowhere until updated | – |
| `NEXT_PUBLIC_SENTRY_DSN` | Browser | Vercel web (public by design) | Sentry | Tech lead | Rebuild the web app | – |
| `NEXT_PUBLIC_POSTHOG_KEY` | Browser (app pages) | Vercel web (public by design, write-only key) | PostHog | Product owner | Rebuild the web app | – |
| `DEMO_PASSWORD` | Staging seed only | Vercel API **Preview/staging only**. Never in production | Vercel | Tech lead | Re-seed staging | n/a |

### Rotating `BETTER_AUTH_SECRET` (2FA secrets and backup codes)

Better Auth encrypts each user's TOTP secret and backup codes (`two_factors.secret`, `two_factors.backupCodes`) with
`BETTER_AUTH_SECRET` (story AS1.6: "encrypted at rest"; they are encrypted, not hashed). After a rotation nothing can
decrypt them:

- the sign-in code step answers "That code didn't work" for every user with 2FA on, so **those users are locked out**;
- the Security page shows 0 backup codes left (`backupCodesLeftOf` cannot read the list), and turning 2FA off or
  creating new codes fails, because both need a code that can be checked.

RepairOS does not use Better Auth's versioned `BETTER_AUTH_SECRETS` yet, and has no re-encryption script, so rotation
always costs a 2FA reset. Rotate only after a suspected leak (rule 2's yearly rotation does not apply to this secret
until versioned keys are wired). Procedure:

1. **Before.** List the affected users, with the owner `DATABASE_URL`:
   `SELECT u."id", u."email" FROM "users" u WHERE u."twoFactorEnabled"`. Keep the list out of tickets and chat.
2. **Rotate.** Generate a new value (`openssl rand -base64 32`), set it in Vercel `repairos-api` (Production,
   Sensitive), redeploy. Everyone is signed out (expected).
3. **Reset 2FA for the listed users** in one transaction, as the owner role:
   `DELETE FROM "two_factors" WHERE "userId" = ANY($1); UPDATE "users" SET "twoFactorEnabled" = false WHERE "id" = ANY($1);`
   and add one `platform_audit_logs` row per user (`action = 'auth.2fa_disabled'`, `data = {"via":"secret_rotation"}`).
4. **Tell them.** Email each listed user: two-step verification was turned off because of a security key change; sign
   in with the password and set it up again on the Security page. Owners see the 2FA prompt again.
5. **After.** Update "Last rotated" above. Old 2FA secrets in backups stay encrypted with the old value: if a backup is
   restored, restore the matching `BETTER_AUTH_SECRET` with it, or repeat step 3 for the restored users.

## Operations secrets (GitHub)

| Secret | Used by | Stored in | Owner | Notes |
|---|---|---|---|---|
| `BACKUP_DATABASE_URL` | `.github/workflows/backup.yml` | GitHub environment `production-backups` | Tech lead | Neon direct (non-pooled) owner URL; read-only use |
| `BACKUP_S3_ACCESS_KEY_ID` / `BACKUP_S3_SECRET_ACCESS_KEY` | backup job | GitHub env `production-backups` | Product owner | Write + list on the backup bucket only, no delete |
| `BACKUP_AGE_RECIPIENT` | backup job | GitHub **variable** (public key) | Tech lead | Not secret |
| age **private** key (identity) | restore drill / real restore | **Offline:** PO's and tech lead's password managers | PO + tech lead | Losing both copies makes every backup unreadable. In GitHub (`BACKUP_AGE_IDENTITY`) only if the tech lead decides so (see runbook) |
| `BACKUP_HEARTBEAT_URL` | backup job | GitHub env `production-backups` | Tech lead | Uptime monitor heartbeat |
| `VERCEL_TOKEN` (if CI deploys) | not used today: Vercel's Git integration deploys | – | – | Add here if a deploy workflow is ever added |

## Accounts that need 2FA (launch checklist ★)

GitHub (org and every member), Vercel (team), Neon, Upstash/Redis provider, Stripe, Resend, Twilio/Meta (when
live), Sentry, PostHog, the backup bucket provider (R2/B2/S3), the uptime/status provider, the domain registrar and
DNS host, and the support inbox (Google Workspace or similar). Record "2FA on: date, who checked" for each in the
launch checklist evidence.

## Scanning

- **gitleaks** runs on every PR and push and daily over the **full history** (`.github/workflows/security.yml`). The
  full history was scanned on 2026-12-26 (269 commits). Its 10 findings were all test fixtures (a placeholder
  Stripe test key in API tests, fixed test tokens, the e2e SSR secret). They are pinned one by one in
  `.gitleaksignore`, not by folder, so a new secret in a test file still fails.
- GitHub secret scanning and push protection: **turn on** in repository settings (free for public repos; for
  private repos it needs GitHub Advanced Security, so it's a PO decision).
