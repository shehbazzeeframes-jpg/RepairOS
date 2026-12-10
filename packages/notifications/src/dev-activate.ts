import { randomBytes } from 'node:crypto';
import type { FieldKeyring, PrismaClient } from '@repairos/db';
import { isDevNodeEnv } from '@repairos/email';
import { encryptAuthToken } from './providers';

export interface DevSmsAccount {
  accountId: string;
  shopId: string;
  webhookKey: string;
  accountSid: string;
  /** Plain auth token (dev/test only): sign inbound/status webhooks with it (`computeTwilioSignature`). */
  authToken: string;
  fromNumber: string;
}

/**
 * QA support (review item 12): marks a shop's SMS account ACTIVE with a fake Twilio subaccount, as RepairOS staff do
 * after assisted setup (B24), so real-stack tests stop writing SQL by hand. The auth token is encrypted exactly as the
 * API stores it. Development/test only (refuses otherwise). Uses the owner connection (`DATABASE_URL`).
 * A PENDING/ACTIVE/SUSPENDED SMS account of the shop is updated in place; otherwise one is created.
 */
export async function devActivateSmsAccount(
  prisma: PrismaClient,
  keyring: FieldKeyring,
  nodeEnv: string,
  o: { shopId: string; fromNumber?: string; authToken?: string; accountSid?: string },
): Promise<DevSmsAccount> {
  if (!isDevNodeEnv(nodeEnv)) throw new Error('devActivateSmsAccount is only available in development/test');
  const fromNumber = o.fromNumber ?? '+18885550100';
  const authToken = o.authToken ?? randomBytes(16).toString('hex');
  const accountSid = o.accountSid ?? `AC${randomBytes(16).toString('hex')}`;
  const existing = await prisma.messagingAccount.findFirst({ where: { shopId: o.shopId, channel: 'SMS', status: { not: 'DISABLED' } } });
  const id = existing?.id ?? `acc_${randomBytes(6).toString('hex')}`;
  const webhookKey = existing?.webhookKey ?? randomBytes(16).toString('base64url');
  const data = { status: 'ACTIVE', subaccountSid: accountSid, fromNumber, ...encryptAuthToken(keyring, o.shopId, id, authToken) };
  if (existing) await prisma.messagingAccount.update({ where: { id }, data });
  else await prisma.messagingAccount.create({ data: { id, shopId: o.shopId, channel: 'SMS', webhookKey, ...data } });
  return { accountId: id, shopId: o.shopId, webhookKey, accountSid, authToken, fromNumber };
}
