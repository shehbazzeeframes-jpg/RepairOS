#!/usr/bin/env node
/**
 * Story §7 BF5: the hourly digest cron needs Vercel Pro (Hobby rejects crons more frequent than once a day, and the
 * deploy fails). apps/api/vercel.json therefore holds only Hobby-safe crons; this script checks that and, when the
 * team is on Pro, writes the Pro set.
 *
 *   node scripts/ops/vercel-crons.mjs --check            # CI: fails if vercel.json has crons the plan cannot run
 *   node scripts/ops/vercel-crons.mjs --plan pro --write  # after the upgrade to Pro (tech lead go-ahead), commit it
 *
 * The plan comes from --plan or VERCEL_PLAN (hobby | pro), default hobby.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'apps', 'api', 'vercel.json');
const args = process.argv.slice(2);
const plan = (args.includes('--plan') ? args[args.indexOf('--plan') + 1] : process.env.VERCEL_PLAN || 'hobby').toLowerCase();

export const CRONS = {
  hobby: [{ path: '/api/cron/daily', schedule: '17 3 * * *' }],
  pro: [
    { path: '/api/cron/daily', schedule: '17 3 * * *' },
    // Hourly low-stock digest (shops that chose "hourly") + the notification tick.
    { path: '/api/cron/hourly', schedule: '7 * * * *' },
  ],
};

/** True when the schedule runs at most once a day (fixed minute and hour). */
export function isDailyOrLess(schedule) {
  const [min, hour] = schedule.trim().split(/\s+/);
  return /^\d+$/.test(min) && /^\d+$/.test(hour);
}

const json = JSON.parse(readFileSync(file, 'utf8'));
if (args.includes('--write')) {
  if (!CRONS[plan]) throw new Error(`unknown plan ${plan}`);
  json.crons = CRONS[plan];
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  console.log(`[crons] wrote the ${plan} cron set to apps/api/vercel.json`);
} else {
  const bad = plan === 'pro' ? [] : (json.crons ?? []).filter((c) => !isDailyOrLess(c.schedule));
  if (bad.length) {
    console.error(`[crons] ${bad.map((c) => `${c.path} "${c.schedule}"`).join(', ')}: more than daily, which Vercel Hobby rejects.`);
    console.error('[crons] Set VERCEL_PLAN=pro only once the team is on Pro (docs/DEPLOY.md, "Crons").');
    process.exit(1);
  }
  console.log(`[crons] OK for ${plan}: ${(json.crons ?? []).map((c) => `${c.path} ${c.schedule}`).join('; ')}`);
}
