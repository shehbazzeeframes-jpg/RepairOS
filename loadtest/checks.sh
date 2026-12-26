#!/usr/bin/env bash
# Post-run correctness checks (stock ledger, money per invoice and refund, numbering, notification lag) on the local
# load-test database. Read-only. LT_DB picks the database (default repairos_loadtest).
set -euo pipefail
DB="${LT_DB:-repairos_loadtest}"
[[ "$DB" =~ ^repairos_(loadtest|s7lt) ]] || { echo "refusing: $DB is not a load-test database" >&2; exit 2; }
psql "postgresql://repairos:loadtest@localhost:55432/$DB" -v ON_ERROR_STOP=1 -X -f "$(dirname "$0")/checks.sql"
