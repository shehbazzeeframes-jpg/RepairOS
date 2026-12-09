/**
 * Dev seed for Sprint 3 B (runs after `@repairos/db` seed via the root `pnpm db:seed`): every shop gets its messaging
 * settings (per country: PK WhatsApp click-to-chat + email, no SMS; US/UK WhatsApp off) and the default templates for
 * every notifying status × SMS / WhatsApp / email, plus Quote ready and General update. Idempotent: existing rows
 * (including shop-edited templates) are left alone. Uses the owner connection with each shop's context set.
 */
import { createPrismaClient, tenantDb } from '@repairos/db';
import { ensureMessagingDefaults } from '../src/context';

async function main() {
  const prisma = createPrismaClient(process.env.DATABASE_URL);
  try {
    const shops = await prisma.shop.findMany({ select: { id: true, name: true, country: true } });
    for (const s of shops) {
      await tenantDb(prisma, { shopId: s.id }).tx((tx) => ensureMessagingDefaults(tx, s.id, s.country));
      const n = await prisma.notificationTemplate.count({ where: { shopId: s.id } });
      console.log(`[seed-messaging] ${s.name} (${s.country}): settings + ${n} templates`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
