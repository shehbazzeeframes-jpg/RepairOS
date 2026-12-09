import { join } from 'node:path';
import { findRepoRoot, isDevNodeEnv, requireNodeEnv } from '@repairos/email';
import { DEFAULT_META_API_VERSION, MetaWhatsAppProvider } from './meta-whatsapp';
import { OutboxMessagingProvider } from './outbox';
import type { MessagingChannel, MessagingProvider } from './provider';
import { TwilioSmsProvider, TwilioWhatsAppProvider } from './twilio';

export const SMS_PROVIDERS = ['outbox', 'twilio', 'none'] as const;
export const WHATSAPP_PROVIDERS = ['outbox', 'twilio', 'meta', 'none'] as const;
export type SmsProviderChoice = (typeof SMS_PROVIDERS)[number];
export type WhatsAppProviderChoice = (typeof WHATSAPP_PROVIDERS)[number];

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  /** SMS sender: number (E.164) or UK alphanumeric sender id. */
  smsFrom: string | null;
  /** MG…; used for SMS instead of smsFrom when set. */
  messagingServiceSid: string | null;
  /** WhatsApp-enabled sender number, E.164. */
  whatsappFrom: string | null;
  /** Public URL of our Twilio webhook (StatusCallback; also the URL signatures are checked against). */
  statusCallbackUrl: string | null;
}

export interface MetaConfig {
  accessToken: string;
  phoneNumberId: string;
  appSecret: string;
  verifyToken: string;
  apiVersion: string;
}

export interface MessagingConfig {
  sms: SmsProviderChoice;
  whatsapp: WhatsAppProviderChoice;
  outboxDir: string;
  twilio: TwilioConfig | null;
  meta: MetaConfig | null;
}

const v = (env: NodeJS.ProcessEnv, key: string): string | null => env[key]?.trim() || null;

function choice<T extends string>(env: NodeJS.ProcessEnv, key: string, allowed: readonly T[], fallback: T | null): T {
  const raw = v(env, key)?.toLowerCase() ?? null;
  if (raw === null) {
    if (fallback === null) {
      throw new Error(`Missing required environment variable ${key} (${allowed.filter((a) => a !== 'outbox').join(' | ')}; see .env.example)`);
    }
    return fallback;
  }
  if (!(allowed as readonly string[]).includes(raw)) throw new Error(`${key} must be one of ${allowed.join(', ')} (got "${raw}")`);
  return raw as T;
}

function requireVars(env: NodeJS.ProcessEnv, keys: string[], why: string): void {
  const missing = keys.filter((k) => !v(env, k));
  if (missing.length) throw new Error(`Missing required environment variable ${missing.join(', ')}: ${why} (see .env.example)`);
}

/**
 * Reads the messaging env (see .env.example, "Messaging").
 *
 * - development/test: each channel defaults to the file outbox (`<repo>/.outbox/`, shared with email).
 * - any other NODE_ENV (production): MESSAGING_SMS_PROVIDER and MESSAGING_WHATSAPP_PROVIDER must be set explicitly
 *   (`none` disables a channel), the outbox is refused, and the keys of every configured provider are required,
 *   so a misconfigured deploy refuses to start instead of silently dropping customer notifications.
 * - In every mode, a configured vendor without its keys is an error.
 */
export function loadMessagingConfig(env: NodeJS.ProcessEnv = process.env): MessagingConfig {
  const nodeEnv = requireNodeEnv(env);
  const dev = isDevNodeEnv(nodeEnv);
  const sms = choice(env, 'MESSAGING_SMS_PROVIDER', SMS_PROVIDERS, dev ? 'outbox' : null);
  const whatsapp = choice(env, 'MESSAGING_WHATSAPP_PROVIDER', WHATSAPP_PROVIDERS, dev ? 'outbox' : null);
  if (!dev) {
    if (sms === 'outbox') throw new Error(`MESSAGING_SMS_PROVIDER=outbox is only allowed in development/test (NODE_ENV=${nodeEnv})`);
    if (whatsapp === 'outbox') throw new Error(`MESSAGING_WHATSAPP_PROVIDER=outbox is only allowed in development/test (NODE_ENV=${nodeEnv})`);
  }

  let twilio: TwilioConfig | null = null;
  if (sms === 'twilio' || whatsapp === 'twilio') {
    requireVars(env, ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'], 'a messaging channel uses Twilio');
    if (sms === 'twilio' && !v(env, 'TWILIO_SMS_FROM') && !v(env, 'TWILIO_MESSAGING_SERVICE_SID')) {
      throw new Error('Missing required environment variable TWILIO_SMS_FROM or TWILIO_MESSAGING_SERVICE_SID: MESSAGING_SMS_PROVIDER=twilio (see .env.example)');
    }
    if (whatsapp === 'twilio') requireVars(env, ['TWILIO_WHATSAPP_FROM'], 'MESSAGING_WHATSAPP_PROVIDER=twilio');
    if (!dev) requireVars(env, ['TWILIO_STATUS_CALLBACK_URL'], 'production needs Twilio delivery statuses and inbound STOP');
    twilio = {
      accountSid: v(env, 'TWILIO_ACCOUNT_SID') as string,
      authToken: v(env, 'TWILIO_AUTH_TOKEN') as string,
      smsFrom: v(env, 'TWILIO_SMS_FROM'),
      messagingServiceSid: v(env, 'TWILIO_MESSAGING_SERVICE_SID'),
      whatsappFrom: v(env, 'TWILIO_WHATSAPP_FROM'),
      statusCallbackUrl: v(env, 'TWILIO_STATUS_CALLBACK_URL'),
    };
  }

  let meta: MetaConfig | null = null;
  if (whatsapp === 'meta') {
    requireVars(
      env,
      ['META_WHATSAPP_ACCESS_TOKEN', 'META_WHATSAPP_PHONE_NUMBER_ID', 'META_WHATSAPP_APP_SECRET', 'META_WHATSAPP_VERIFY_TOKEN'],
      'MESSAGING_WHATSAPP_PROVIDER=meta',
    );
    meta = {
      accessToken: v(env, 'META_WHATSAPP_ACCESS_TOKEN') as string,
      phoneNumberId: v(env, 'META_WHATSAPP_PHONE_NUMBER_ID') as string,
      appSecret: v(env, 'META_WHATSAPP_APP_SECRET') as string,
      verifyToken: v(env, 'META_WHATSAPP_VERIFY_TOKEN') as string,
      apiVersion: v(env, 'META_WHATSAPP_API_VERSION') ?? DEFAULT_META_API_VERSION,
    };
  }

  return {
    sms,
    whatsapp,
    // Same folder as the email outbox, so /dev/outbox shows every channel.
    outboxDir: v(env, 'MESSAGING_OUTBOX_DIR') ?? v(env, 'EMAIL_OUTBOX_DIR') ?? join(findRepoRoot(), '.outbox'),
    twilio,
    meta,
  };
}

export interface MessagingProviders {
  sms: MessagingProvider | null;
  whatsapp: MessagingProvider | null;
}

/** One provider per channel (null when the channel is `none`). */
export function createMessagingProviders(config: MessagingConfig, deps: { fetch?: typeof fetch } = {}): MessagingProviders {
  const build = (channel: MessagingChannel, kind: SmsProviderChoice | WhatsAppProviderChoice): MessagingProvider | null => {
    switch (kind) {
      case 'none':
        return null;
      case 'outbox':
        return new OutboxMessagingProvider(channel, config.outboxDir);
      case 'twilio': {
        const t = config.twilio as TwilioConfig;
        const common = { accountSid: t.accountSid, authToken: t.authToken, statusCallbackUrl: t.statusCallbackUrl ?? undefined, fetch: deps.fetch };
        return channel === 'sms'
          ? new TwilioSmsProvider({ ...common, from: t.smsFrom ?? undefined, messagingServiceSid: t.messagingServiceSid ?? undefined })
          : new TwilioWhatsAppProvider({ ...common, from: t.whatsappFrom ?? undefined });
      }
      case 'meta':
        return new MetaWhatsAppProvider({ ...(config.meta as MetaConfig), fetch: deps.fetch });
    }
  };
  return { sms: build('sms', config.sms), whatsapp: build('whatsapp', config.whatsapp) };
}
