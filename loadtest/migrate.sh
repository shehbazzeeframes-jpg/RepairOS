#!/usr/bin/env bash
# Applies migrations to the load-test database (lt-postgres on localhost:55432) and sets the app role's password,
# without touching your .env. Fixed throwaway credentials (loadtest/config/userlist.txt), local Docker only.
set -euo pipefail
cd "$(dirname "$0")/../packages/db"
export DATABASE_URL=postgresql://repairos:loadtest@localhost:55432/repairos_loadtest
export APP_DATABASE_URL=postgresql://repairos_app:loadtest-app@localhost:55432/repairos_loadtest
pnpm exec prisma migrate deploy
pnpm exec tsx scripts/sync-app-role.ts
