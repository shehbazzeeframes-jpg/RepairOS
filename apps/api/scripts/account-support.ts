/**
 * Sprint 7 support CLIs (no admin UI), run by the tech lead against one environment:
 *
 *   pnpm auth:reset-2fa --email owner@example.com --note "Lost phone; verified by video call"
 *   pnpm pilot:code --market US --uses 1 --expires 2027-02-28 [--complimentary-days 60] --note "Fix-It Downtown"
 *   pnpm pilot:code --list
 *   pnpm pilot:code --revoke <id|code> --note "…"
 *   pnpm flags:set --shop <id> --flag import.openTickets --on --note "pilot 3"
 *   pnpm flags:set --all-pilots --flag help.videos --off --note "videos not recorded yet"
 *
 * Uses the API's configuration (.env): APP_DATABASE_URL as repairos_app (RLS applies). Every change is audited
 * (platform audit log for accounts and pilot codes, the shop's audit log for flags). A new pilot code is printed once;
 * only its hash is stored.
 */
import { createPrismaClient } from '@repairos/db';
import { createEmailProvider } from '@repairos/email';
import { AccountSupportError, resetTwoFactor, setFlag } from '../src/account/support-actions';
import { createPilotCode, listPilotCodes, PilotCodeCliError, revokePilotCode } from '../src/beta/pilot-codes';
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
  const prisma = createPrismaClient(config.databaseUrl);
  try {
    switch (command) {
      case 'reset-2fa': {
        const provider = createEmailProvider(config.email);
        log(
          await resetTwoFactor(prisma, {
            email: a.email,
            note: a.note,
            appUrl: config.appUrl,
            supportEmail: config.supportEmail,
            send: async (m) => {
              await provider.send(m, { shopId: null });
            },
          }),
        );
        break;
      }
      case 'pilot-code':
        if (a.list) log(await listPilotCodes(prisma));
        else if (a.revoke) log(await revokePilotCode(prisma, a.revoke, a.note));
        else {
          const created = await createPilotCode(prisma, { market: a.market, uses: a.uses, expires: a.expires, complimentaryDays: a['complimentary-days'], note: a.note });
          log(created);
          log(`Sign-up link: ${config.appUrl}/sign-up?code=${created.code}`);
        }
        break;
      case 'flags-set':
        log(await setFlag(prisma, { shop: a.shop, allPilots: a['all-pilots'] === 'true', flag: a.flag, on: a.on === 'true', off: a.off === 'true', clear: a.clear === 'true', note: a.note }));
        break;
      default:
        throw new AccountSupportError('Unknown command');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  if (err instanceof AccountSupportError || err instanceof PilotCodeCliError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});
