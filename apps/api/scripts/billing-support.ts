/**
 * Sprint 6 B11 / F35 billing support CLI (no admin UI), run by the tech lead against one environment:
 *
 *   pnpm billing:comp --shop <id> [--until YYYY-MM-DD] --note "PK pilot"
 *   pnpm billing:extend-trial --shop <id> --days 7 --note "…"
 *   pnpm billing:sms-credits --shop <id> --adjust -1000 --note "Bundle refunded"
 *   pnpm billing:sync --shop <id>
 *   pnpm billing:clear-fake [--shop <id>] --note "staging now on Stripe test mode"   (after BILLING_PROVIDER fake → stripe)
 *   pnpm billing:stripe-setup            (creates Products, Prices by lookup key and the portal configuration)
 *
 * Uses the API's configuration (.env / the environment): APP_DATABASE_URL as repairos_app (RLS applies) and, for sync
 * and stripe-setup, BILLING_PROVIDER / STRIPE_SECRET_KEY. Each change writes an audit row with actor system and the note.
 */
import { createPrismaClient } from '@repairos/db';
import { BillingCore } from '../src/billing/billing-core';
import { createBillingProvider } from '../src/billing/provider-factory';
import { createStripeClient } from '../src/billing/stripe.provider';
import { runStripeSetup } from '../src/billing/stripe-setup';
import {
  adjustSmsCredits,
  clearFakeBillingIds,
  extendTrial,
  setComplimentary,
  SupportActionError,
  syncFromProvider,
} from '../src/billing/support';
import { loadConfig } from '../src/config';

function args(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[a.slice(2)] = next;
      i++;
    } else out[a.slice(2)] = 'true';
  }
  return out;
}

const log = (o: unknown) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2));

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2).filter((a) => a !== '--');
  const a = args(rest);
  const config = loadConfig(process.env);

  if (command === 'stripe-setup') {
    if (!config.billing.stripe)
      throw new SupportActionError(
        'stripe-setup needs BILLING_PROVIDER=stripe and STRIPE_SECRET_KEY',
      );
    log(
      `Stripe account mode: ${/^(sk|rk)_live_/.test(config.billing.stripe.secretKey) ? 'LIVE' : 'test'}`,
    );
    await runStripeSetup(createStripeClient(config.billing.stripe.secretKey) as never, log);
    return;
  }

  if (command === 'clear-fake') {
    const prisma = createPrismaClient(config.databaseUrl);
    try {
      log(await clearFakeBillingIds(prisma, { shopId: a.shop, note: a.note, provider: config.billing.provider }));
    } finally {
      await prisma.$disconnect();
    }
    return;
  }

  const shopId = a.shop;
  if (!shopId) throw new SupportActionError('--shop <id> is required');
  const prisma = createPrismaClient(config.databaseUrl);
  try {
    switch (command) {
      case 'comp':
        log(await setComplimentary(prisma, { shopId, until: a.until ?? null, note: a.note }));
        break;
      case 'extend-trial':
        log(await extendTrial(prisma, { shopId, days: Number(a.days), note: a.note }));
        break;
      case 'sms-credits':
        log(await adjustSmsCredits(prisma, { shopId, adjust: Number(a.adjust), note: a.note }));
        break;
      case 'sync': {
        const provider = await createBillingProvider(config, prisma, {
          warn: (m) => console.warn(m),
        });
        const core = new BillingCore({
          prisma,
          provider,
          logger: {
            info: (o, m) => log({ m, ...o }),
            warn: (o, m) => console.warn(m, o),
            error: (o, m) => console.error(m, o),
          },
        });
        log((await syncFromProvider(core, shopId)) ?? 'No subscription to sync');
        break;
      }
      default:
        throw new SupportActionError(
          `Unknown command ${command ?? ''}: comp | extend-trial | sms-credits | sync | clear-fake | stripe-setup`,
        );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
