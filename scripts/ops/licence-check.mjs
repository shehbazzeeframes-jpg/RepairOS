#!/usr/bin/env node
/**
 * Licence check for production dependencies (story §1.6): fails on copyleft or unknown licences we have not reviewed.
 * Uses `pnpm licenses list --prod --json` (no network).
 */
import { execFileSync } from 'node:child_process';

const ALLOWED = new Set([
  'MIT', 'MIT-0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0',
  'CC-BY-4.0', 'Unlicense', 'Python-2.0', 'MPL-2.0', 'WTFPL', '(MIT OR Apache-2.0)', '(MIT OR CC0-1.0)',
  'Apache-2.0 OR MIT', 'MIT OR Apache-2.0', '(BSD-2-Clause OR MIT OR Apache-2.0)', '(MPL-2.0 OR Apache-2.0)', '(Apache-2.0 AND MIT)',
]);
// Reviewed one by one: package → why it is acceptable.
const REVIEWED = {
  // Functional Source License 1.1 (becomes Apache-2.0 after two years): Sentry's CLI, a transitive dependency of
  // @sentry/node via @sentry/bundler-plugins. FSL only forbids offering a competing product; using it is allowed.
  sentry: 'FSL-1.1-Apache-2.0 Sentry CLI, use permitted (not a competing service)',
  // LGPL-3.0-or-later native image library bundled by Next's optional `sharp`; dynamically linked, unmodified.
  '@img/sharp-libvips-linux-x64': 'LGPL, dynamically linked by sharp (Next image optimisation)',
  '@img/sharp-libvips-linuxmusl-x64': 'LGPL, dynamically linked by sharp (Next image optimisation)',
  '@img/sharp-libvips-linux-arm64': 'LGPL, dynamically linked by sharp (Next image optimisation)',
  '@img/sharp-libvips-darwin-arm64': 'LGPL, dynamically linked by sharp (Next image optimisation)',
};

const out = execFileSync('pnpm', ['licenses', 'list', '--prod', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 });
const byLicence = JSON.parse(out);
const bad = [];
for (const [licence, pkgs] of Object.entries(byLicence)) {
  if (ALLOWED.has(licence)) continue;
  for (const p of pkgs) if (!REVIEWED[p.name]) bad.push(`${p.name}@${p.versions?.join(',') ?? p.version}: ${licence}`);
}
if (bad.length) {
  for (const b of bad) console.error(`[licence] ${b}`);
  console.error('[licence] FAIL: review these licences, then add them to ALLOWED or REVIEWED with a reason.');
  process.exit(1);
}
console.log(`[licence] OK (${Object.keys(byLicence).length} licence kinds)`);
