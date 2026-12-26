// k6 run scenarios/public-burst.js — see loadtest/README.md. Pass criteria are k6 thresholds (non-zero exit on failure).
import { buildOptions } from '../lib/profiles.js';

export { setup, mixedJourney, publicPage, limitProbe } from '../lib/profiles.js';
export const options = buildOptions('public-burst');
