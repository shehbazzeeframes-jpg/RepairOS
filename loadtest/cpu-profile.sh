#!/usr/bin/env bash
# CPU profile of one load-test API process: loadtest/cpu-profile.sh [lt-api1] [seconds]. See cpu-profile.mjs.
set -euo pipefail
cd "$(dirname "$0")/.."
NET="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$(docker compose --profile loadtest ps -q lt-api1)")"
docker run --rm --network "$NET" -v "$PWD/loadtest/cpu-profile.mjs:/p.mjs:ro" node:22-bookworm-slim node /p.mjs "${1:-lt-api1}" "${2:-30}"
