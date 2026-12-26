# Launch checklist: go / no-go for the 10 pilots

From the Sprint 7 story §8. The tech lead runs it with the product owner. Every line needs **evidence**: a link to a
CI run, a doc, or a screenshot, plus the date and who checked. **Any "no" on a ★ line is a no-go.** Lines are
checked against the **release commit**, so evidence from an older commit does not count.

Roles: **TL** tech lead · **PO** product owner · **DO** DevOps · **QA** · **BE** backend · **FE** frontend ·
**SEC** security reviewer.

Status as of 2026-12-26 (DevOps branch `feat/s7-devops`). "Ready" means the tooling exists and the check can be run;
it does not mean the line is ticked.

## Security

| ★ | Line | Owner | How it's verified | Status |
|---|---|---|---|---|
| ★ | Security review done; **0 open critical/high** findings | SEC + TL | `docs/security/sprint7-review.md`: every critical/high finding has a fix commit and a re-test note | Review in; fixes in progress across teams |
| ★ | Cross-tenant probe, RLS catalogue test, permission matrix test green in CI on the release commit | QA + BE | CI run link for the release sha (job `checks`) | Existing suites |
| ★ | CSP **enforced** on app, site and public pages; headers verified on production | DO | `curl -sI https://<web>/sign-in`, `/`, `/help/...`, `/s/<canary>` shows `content-security-policy` (not `-report-only`), HSTS, `X-Frame-Options: DENY`, `Permissions-Policy`; API `curl -sI …/api/health` shows `default-src 'none'`. The mocked e2e suite already runs under `CSP_MODE=enforce` | Ready: set `CSP_MODE=enforce` on staging, run the e2e and real suites, then production |
| ★ | Print documents work under the enforced app CSP (SEC-19) | QA | On staging with `CSP_MODE=enforce`: print the intake receipt, label, invoice and register report; no CSP violations in the browser console or in Sentry | To do on staging |
| ★ | `pnpm audit` / gitleaks clean (or allow-listed with expiry) | DO | Green `Security` workflow on the release sha (`audit` + `gitleaks` with full history). Allow-list entries not expired (`security/audit-allowlist.json`) | Ready: critical 0; 2 highs allow-listed until 2027-01-25 (deepmerge-ts under Prisma, zod 3 → 4 migration: TL decision) |
| ★ | gitleaks over the **full history** (SEC-19) | DO | `Security` → `gitleaks` job uses `fetch-depth: 0` | Done locally 2026-12-26: 269 commits, 10 findings, all test fixtures, pinned in `.gitleaksignore` |
| ★ | Production secrets fresh; inventory complete | TL | Every row of `docs/security/secrets-inventory.md` has "Last rotated" = created for production, with no staging value reused | Inventory written; values created at launch |
| ★ | 2FA on every infrastructure account (GitHub, Vercel, Neon, Redis, Stripe, Resend, Sentry, PostHog, domain registrar, uptime, backup bucket) (P13) | PO | Screenshot or settings page per account, listed in the evidence folder | PO |
| | 2FA and session list available to users; owners prompted | BE + FE | QA run of the 2FA stories | Other team |
| ★ | Rate limits hold across **two** API instances sharing Redis (SEC-19) | DO + QA | Local: load-test stack, 2 APIs behind round-robin nginx, `limits` profile: 429 after 60 requests per IP per minute (loadtest/RESULTS.md). **Staging:** repeat a burst against two warm Vercel instances | Local: **pass** (public page limit). Staging: to do |
| ★ | `TRUST_PROXY` / client IP correct on Vercel (SEC-19, SEC-13) | DO | Staging: sign in, Settings → Sessions shows your real public IP; 61 public-page loads from one phone → the 61st is throttled while another network isn't | To do on staging (local end-to-end path verified) |

## Reliability

| ★ | Line | Owner | How it's verified | Status |
|---|---|---|---|---|
| ★ | Load test: **Baseline passes**; Peak result recorded; ≥ 3× headroom over expected pilot traffic (G11) | DO + BE | `loadtest/RESULTS.md` run on the release commit, full 15-min Baseline exits 0 | **No-go today (Run 2):** with Prisma `connection_limit=10` per API, Baseline has 0 errors and every p95 in budget except checkout (424/400 ms); this 4-vCPU box serves about 85 req/s (1.7× Baseline). Needs PERF-07/round-trip work on checkout and a production pool-size decision (PERF-06) |
| ★ | Restore drill done within the last 14 days, RTO/RPO met, recorded | DO + TL | Drill record row in `docs/runbooks/backup-restore.md` against a **production** dump into a Neon branch, total time under 4 h | Script drill passed locally (3 s). Production drill needs the bucket and keys (PO) |
| ★ | Nightly backup ran successfully at least 3 nights in a row; failure alert tested | DO | Three green `Backups` runs plus files in the bucket; one deliberately failed run whose alert reached the TL | Workflow ready, disabled until `BACKUPS_ENABLED=true` |
| ★ | GitHub environment `production-backups` has protection rules: required reviewer (tech lead) and deployment branches `main` only | DO + TL | Screenshot of Settings → Environments → `production-backups` (`docs/runbooks/backup-restore.md`, step 3) | To do with the backup secrets (PO/TL) |
| ★ | Sentry receives errors from web, API and queue consumers in production (test error); scrubbing test green | DO | Trigger one test error per service (API: a temporary internal route, or a bad cron call in staging first; web: a test button in a preview; queue: a failing job) and link the events, tagged with release, environment and requestId. CI: `apps/api/test/ops-sprint7.test.ts` (mock transport scrub) and `packages/observability` tests green | Code ready, no-op without DSN; accounts are PO items |
| ★ | Uptime monitor and status page live; alert reaches the tech lead (test) | DO + PO | Monitors per DEPLOY.md "Monitoring" (health, home, sign-in, canary `/s/…`, backup heartbeat); pause the canary once to see the alert | Docs ready; account is a PO item |
| | Runbook written; rollback of a deploy rehearsed once on staging | TL + DO | Backup/restore runbook exists; rollback: Vercel → Deployments → previous → "Instant Rollback" on staging, with the time noted | Backup runbook done; incident runbook and rehearsal to do |

## Product

| ★ | Line | Owner | How it's verified | Status |
|---|---|---|---|---|
| ★ | Production environment up per §6.7; canary shop passes the DEPLOY.md smoke test in production | TL + DO | DEPLOY.md "Production" done; smoke test (step 8) in the canary shop, screenshots | Docs ready; **needs TL go-ahead to deploy production** |
| ★ | Email sending live (Resend, verified domain, SPF/DKIM/DMARC) (P3) | PO + TL | Resend domain page all green; invite email received at an external address with DKIM pass | PO |
| ★ | Billing for pilots in place; no pilot can be charged by mistake | BE + PO | `fake`/`none` refused in production (startup test); Subscribe hidden and refused for complimentary shops (QA) | Other team |
| ★ | Customer import and open-ticket import pass QA in US, UK and PK formats, including undo | QA | Sprint 7 QA report | Other team |
| ★ | Help center launch articles published (P15); contextual help on check-in, ticket, POS, register and import | FE + PO | Pages live on staging; PO approval | Other team |
| | Sprint 6 and Sprint 7 QA: no open S1/S2 bugs | QA | QA reports | — |
| | Messaging live, or pilots told the email + WhatsApp click-to-chat plan | PO | Help article plus onboarding script | PO |

## Legal and commercial (product owner)

| ★ | Line | Owner | How it's verified |
|---|---|---|---|
| ★ | Terms and Privacy reviewed by a lawyer and published, or a signed pilot agreement covering them (P8) | PO | Published URLs or signed agreements |
| ★ | DPA available to pilots (UK GDPR / processor terms) (P8, P10) | PO | DPA link on the site or attached to the agreement |
| ★ | Pilot terms decided (price/complimentary period, length, feedback) (P6) | PO | Written terms |
| | PK pilots only: PK price confirmed (P1) and FBR check done (P7) | PO | Note from the PK shops |
| | Accountant items answered before any pilot pays (P9) | PO | Accountant's reply |

## Support

| ★ | Line | Owner | How it's verified |
|---|---|---|---|
| ★ | Support inbox monitored, reply target agreed (P16); support runbook (2FA reset, import help, restore one shop) written | PO + TL | Inbox test reply within the target; runbook links (restore one shop: `docs/runbooks/backup-restore.md`) |
| | Each pilot gets an onboarding call slot and a week-1 feedback check-in | PO | Calendar |

## Product-owner accounts and keys still needed (DevOps view)

Sentry (EU org), PostHog (EU project), uptime/status provider, Vercel Pro (for production and the hourly cron),
the production Neon plan (PITR ≥ 7 days), the backup bucket in a separate provider account, and the age backup key
pair with two offline copies. Optional: GitHub secret scanning (Advanced Security for private repos).
