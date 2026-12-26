#!/usr/bin/env bash
# Runs one k6 profile against the local load-test stack and writes loadtest/results/<profile>-<time>.json.
#   loadtest/run.sh baseline [k6 args…]       e.g. DURATION=3m loadtest/run.sh peak
# Profiles: baseline peak spike public-burst soak limits. Pass criteria are k6 thresholds (exit 99 on failure).
set -euo pipefail
cd "$(dirname "$0")/.."
P="${1:?profile: baseline | peak | spike | public-burst | soak | import | limits}"; shift || true
[ -f "loadtest/scenarios/$P.js" ] || { echo "unknown profile $P" >&2; exit 2; }
[ -f loadtest/.data/fixtures.json ] || { echo "no fixtures: run pnpm loadtest:seed first" >&2; exit 2; }
mkdir -p loadtest/results
OUT="/loadtest/results/$P-$(date -u +%Y%m%dT%H%M%SZ).json"
LT_UID="$(id -u)" LT_GID="$(id -g)" docker compose --profile loadtest-run run --rm \
  -e DURATION="${DURATION:-}" -e RATE="${RATE:-}" -e LOADTEST_DEBUG="${LOADTEST_DEBUG:-}" \
  -e IMPORT_EVERY="${IMPORT_EVERY:-}" -e IMPORT_ROWS="${IMPORT_ROWS:-}" -e WARMUP="${WARMUP:-}" -e COOLDOWN="${COOLDOWN:-}" \
  k6 run --summary-export "$OUT" "scenarios/$P.js" "$@"
