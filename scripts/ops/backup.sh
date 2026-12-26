#!/usr/bin/env bash
# Nightly encrypted Postgres backup (story §6.5). Runs from .github/workflows/backup.yml; can be run by hand.
#
#   BACKUP_DATABASE_URL   direct (not pooled) URL of a role that can read every table, e.g. the owner role.
#                         Neon: the "direct" connection string, not the -pooler host.
#   BACKUP_AGE_RECIPIENT  age public key (age1…). The matching private key is NOT on the runner or in the bucket:
#                         it is kept offline by the tech lead + product owner (docs/runbooks/backup-restore.md).
#   BACKUP_DEST           s3://bucket/prefix (any S3-compatible store; AWS_* / AWS_ENDPOINT_URL from secrets)
#                         or a local directory (file:///path or /path) for drills.
#   BACKUP_LABEL          optional name part, default "repairos".
#
# Output: <label>-<UTC timestamp>.dump.age + .manifest.json (sha256 of the encrypted file, sizes, pg version, latest
# migration, row counts of key tables taken in the same snapshot as the dump).
set -euo pipefail

: "${BACKUP_DATABASE_URL:?BACKUP_DATABASE_URL is required}"
: "${BACKUP_AGE_RECIPIENT:?BACKUP_AGE_RECIPIENT (age public key) is required}"
: "${BACKUP_DEST:?BACKUP_DEST is required}"
LABEL="${BACKUP_LABEL:-repairos}"
case "$BACKUP_AGE_RECIPIENT" in age1*) ;; *) echo "[backup] BACKUP_AGE_RECIPIENT must be an age public key (age1…)" >&2; exit 2 ;; esac

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="${LABEL}-${STAMP}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
START=$(date +%s)

# Key tables counted inside one REPEATABLE READ snapshot that pg_dump then reuses (--snapshot), so the manifest
# matches the dump exactly and the restore drill can compare counts.
KEY_TABLES="shops users memberships customers tickets invoices payments stock_movements audit_logs"

# stdbuf: psql block-buffers stdout on a pipe, which would deadlock the line-by-line reads below.
coproc PSQL { stdbuf -o0 psql "$BACKUP_DATABASE_URL" -X -q -t -A -v ON_ERROR_STOP=1; }
exec 3>&"${PSQL[1]}" 4<&"${PSQL[0]}"
echo "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();" >&3
read -r SNAPSHOT <&4
COUNTS="{"
for t in $KEY_TABLES; do
  echo "SELECT CASE WHEN to_regclass('public.$t') IS NULL THEN -1 ELSE (SELECT count(*) FROM public.\"$t\") END;" >&3
  read -r n <&4
  COUNTS="${COUNTS}\"$t\":$n,"
done
COUNTS="${COUNTS%,}}"
echo "SELECT coalesce((SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name DESC LIMIT 1), '');" >&3
read -r MIGRATION <&4
echo "SHOW server_version;" >&3
read -r PGVER <&4

# Custom format (compressed, selective restore). Roles and passwords are cluster-level and not in the dump: the
# restore recreates the app role's grants with `pnpm db:migrate` (sync-app-role).
pg_dump "$BACKUP_DATABASE_URL" --snapshot="$SNAPSHOT" -Fc -Z 6 --no-owner --no-privileges -f "$WORK/$NAME.dump"
echo "COMMIT;" >&3
PSQL_IN=${PSQL[1]}
exec 3>&- 4<&-
eval "exec ${PSQL_IN}>&-" # psql exits on EOF
wait "$PSQL_PID" 2>/dev/null || true

age -r "$BACKUP_AGE_RECIPIENT" -o "$WORK/$NAME.dump.age" "$WORK/$NAME.dump"
rm -f "$WORK/$NAME.dump" # plaintext never leaves the runner
SHA=$(sha256sum "$WORK/$NAME.dump.age" | cut -d' ' -f1)
SIZE=$(stat -c %s "$WORK/$NAME.dump.age")
cat > "$WORK/$NAME.manifest.json" <<JSON
{"name":"$NAME","createdAt":"$STAMP","sha256":"$SHA","bytes":$SIZE,"serverVersion":"$PGVER","latestMigration":"$MIGRATION","rowCounts":$COUNTS,"format":"pg_dump -Fc, age-encrypted"}
JSON

case "$BACKUP_DEST" in
  s3://*)
    aws s3 cp --only-show-errors "$WORK/$NAME.dump.age" "${BACKUP_DEST%/}/$NAME.dump.age"
    aws s3 cp --only-show-errors "$WORK/$NAME.manifest.json" "${BACKUP_DEST%/}/$NAME.manifest.json"
    ;;
  *)
    DIR="${BACKUP_DEST#file://}"
    mkdir -p "$DIR"
    cp "$WORK/$NAME.dump.age" "$WORK/$NAME.manifest.json" "$DIR/"
    ;;
esac
echo "[backup] $NAME ok: ${SIZE} bytes, sha256 ${SHA:0:12}…, ${MIGRATION}, $(( $(date +%s) - START ))s"
