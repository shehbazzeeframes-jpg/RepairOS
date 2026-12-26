# Backups and restore (Sprint 7 §6.6)

Targets: **RPO ≤ 24 h** from the nightly dumps (minutes with Neon point-in-time restore), **RTO ≤ 4 h**.

| Layer | What | Where | Kept |
|---|---|---|---|
| 1. Point-in-time restore | Neon's own history (WAL) | Neon, production project | Plan-dependent, target ≥ 7 days (P5) |
| 2. Nightly logical dump | `pg_dump -Fc`, encrypted with **age** | Separate S3-compatible bucket (not Neon, not Vercel) | 30 days (bucket lifecycle rule) |
| Files | Photos, signatures, logos in Vercel Blob | Not backed up yet: **accepted risk** (story cut item 6) | – |
| Redis | Rate limits, short previews, queue state | Not backed up: nothing there that can't be lost | – |

Layer 2 exists so that losing the Neon account, a bad migration found days later, or a deleted project doesn't
lose pilots' records.

## How the nightly backup works

`.github/workflows/backup.yml` runs `scripts/ops/backup.sh` at 02:23 UTC every night:

1. Opens a read-only REPEATABLE READ transaction, exports its snapshot, and counts the key tables (shops, users,
   memberships, customers, tickets, invoices, payments, stock_movements, audit_logs) and the latest migration.
2. Runs `pg_dump -Fc --snapshot=…` on that same snapshot, so the counts match the dump exactly.
3. Encrypts the dump with the **age public key** (`BACKUP_AGE_RECIPIENT`) and deletes the plaintext.
4. Uploads `repairos-<UTC time>.dump.age` and `…manifest.json` (sha256, size, counts, migration) to the bucket.
5. Pings the uptime monitor's heartbeat URL, so a missed night alerts the tech lead.

**The runner can encrypt but never decrypt.** The private key (age identity) is not in GitHub, the bucket, Vercel
or Neon. It is kept offline: one copy in the product owner's password manager and one in the tech lead's. A stolen
bucket or a leaked CI secret therefore gives encrypted files only. If both copies of the key are lost, every dump is
unreadable, so make the second copy the same day.

### One-time setup (product owner + tech lead; the job is off until this is done)

1. **Bucket:** create a bucket in a different provider account from Neon and Vercel (Cloudflare R2, Backblaze B2 or
   AWS S3). Turn on object lock or versioning if offered. Add a lifecycle rule to delete objects after 30 days.
   Create an access key that can **only write and list this bucket**; no delete is needed.
2. **Key pair:** on the tech lead's machine, run `age-keygen -o repairos-backup.key`. It prints the public key
   (`age1…`). Store the file in both password managers, then delete it from the disk.
3. **GitHub:** create the environment `production-backups` (Settings → Environments) and add:
   - secrets: `BACKUP_DATABASE_URL` (Neon **direct** connection string of the owner role, not the `-pooler` host),
     `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_HEARTBEAT_URL` (uptime monitor heartbeat), and
     `BACKUP_AGE_IDENTITY` (the private key, **only** for the monthly drill job; leave it unset to run drills by hand
     instead);
   - variables: `BACKUP_AGE_RECIPIENT` (public key), `BACKUP_DEST` (`s3://bucket/repairos`), `BACKUP_S3_ENDPOINT`
     (e.g. `https://<account>.r2.cloudflarestorage.com`), `BACKUP_S3_REGION` (`auto` for R2);
   - **protection rules (required):** Required reviewers = the tech lead (so every run that can read these secrets
     waits for approval, including the nightly one: approve it or accept that runs wait), and Deployment branches =
     `main` only. Without them any workflow on any branch that names the environment can read the database URL and
     bucket keys. Check it on the environment page before setting `BACKUPS_ENABLED`;
   - repository variable `BACKUPS_ENABLED=true`.
4. Run the workflow by hand (Actions → Backups → Run workflow → `backup`) and check that the file appears in the bucket.
5. Test the failure alert: run it once with a wrong `BACKUP_DEST` and confirm the GitHub failure email and the
   missed heartbeat both reach the tech lead.

Storing `BACKUP_AGE_IDENTITY` in GitHub makes the monthly drill automatic, but it means a GitHub compromise could
decrypt backups. **Decision for the tech lead.** Default: leave it unset and run the drill by hand from the tech
lead's machine (below). With the key unset, the scheduled monthly drill job **skips with a notice** ("Restore drill
skipped") instead of failing, as a reminder that the drill is due by hand.

## Restore drill (before the first pilot, then monthly)

`scripts/ops/restore-drill.sh` downloads the newest dump (or the one you name), checks its sha256 against the
manifest, decrypts it, and restores it into a **new** database. It refuses to restore over an existing database or
into a name containing `prod`. It then checks that:

- the latest migration equals the manifest's;
- every key table has exactly the manifest's row count;
- every table with a `shopId` column still has row-level security on, and RLS policies exist.

It prints the timings (fetch + decrypt, restore, checks) and drops the database unless `KEEP_RESTORED=1`.

```bash
# On the tech lead's machine; the private key comes from the password manager into a temp file.
export BACKUP_AGE_IDENTITY=/tmp/repairos-backup.key
export BACKUP_SOURCE=s3://<bucket>/repairos             # AWS_* / AWS_ENDPOINT_URL set for the bucket
export RESTORE_ADMIN_URL='postgresql://…/postgres'     # a NEW Neon branch of production, or local Docker
scripts/ops/restore-drill.sh
rm -f "$BACKUP_AGE_IDENTITY"
```

The full drill, per the story, adds three steps on a Neon branch with `KEEP_RESTORED=1`:

1. `pnpm db:migrate` against the restored database: `prisma migrate status` is clean and the app role gets its
   grants and password back. Roles are cluster-level and not in the dump.
2. Point a preview API at it and run the DEPLOY.md smoke test.
3. Restore one shop's data to a point in time (Neon PITR into a branch) and compare it with production.

Record each drill in the table below: date, who, duration, problems.

### Drill record

| Date | Who | Source → target | Duration | Result / problems |
|---|---|---|---|---|
| 2026-12-26 | DevOps (agent), local | Local dev database (seeded demo data: 3 shops, 62 tickets, 12 invoices) → new local database on Postgres 16.16 | Backup 0 s (508 KB encrypted); fetch + decrypt 0 s, restore 2 s, checks 1 s, **total 3 s** | **PASS.** Latest migration matched, all 9 key-table counts matched, 73 RLS policies, no tenant table without RLS. A tampered file was refused (checksum mismatch), and restoring over an existing database was refused. Two script bugs were found and fixed during the drill (psql pipe buffering and an unclosed descriptor, which both caused hangs). **Not yet done against production:** needs the bucket, keys and production database (PO items). |

## Real restore (production incident)

**Only with the tech lead's explicit go-ahead.** Restoring changes production data.

1. Decide which layer to use. Neon PITR is the default: in the Neon console, restore to a time just before the
   incident **into a new branch**. Use the nightly dump only if Neon itself is the problem.
2. For a dump: run the drill script with `KEEP_RESTORED=1` and `RESTORE_DB=repairos_restore_<date>` against the
   target server. Then run `pnpm db:migrate` against it.
3. Check the restored branch (smoke test against a preview deployment pointed at it).
4. Switch: change the production `DATABASE_URL` / `APP_DATABASE_URL` in Vercel to the restored branch and redeploy.
   Post on the status page and in the announcement banner first.
5. Data written between the backup and the switch is lost from the restored copy. List it from the old database
   (if reachable) and tell affected shops.

### Restore one shop's deleted records (support, with the owner's written request)

1. Neon PITR to just before the deletion, into a new branch.
2. From the branch, export only that shop's rows (`WHERE "shopId" = '<id>'`) for the affected tables.
3. Insert them into production as new records where the table is append-only (invoices, payments and stock
   movements are immutable: never "restore over" them). Write an audit note naming the request.
4. Delete the branch.
