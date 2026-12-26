#!/usr/bin/env bash
# Prints PrismaService's counters (roundTrips, transactions, standaloneOps, statementCount) for each load-test API.
# Needs the stack started with LT_API_NODE_OPTIONS=--inspect=0.0.0.0:9229. See prisma-counters.mjs.
set -euo pipefail
cd "$(dirname "$0")/.."
NET="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$(docker compose --profile loadtest ps -q lt-api1)")"
docker run --rm --network "$NET" -v "$PWD/loadtest/prisma-counters.mjs:/c.mjs:ro" node:22-bookworm-slim node /c.mjs "${1:-lt-api1,lt-api2}"
