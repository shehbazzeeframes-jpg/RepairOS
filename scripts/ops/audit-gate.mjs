#!/usr/bin/env node
/**
 * Dependency audit gate (story §1.6, SEC-10). Fails on any high or critical advisory in production dependencies unless
 * the advisory is in security/audit-allowlist.json with a reason and an expiry no more than 30 days out. Expired or
 * over-long entries fail too, so an allow-list cannot quietly become permanent. Unused entries are reported.
 *
 * Usage: node scripts/ops/audit-gate.mjs [--json <pnpm audit json file>] (default runs `pnpm audit --prod --json`).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAX_DAYS = 30;
const GATED = new Set(['high', 'critical']);

function loadAudit() {
  const i = process.argv.indexOf('--json');
  if (i > 0) return JSON.parse(readFileSync(process.argv[i + 1], 'utf8'));
  let out;
  try {
    out = execFileSync('pnpm', ['audit', '--prod', '--json'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  } catch (err) {
    // pnpm audit exits non-zero when it finds anything; the JSON is still on stdout.
    out = err.stdout;
    if (!out) throw err;
  }
  return JSON.parse(out);
}

export function evaluate(audit, allow, today = new Date()) {
  const problems = [];
  const used = new Set();
  const byId = new Map(allow.entries.map((e) => [e.id, e]));
  for (const e of allow.entries) {
    const exp = new Date(`${e.expires}T00:00:00Z`);
    const added = new Date(`${e.added}T00:00:00Z`);
    if (!e.reason || !e.owner) problems.push(`allow-list ${e.id}: needs a reason and an owner`);
    if (Number.isNaN(exp.getTime()) || Number.isNaN(added.getTime())) problems.push(`allow-list ${e.id}: bad dates`);
    else if ((exp - added) / 86_400_000 > MAX_DAYS) problems.push(`allow-list ${e.id}: expiry is more than ${MAX_DAYS} days after it was added`);
  }
  for (const adv of Object.values(audit.advisories ?? {})) {
    if (!GATED.has(adv.severity)) continue;
    const id = adv.github_advisory_id;
    const entry = byId.get(id);
    const where = `${adv.module_name} ${adv.vulnerable_versions} (${adv.findings?.[0]?.paths?.[0] ?? '?'})`;
    if (!entry) {
      problems.push(`${adv.severity.toUpperCase()} ${id} ${where} → fix: ${adv.patched_versions}`);
      continue;
    }
    used.add(id);
    if (new Date(`${entry.expires}T23:59:59Z`) < today) problems.push(`allow-list ${id} expired on ${entry.expires}: ${where}`);
  }
  const unused = allow.entries.filter((e) => !used.has(e.id)).map((e) => e.id);
  return { problems, unused };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const allow = JSON.parse(readFileSync(join(root, 'security', 'audit-allowlist.json'), 'utf8'));
  const audit = loadAudit();
  const { problems, unused } = evaluate(audit, allow);
  const m = audit.metadata?.vulnerabilities ?? {};
  console.log(`[audit] prod: critical ${m.critical ?? 0}, high ${m.high ?? 0}, moderate ${m.moderate ?? 0}, low ${m.low ?? 0}`);
  for (const id of unused) console.log(`[audit] allow-list entry ${id} no longer matches anything: remove it`);
  if (problems.length) {
    for (const p of problems) console.error(`[audit] ${p}`);
    console.error(`[audit] FAIL: ${problems.length} problem(s). Upgrade, add a pnpm override, or allow-list with a reason and ≤ ${MAX_DAYS}-day expiry.`);
    process.exit(1);
  }
  console.log('[audit] OK');
}
