#!/usr/bin/env bash
# Restore drill (story §6.5): restores a backup into a NEW scratch database and checks it. Never restores over an
# existing database; refuses names that look like production. Also the first half of a real restore
# (docs/runbooks/backup-restore.md, "Real restore").
#
#   RESTORE_ADMIN_URL     URL of a role that may CREATE DATABASE on the target server (local Docker, a Neon branch…).
#   RESTORE_DB            new database name, default repairos_restore_drill_<timestamp>. Must not exist.
#   BACKUP_AGE_IDENTITY   path to the age private key file (kept offline; only on the drill machine, then deleted).
#   BACKUP_SOURCE         s3://bucket/prefix, a directory, or a specific .dump.age file. Default: newest in the source.
#   KEEP_RESTORED=1       keep the database afterwards (real restore); default drops it after the checks.
set -euo pipefail

: "${RESTORE_ADMIN_URL:?RESTORE_ADMIN_URL is required}"
: "${BACKUP_AGE_IDENTITY:?BACKUP_AGE_IDENTITY (age private key file) is required}"
: "${BACKUP_SOURCE:?BACKUP_SOURCE is required}"
DB="${RESTORE_DB:-repairos_restore_drill_$(date -u +%Y%m%d%H%M%S)}"
case "$DB" in *prod*|repairos|neondb) echo "[drill] refusing target database name '$DB'" >&2; exit 2 ;; esac
[[ "$DB" =~ ^[a-z0-9_]+$ ]] || { echo "[drill] database name must be [a-z0-9_]" >&2; exit 2; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
T0=$(date +%s)

fetch() { # $1 = remote or local path, $2 = local file
  case "$1" in s3://*) aws s3 cp --only-show-errors "$1" "$2" ;; *) cp "${1#file://}" "$2" ;; esac
}
SRC="${BACKUP_SOURCE#file://}"
if [[ "$SRC" == *.dump.age ]]; then
  FILE="$SRC"
elif [[ "$SRC" == s3://* ]]; then
  FILE="${SRC%/}/$(aws s3 ls "${SRC%/}/" | awk '{print $4}' | grep '\.dump\.age$' | sort | tail -1)"
else
  FILE="$(ls -1 "$SRC"/*.dump.age | sort | tail -1)"
fi
NAME="$(basename "$FILE" .dump.age)"
fetch "$FILE" "$WORK/b.dump.age"
fetch "${FILE%.dump.age}.manifest.json" "$WORK/m.json"

SHA=$(sha256sum "$WORK/b.dump.age" | cut -d' ' -f1)
WANT=$(node -e "console.log(require('$WORK/m.json').sha256)")
[ "$SHA" = "$WANT" ] || { echo "[drill] checksum mismatch for $NAME" >&2; exit 1; }
age -d -i "$BACKUP_AGE_IDENTITY" -o "$WORK/b.dump" "$WORK/b.dump.age"
T_FETCH=$(date +%s)

EXISTS=$(psql "$RESTORE_ADMIN_URL" -X -tAc "SELECT 1 FROM pg_database WHERE datname = '$DB'")
[ -z "$EXISTS" ] || { echo "[drill] database $DB already exists; refusing to restore over it" >&2; exit 2; }
psql "$RESTORE_ADMIN_URL" -X -q -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$DB\""
TARGET_URL=$(node -e "const u=new URL(process.argv[1]); u.pathname='/$DB'; console.log(u.toString())" "$RESTORE_ADMIN_URL")
pg_restore --no-owner --no-privileges --exit-on-error -j 4 -d "$TARGET_URL" "$WORK/b.dump"
T_RESTORE=$(date +%s)

# Checks: same latest migration, same key-table counts as at backup time, RLS still on for tenant tables.
FAIL=0
GOT_MIG=$(psql "$TARGET_URL" -X -tAc "SELECT coalesce((SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name DESC LIMIT 1),'')")
WANT_MIG=$(node -e "console.log(require('$WORK/m.json').latestMigration)")
[ "$GOT_MIG" = "$WANT_MIG" ] || { echo "[drill] latest migration $GOT_MIG != $WANT_MIG"; FAIL=1; }
for t in $(node -e "console.log(Object.keys(require('$WORK/m.json').rowCounts).join(' '))"); do
  want=$(node -e "console.log(require('$WORK/m.json').rowCounts['$t'])")
  [ "$want" = "-1" ] && continue
  got=$(psql "$TARGET_URL" -X -tAc "SELECT count(*) FROM public.\"$t\"")
  [ "$got" = "$want" ] || { echo "[drill] $t: $got rows, backup had $want"; FAIL=1; }
done
RLS_OFF=$(psql "$TARGET_URL" -X -tAc "SELECT count(*) FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'shopId' WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND NOT c.relrowsecurity")
POLICIES=$(psql "$TARGET_URL" -X -tAc "SELECT count(*) FROM pg_policies WHERE schemaname = 'public'")
[ "$RLS_OFF" = "0" ] || { echo "[drill] $RLS_OFF tenant tables without row-level security"; FAIL=1; }
[ "$POLICIES" -gt 0 ] || { echo "[drill] no RLS policies restored"; FAIL=1; }
T_END=$(date +%s)

echo "[drill] $NAME → $DB: fetch+decrypt $((T_FETCH - T0))s, restore $((T_RESTORE - T_FETCH))s, checks $((T_END - T_RESTORE))s, total $((T_END - T0))s; migration $GOT_MIG; policies $POLICIES; $( [ $FAIL = 0 ] && echo PASS || echo FAIL )"
if [ "${KEEP_RESTORED:-0}" != "1" ]; then
  psql "$RESTORE_ADMIN_URL" -X -q -c "DROP DATABASE \"$DB\" WITH (FORCE)"
else
  echo "[drill] kept $DB. Next: run 'pnpm db:migrate' against it (re-creates repairos_app grants and password)."
fi
exit $FAIL
