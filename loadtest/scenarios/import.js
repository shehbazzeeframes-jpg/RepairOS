// k6 run scenarios/import.js — Baseline mix plus a 5,000-row customer import every IMPORT_EVERY (default 2m) for
// DURATION (default 10m). See loadtest/README.md. Pass criteria are k6 thresholds (non-zero exit on failure).
import { buildOptions } from '../lib/profiles.js';

export { setup, mixedJourney, customerImport } from '../lib/profiles.js';
export const options = buildOptions('import');
