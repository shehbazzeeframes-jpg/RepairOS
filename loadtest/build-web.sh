#!/usr/bin/env bash
# Builds the web app for the load-test stack: Next bakes the /api rewrite target in at build time, so this build points
# at the load-test nginx (lt-lb) and goes to its own folder (.next-loadtest), never replacing the normal build.
set -euo pipefail
cd "$(dirname "$0")/.."
API_URL=http://lt-lb:8080 NEXT_DIST_DIR=.next-loadtest NEXT_TELEMETRY_DISABLED=1 pnpm --filter @repairos/web exec next build
