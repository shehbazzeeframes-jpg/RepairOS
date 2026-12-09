import { decryptField, encryptField, type FieldKeyring } from '@repairos/db';
import type { EmailProvider } from '@repairos/email';
import {
  type MessagingConfig,
  type MessagingProvider,
  OutboxMessagingProvider,
  TwilioSmsProvider,
  TwilioWhatsAppProvider,
} from '@repairos/messaging';
import type { AccountRow } from './context';

/**
 * Which provider sends a shop's SMS / WhatsApp. Tech lead B21–B24: the Twilio path is complete but runs in outbox mode
 * (MESSAGING_*_PROVIDER=outbox) until the spend is approved; nothing needs live credentials to pass CI.
 *
 * - outbox: every shop's messages go to `<repo>/.outbox/` (dev/test only; @repairos/messaging refuses it elsewhere).
 * - twilio: each shop's own subaccount (B24): SID + decrypted auth token + its number, status callbacks to
 *   `{publicApiUrl}/api/webhooks/twilio/{webhookKey}/status`.
 * - none: channel disabled.
 */
export interface ProviderRegistry {
  sms(account: AccountRow | null): MessagingProvider | null;
  whatsapp(account: AccountRow | null): MessagingProvider | null;
  email: EmailProvider;
  /** Twilio webhook verification/parsing for an account (always the subaccount's credentials). */
  twilioFor(account: AccountRow, channel: 'SMS' | 'WHATSAPP'): MessagingProvider | null;
}

export const authTokenAad = (shopId: string, accountId: string) => `messaging:${shopId}:${accountId}`;

/** Encrypted columns for a subaccount auth token (assisted setup stores it; never returned by the API). */
export function encryptAuthToken(keyring: FieldKeyring, shopId: string, accountId: string, token: string) {
  const e = encryptField(keyring, token, authTokenAad(shopId, accountId));
  return { authTokenEnc: Uint8Array.from(e.ciphertext), authTokenIv: Uint8Array.from(e.iv), authTokenTag: Uint8Array.from(e.tag), authTokenKeyVersion: e.keyVersion };
}

export function decryptAuthToken(keyring: FieldKeyring, shopId: string, account: AccountRow): string | null {
  if (!account.authTokenEnc || !account.authTokenIv || !account.authTokenTag || account.authTokenKeyVersion === null) return null;
  return decryptField(
    keyring,
    {
      ciphertext: Buffer.from(account.authTokenEnc),
      iv: Buffer.from(account.authTokenIv),
      tag: Buffer.from(account.authTokenTag),
      keyVersion: account.authTokenKeyVersion,
    },
    authTokenAad(shopId, account.id),
  );
}

export interface RegistryOptions {
  messaging: Pick<MessagingConfig, 'sms' | 'whatsapp' | 'outboxDir'>;
  email: EmailProvider;
  keyring: FieldKeyring;
  publicApiUrl: string;
  /** Injected in tests (Twilio HTTP mocked). */
  fetch?: typeof fetch;
}

export function twilioStatusCallbackUrl(publicApiUrl: string, webhookKey: string): string {
  return `${publicApiUrl}/api/webhooks/twilio/${webhookKey}/status`;
}
export function twilioInboundUrl(publicApiUrl: string, webhookKey: string): string {
  return `${publicApiUrl}/api/webhooks/twilio/${webhookKey}/inbound`;
}

export function createProviderRegistry(o: RegistryOptions): ProviderRegistry {
  const outboxSms = o.messaging.sms === 'outbox' ? new OutboxMessagingProvider('sms', o.messaging.outboxDir) : null;
  const outboxWa = o.messaging.whatsapp === 'outbox' ? new OutboxMessagingProvider('whatsapp', o.messaging.outboxDir) : null;
  const twilio = (account: AccountRow, channel: 'SMS' | 'WHATSAPP'): MessagingProvider | null => {
    if (!account.subaccountSid || !account.fromNumber) return null;
    const token = decryptAuthToken(o.keyring, account.shopId, account);
    if (!token) return null;
    const common = {
      accountSid: account.subaccountSid,
      authToken: token,
      from: account.fromNumber,
      statusCallbackUrl: twilioStatusCallbackUrl(o.publicApiUrl, account.webhookKey),
      fetch: o.fetch,
    };
    return channel === 'SMS' ? new TwilioSmsProvider(common) : new TwilioWhatsAppProvider(common);
  };
  return {
    email: o.email,
    sms: (account) => {
      if (o.messaging.sms === 'none' || !account) return null;
      if (o.messaging.sms === 'outbox') return outboxSms;
      return twilio(account, 'SMS');
    },
    whatsapp: (account) => {
      if (o.messaging.whatsapp === 'none' || !account) return null;
      if (o.messaging.whatsapp === 'outbox') return outboxWa;
      return o.messaging.whatsapp === 'twilio' ? twilio(account, 'WHATSAPP') : null;
    },
    twilioFor: twilio,
  };
}
