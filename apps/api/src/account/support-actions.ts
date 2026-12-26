import { FEATURE_FLAG_KEYS, type FeatureFlagKey } from '@repairos/contracts';
import { type PrismaClient, tenantDb } from '@repairos/db';
import { securityNoticeEmail } from '@repairos/email';
import { formatUtc } from '../auth/security-events';
import { writeAudit } from '../common/audit';
import { writePlatformAudit } from '../common/platform-audit';

/** Sprint 7 support CLIs (no admin UI): `pnpm auth:reset-2fa` (AS1.6) and `pnpm flags:set` (PB6.2). */
export class AccountSupportError extends Error {}

function requireNote(note: string | undefined): string {
  const n = note?.trim() ?? '';
  if (!n) throw new AccountSupportError('--note is required (why support made this change)');
  if (n.length > 500) throw new AccountSupportError('--note is at most 500 characters');
  return n;
}

/**
 * AS1.6: turns 2FA off for a user who lost their device and backup codes (after support verified them out of band):
 * deletes the TOTP secret and backup codes, signs out every session, emails the user and writes `auth.2fa_reset`.
 */
export async function resetTwoFactor(
  prisma: PrismaClient,
  i: { email: string | undefined; note: string | undefined; appUrl: string; supportEmail: string | null; send: (m: { to: string; subject: string; html: string; text: string }) => Promise<void>; now?: Date },
) {
  const note = requireNote(i.note);
  const email = i.email?.trim().toLowerCase();
  if (!email) throw new AccountSupportError('--email is required');
  const user = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true, name: true, email: true, twoFactorEnabled: true } });
  if (!user) throw new AccountSupportError('No user with that email');
  const result = await prisma.$transaction(async (tx) => {
    const codes = await tx.twoFactor.deleteMany({ where: { userId: user.id } });
    await tx.user.update({ where: { id: user.id }, data: { twoFactorEnabled: false } });
    const sessions = await tx.session.deleteMany({ where: { userId: user.id } });
    await writePlatformAudit(tx, { action: 'auth.2fa_reset', userId: user.id, data: { note, wasEnabled: user.twoFactorEnabled === true, sessionsRevoked: sessions.count } });
    return { removed: codes.count, sessionsRevoked: sessions.count };
  });
  const mail = securityNoticeEmail({
    kind: 'two_factor_reset',
    name: user.name,
    when: formatUtc(i.now ?? new Date()),
    resetUrl: `${i.appUrl}/forgot-password`,
    supportUrl: i.supportEmail ? `mailto:${i.supportEmail}` : `${i.appUrl}/help`,
  });
  await i.send({ to: user.email, ...mail });
  return { userId: user.id, wasEnabled: user.twoFactorEnabled === true, ...result };
}

function parseFlag(flag: string | undefined): FeatureFlagKey {
  if (!flag || !(FEATURE_FLAG_KEYS as readonly string[]).includes(flag)) {
    throw new AccountSupportError(`--flag must be one of ${FEATURE_FLAG_KEYS.join(', ')}`);
  }
  return flag as FeatureFlagKey;
}

/**
 * PB6.2 `pnpm flags:set (--shop <id> | --all-pilots) --flag <key> (--on | --off | --clear) --note "…"`: per-shop
 * overrides in `shop_feature_flags`, each change audited in the shop (`flags.changed`).
 */
export async function setFlag(
  prisma: PrismaClient,
  i: { shop?: string; allPilots?: boolean; flag: string | undefined; on?: boolean; off?: boolean; clear?: boolean; note: string | undefined },
) {
  const note = requireNote(i.note);
  const flag = parseFlag(i.flag);
  const modes = [i.on, i.off, i.clear].filter(Boolean).length;
  if (modes !== 1) throw new AccountSupportError('Pass exactly one of --on, --off or --clear');
  if (!!i.shop === !!i.allPilots) throw new AccountSupportError('Pass --shop <id> or --all-pilots');
  const shopIds = i.shop ? [i.shop] : (await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM app_pilot_shop_ids()`).map((r) => r.id);
  const value: boolean | null = i.clear ? null : !!i.on;
  const changed: { shopId: string; before: boolean | null; after: boolean | null }[] = [];
  for (const shopId of shopIds) {
    await tenantDb(prisma, { shopId, userId: null }).tx(async (tx) => {
      const shop = await tx.shop.findFirst({ select: { id: true } });
      if (!shop) throw new AccountSupportError(`No shop ${shopId}`);
      const existing = await tx.shopFeatureFlag.findFirst({ where: { flagKey: flag } });
      const before = existing ? existing.enabled : null;
      if (before === value) return;
      if (value === null) await tx.shopFeatureFlag.deleteMany({ where: { flagKey: flag } });
      else if (existing) await tx.shopFeatureFlag.update({ where: { id: existing.id }, data: { enabled: value, note } });
      else await tx.shopFeatureFlag.create({ data: { shopId, flagKey: flag, enabled: value, note } });
      await writeAudit(tx, { shopId, actorUserId: null, action: 'flags.changed', entityId: shopId, before: { [flag]: before }, after: { [flag]: value, note } });
      changed.push({ shopId, before, after: value });
    });
  }
  return { flag, shops: shopIds.length, changed };
}
