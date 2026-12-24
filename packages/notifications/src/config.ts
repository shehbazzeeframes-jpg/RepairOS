import { createHash } from 'node:crypto';
import { type BillingProviderName, DEFAULT_SMS_SEGMENTS_PLAN, DEFAULT_SMS_SEGMENTS_TRIAL, GRACE_DELAY_SECONDS, parseBillingEnv } from '@repairos/contracts';
import { type FieldKeyring, isFieldKeyUnset, parseFieldKeyring } from '@repairos/db';
import { isDevNodeEnv, requireNodeEnv } from '@repairos/email';

/**
 * Settings shared by the API and the worker for customer notifications (Sprint 3 §6; tech lead B28: allowances are
 * configuration).
 */
export interface NotifyConfig {
  nodeEnv: string;
  /** Public web app URL: status links `{appUrl}/s/{token}`, unsubscribe page `{appUrl}/u/{token}`. */
  appUrl: string;
  /**
   * Public base URL of the API as providers reach it (PUBLIC_WEBHOOK_BASE_URL): Twilio status callbacks and
   * signature checks use `{publicApiUrl}/api/webhooks/twilio/{webhookKey}/status`, emails' List-Unsubscribe uses
   * `{publicApiUrl}/api/public/unsubscribe/{token}`. Never taken from a Host header.
   */
  publicApiUrl: string;
  /** Monthly SMS segments of a paid shop (SMS_SEGMENTS_PLAN, B28). */
  smsSegmentsPlan: number;
  /** Monthly SMS segments of a shop in its trial without a subscription (SMS_SEGMENTS_TRIAL). */
  smsSegmentsTrial: number;
  /**
   * Sprint 6 BILLING_PROVIDER (F23): `none` makes every shop complimentary (plan allowance, never read-only). The
   * allowance itself comes from the shop's billing row (contracts `billingAccess`, F30).
   */
  billingProvider: BillingProviderName;
  /**
   * Deprecated: BILLING_ASSUME_PAID=1 is read as BILLING_PROVIDER=none (kept so tests and demos that set it keep
   * working). `true` here forces `none`.
   */
  billingAssumePaid: boolean;
  /** AES-256-GCM keys for public-link tokens and subaccount auth tokens (FIELD_ENCRYPTION_KEY). */
  keyring: FieldKeyring;
  /** Svix secret of the Resend webhook (`whsec_…`); null = Resend webhooks are refused (403). */
  resendWebhookSecret: string | null;
  /**
   * Grace delay of automatic status messages in seconds (NOTIFICATION_GRACE_SECONDS, default contracts
   * GRACE_DELAY_SECONDS = 60, allowed 0–600; below 60 only in development/test, so the real-stack QA suite can wait
   * less).
   */
  graceSeconds: number;
}

/** NOTIFICATION_GRACE_SECONDS → seconds (see NotifyConfig.graceSeconds). */
export function parseGraceSeconds(raw: string | undefined, dev: boolean): number {
  const v = raw?.trim();
  if (!v) return GRACE_DELAY_SECONDS;
  const n = Number(v);
  if (!/^\d+$/.test(v) || n > 600) throw new Error('NOTIFICATION_GRACE_SECONDS must be a whole number of seconds from 0 to 600');
  if (n < GRACE_DELAY_SECONDS && !dev) throw new Error(`NOTIFICATION_GRACE_SECONDS below ${GRACE_DELAY_SECONDS} is only allowed in development/test`);
  return n;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * A fixed development key used only when FIELD_ENCRYPTION_KEY is unset in development/test (public links still
 * work locally). Production refuses to start without a real key (the API's loadConfig already enforces it).
 */
function devKeyring(): FieldKeyring {
  return parseFieldKeyring(createHash('sha256').update('repairos-dev-public-links-not-secret').digest('base64'));
}

export function loadNotifyConfig(env: NodeJS.ProcessEnv = process.env): NotifyConfig {
  const nodeEnv = requireNodeEnv(env);
  const dev = isDevNodeEnv(nodeEnv);
  const appUrl = (env.APP_URL ?? 'http://localhost:3000').trim().replace(/\/+$/, '');
  const publicApiUrl = (env.PUBLIC_WEBHOOK_BASE_URL?.trim() || (dev ? (env.API_URL?.trim() || `http://localhost:${env.PORT ?? 4000}`) : '')).replace(/\/+$/, '');
  if (!publicApiUrl) throw new Error('Missing required environment variable PUBLIC_WEBHOOK_BASE_URL (public API URL for webhooks; see .env.example)');
  let keyring: FieldKeyring;
  if (dev && isFieldKeyUnset(env.FIELD_ENCRYPTION_KEY)) keyring = devKeyring();
  else keyring = parseFieldKeyring(env.FIELD_ENCRYPTION_KEY);
  const resendWebhookSecret = env.RESEND_WEBHOOK_SECRET?.trim() || null;
  if (!dev && env.RESEND_API_KEY?.trim() && !resendWebhookSecret) {
    throw new Error('Missing required environment variable RESEND_WEBHOOK_SECRET: email delivery/bounce webhooks must be verified (SEC5)');
  }
  return {
    nodeEnv,
    appUrl,
    publicApiUrl,
    smsSegmentsPlan: positiveInt(env.SMS_SEGMENTS_PLAN, DEFAULT_SMS_SEGMENTS_PLAN),
    smsSegmentsTrial: positiveInt(env.SMS_SEGMENTS_TRIAL, DEFAULT_SMS_SEGMENTS_TRIAL),
    // The worker never calls Stripe, so production without BILLING_PROVIDER means `stripe` here; the API is strict.
    billingProvider: parseBillingEnv(env, { requireExplicitInProduction: false }).provider,
    billingAssumePaid: env.BILLING_ASSUME_PAID?.trim() === '1',
    keyring,
    resendWebhookSecret,
    graceSeconds: parseGraceSeconds(env.NOTIFICATION_GRACE_SECONDS, dev),
  };
}
