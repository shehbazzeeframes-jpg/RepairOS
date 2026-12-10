/**
 * Dev/test only (review item 12): activate a shop's SMS account with a fake Twilio subaccount.
 *
 *   pnpm dev:activate-sms -- --owner owner@demo.test [--from +18885550100] [--token <auth token>] [--sid AC…]
 *   pnpm dev:activate-sms -- --shop <shopId> …
 *
 * Prints JSON { accountId, shopId, webhookKey, accountSid, authToken, fromNumber } (sign webhooks with authToken).
 * Refuses outside NODE_ENV development/test.
 */
import { createPrismaClient } from '@repairos/db';
import { loadNotifyConfig } from '../src/config';
import { devActivateSmsAccount } from '../src/dev-activate';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const config = loadNotifyConfig();
  const prisma = createPrismaClient(process.env.DATABASE_URL);
  try {
    let shopId = arg('shop');
    const owner = arg('owner');
    if (!shopId && owner) {
      const m = await prisma.membership.findFirst({ where: { role: 'OWNER', status: 'ACTIVE', user: { email: owner.toLowerCase() } }, orderBy: { createdAt: 'asc' } });
      shopId = m?.shopId;
    }
    if (!shopId) throw new Error('Pass --shop <shopId> or --owner <email of an active owner>');
    const r = await devActivateSmsAccount(prisma, config.keyring, config.nodeEnv, { shopId, fromNumber: arg('from'), authToken: arg('token'), accountSid: arg('sid') });
    console.log(JSON.stringify(r));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
