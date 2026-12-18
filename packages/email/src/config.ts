import { defaultOutboxDir, OutboxEmailProvider } from './outbox';
import type { EmailProvider } from './provider';
import { type RecordedEmailStore, RecordingEmailProvider } from './recording';
import { ResendEmailProvider } from './resend';

export interface EmailConfig {
  /**
   * EMAIL_PROVIDER when set (resend | outbox | disabled); otherwise "resend" when RESEND_API_KEY is set, else the dev
   * file outbox. "disabled" (nothing sent, emails recorded for testers) is allowed outside development/test only with
   * REPAIROS_ENV=staging.
   */
  provider: 'resend' | 'outbox' | 'disabled';
  resendApiKey: string | null;
  from: string;
  outboxDir: string;
}

export const DEV_EMAIL_FROM = 'RepairOS <no-reply@repairos.local>';

/** NODE_ENV values where the file outbox and dev-only routes are allowed. Anything else is treated as production. */
export const DEV_NODE_ENVS: readonly string[] = ['development', 'test'];

/** M2: NODE_ENV must be set explicitly (no silent "development" default that would switch on dev-only behaviour). */
export function requireNodeEnv(env: NodeJS.ProcessEnv = process.env): string {
  const nodeEnv = env.NODE_ENV?.trim();
  if (!nodeEnv) {
    throw new Error('Missing required environment variable NODE_ENV (development, test or production; see .env.example)');
  }
  return nodeEnv;
}

export const isDevNodeEnv = (nodeEnv: string): boolean => DEV_NODE_ENVS.includes(nodeEnv);

/**
 * REPAIROS_ENV=staging marks a tester/demo deployment of a production build. It only ever relaxes what staging needs
 * (email and messaging may be switched off, the demo seed may run); unset or any other value means a real deployment.
 */
export const isStagingEnv = (env: NodeJS.ProcessEnv = process.env): boolean => env.REPAIROS_ENV?.trim().toLowerCase() === 'staging';

const EMAIL_PROVIDERS = ['resend', 'outbox', 'disabled'] as const;

/**
 * Reads NODE_ENV, EMAIL_PROVIDER, RESEND_API_KEY, EMAIL_FROM, EMAIL_OUTBOX_DIR and REPAIROS_ENV. D6/M2: unless NODE_ENV
 * is development or test, both RESEND_API_KEY and EMAIL_FROM are required (the process refuses to start instead of
 * silently writing to a file outbox). The one exception is a staging deployment (REPAIROS_ENV=staging) that chooses
 * EMAIL_PROVIDER=disabled: nothing is sent and emails are only recorded for testers.
 */
export function loadEmailConfig(env: NodeJS.ProcessEnv = process.env): EmailConfig {
  const nodeEnv = requireNodeEnv(env);
  const resendApiKey = env.RESEND_API_KEY?.trim() || null;
  const from = env.EMAIL_FROM?.trim() || null;
  const raw = env.EMAIL_PROVIDER?.trim().toLowerCase() || null;
  if (raw !== null && !(EMAIL_PROVIDERS as readonly string[]).includes(raw)) {
    throw new Error(`EMAIL_PROVIDER must be one of ${EMAIL_PROVIDERS.join(', ')} (got "${raw}")`);
  }
  const provider = (raw ?? (resendApiKey ? 'resend' : 'outbox')) as EmailConfig['provider'];
  if (!isDevNodeEnv(nodeEnv)) {
    if (provider === 'disabled') {
      if (!isStagingEnv(env)) {
        throw new Error(`EMAIL_PROVIDER=disabled is only allowed with REPAIROS_ENV=staging (NODE_ENV=${nodeEnv} sends email through Resend; see .env.example)`);
      }
    } else {
      const missing = [!resendApiKey && 'RESEND_API_KEY', !from && 'EMAIL_FROM'].filter(Boolean);
      if (missing.length) {
        throw new Error(
          `Missing required environment variable ${missing.join(' and ')}: NODE_ENV=${nodeEnv} sends email through Resend (see .env.example)`,
        );
      }
      if (provider === 'outbox') throw new Error(`EMAIL_PROVIDER=outbox is only allowed in development/test (NODE_ENV=${nodeEnv})`);
    }
  } else if (provider === 'resend' && !resendApiKey) {
    throw new Error('Missing required environment variable RESEND_API_KEY: EMAIL_PROVIDER=resend (see .env.example)');
  }
  return {
    provider,
    resendApiKey: provider === 'resend' ? resendApiKey : null,
    from: from ?? DEV_EMAIL_FROM,
    outboxDir: env.EMAIL_OUTBOX_DIR?.trim() || defaultOutboxDir(),
  };
}

export function createEmailProvider(config: EmailConfig, deps: { fetch?: typeof fetch; recordedStore?: RecordedEmailStore | null } = {}): EmailProvider {
  if (config.provider === 'disabled') return new RecordingEmailProvider(deps.recordedStore ?? null);
  if (config.provider === 'resend' && config.resendApiKey) {
    return new ResendEmailProvider({ apiKey: config.resendApiKey, from: config.from, fetch: deps.fetch });
  }
  return new OutboxEmailProvider(config.outboxDir, config.from);
}
