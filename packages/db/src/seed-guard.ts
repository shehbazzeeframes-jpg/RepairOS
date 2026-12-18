/**
 * Who may run the demo seed, and with which password (deploy/staging).
 *
 * - Development/test (NODE_ENV development, test or unset): allowed; every demo account uses DEV_DEMO_PASSWORD.
 * - Any other NODE_ENV (production builds, e.g. the staging API on Railway): refused unless ALL of
 *     REPAIROS_ENV=staging, DEMO_SEED=1 and DEMO_PASSWORD (12+ characters, not the public dev password) are set.
 *   The demo accounts then use DEMO_PASSWORD, and customer emails use a reserved domain so nothing is ever sent to a
 *   real inbox.
 * - REPAIROS_ENV=production refuses in every mode, so a production database can never be seeded by accident.
 */
export const DEV_DEMO_PASSWORD = 'Password123!';
export const DEMO_PASSWORD_MIN_LENGTH = 12;

export interface SeedMode {
  /** "dev": local/CI seed. "staging": production build on the staging environment. */
  mode: 'dev' | 'staging';
  /** Password of every demo account. */
  password: string;
}

export class SeedRefusedError extends Error {
  constructor(reason: string) {
    super(`Refusing to seed demo users and shops: ${reason}`);
    this.name = 'SeedRefusedError';
  }
}

const isDevNodeEnv = (nodeEnv: string | undefined): boolean => !nodeEnv || nodeEnv === 'development' || nodeEnv === 'test';

export function resolveSeedMode(env: Record<string, string | undefined> = process.env): SeedMode {
  const nodeEnv = env.NODE_ENV?.trim() || undefined;
  const repairosEnv = env.REPAIROS_ENV?.trim().toLowerCase() || undefined;
  if (repairosEnv === 'production') throw new SeedRefusedError('REPAIROS_ENV=production');
  if (isDevNodeEnv(nodeEnv)) return { mode: 'dev', password: DEV_DEMO_PASSWORD };

  const why = `NODE_ENV=${nodeEnv} needs REPAIROS_ENV=staging, DEMO_SEED=1 and DEMO_PASSWORD`;
  if (repairosEnv !== 'staging') throw new SeedRefusedError(`${why} (REPAIROS_ENV is ${repairosEnv ? `"${repairosEnv}"` : 'not set'})`);
  if (env.DEMO_SEED?.trim() !== '1') throw new SeedRefusedError(`${why} (DEMO_SEED is not 1)`);
  // Not trimmed: the password is used exactly as typed.
  const password = env.DEMO_PASSWORD ?? '';
  if (password.length < DEMO_PASSWORD_MIN_LENGTH) {
    throw new SeedRefusedError(`DEMO_PASSWORD must be at least ${DEMO_PASSWORD_MIN_LENGTH} characters`);
  }
  if (password === DEV_DEMO_PASSWORD) throw new SeedRefusedError('DEMO_PASSWORD must not be the public development password');
  return { mode: 'staging', password };
}
