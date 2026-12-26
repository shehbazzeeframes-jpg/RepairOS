import { createHash, randomInt } from 'node:crypto';
import { type CountryCode, formatPilotCode, MAX_COMPLIMENTARY_DAYS, PilotCodeSchema } from '@repairos/contracts';
import type { PrismaClient } from '@repairos/db';
import { writePlatformAudit } from '../common/platform-audit';

/**
 * Sprint 7 PB1 (G28): pilot codes. Only the SHA-256 of the normalised code is stored. A code is valid while not
 * revoked, not expired and `usedCount < maxUses`. A sign-up reserves one use atomically (released again if no user
 * was created); the user's first shop takes the code's terms (ShopsService).
 */

/** Unambiguous alphabet (no 0/O, 1/I/L). */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function normalisePilotCode(raw: string): string | null {
  const parsed = PilotCodeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function hashPilotCode(normalised: string): string {
  return createHash('sha256').update(normalised.replace(/-/g, ''), 'utf8').digest('hex');
}

export function generatePilotCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return formatPilotCode(s);
}

export interface PilotCodeTerms {
  id: string;
  market: CountryCode | null;
  complimentaryDays: number | null;
}

type Db = Pick<PrismaClient, 'pilotCode' | '$queryRaw' | '$executeRaw'>;

/** The code's terms when it can be used now; null for unknown, revoked, expired or used up (one answer for all). */
export async function findUsablePilotCode(prisma: Db, raw: string, now = new Date()): Promise<PilotCodeTerms | null> {
  const code = normalisePilotCode(raw);
  if (!code) return null;
  const row = await prisma.pilotCode.findUnique({ where: { codeHash: hashPilotCode(code) } });
  if (!row || row.revokedAt || row.expiresAt <= now || row.usedCount >= row.maxUses) return null;
  return { id: row.id, market: row.market, complimentaryDays: row.complimentaryDays };
}

/** Takes one use of a usable code (atomic: parallel sign-ups can't exceed `maxUses`). */
export async function reservePilotCode(prisma: Db, raw: string, now = new Date()): Promise<PilotCodeTerms | null> {
  const code = normalisePilotCode(raw);
  if (!code) return null;
  const rows = await prisma.$queryRaw<{ id: string; market: CountryCode | null; complimentaryDays: number | null }[]>`
    UPDATE "pilot_codes" SET "usedCount" = "usedCount" + 1, "updatedAt" = now()
     WHERE "codeHash" = ${hashPilotCode(code)} AND "revokedAt" IS NULL AND "expiresAt" > ${now} AND "usedCount" < "maxUses"
     RETURNING "id", "market"::text AS "market", "complimentaryDays"`;
  return rows[0] ?? null;
}

/** Gives back a use reserved by a sign-up that created no user. */
export async function releasePilotCode(prisma: Db, id: string): Promise<void> {
  await prisma.$executeRaw`UPDATE "pilot_codes" SET "usedCount" = "usedCount" - 1, "updatedAt" = now() WHERE "id" = ${id} AND "usedCount" > 0`;
}

export class PilotCodeCliError extends Error {}

export interface CreatePilotCodeInput {
  market?: string;
  uses?: string;
  expires?: string;
  complimentaryDays?: string;
  note?: string;
}

/** `pnpm pilot:code --market US --uses 1 --expires 2027-02-28 [--complimentary-days 60] --note "…"`. */
export async function createPilotCode(prisma: PrismaClient, i: CreatePilotCodeInput, now = new Date()) {
  const note = i.note?.trim();
  if (!note) throw new PilotCodeCliError('--note is required (who the code is for)');
  const market = i.market ? i.market.toUpperCase() : null;
  if (market && !['US', 'GB', 'PK'].includes(market)) throw new PilotCodeCliError('--market must be US, GB or PK');
  const uses = i.uses ? Number(i.uses) : 1;
  if (!Number.isInteger(uses) || uses < 1 || uses > 1000) throw new PilotCodeCliError('--uses must be 1–1000');
  if (!i.expires || !/^\d{4}-\d{2}-\d{2}$/.test(i.expires)) throw new PilotCodeCliError('--expires YYYY-MM-DD is required');
  const expiresAt = new Date(`${i.expires}T23:59:59.999Z`);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now) throw new PilotCodeCliError('--expires must be a future date');
  const days = i.complimentaryDays ? Number(i.complimentaryDays) : null;
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_COMPLIMENTARY_DAYS)) {
    throw new PilotCodeCliError(`--complimentary-days must be 1–${MAX_COMPLIMENTARY_DAYS}`);
  }
  const code = generatePilotCode();
  const row = await prisma.pilotCode.create({
    data: {
      codeHash: hashPilotCode(code),
      hint: code.slice(-4),
      market: market as CountryCode | null,
      complimentaryDays: days,
      maxUses: uses,
      expiresAt,
      note,
    },
  });
  await writePlatformAudit(prisma, { action: 'pilot_code.created', userId: null, data: { codeId: row.id, note } });
  return { id: row.id, code, market, uses, expiresAt: expiresAt.toISOString(), complimentaryDays: days };
}

export async function listPilotCodes(prisma: PrismaClient) {
  const rows = await prisma.pilotCode.findMany({ orderBy: { createdAt: 'desc' }, include: { _count: { select: { shops: true } } } });
  return rows.map((r) => ({
    id: r.id,
    hint: `…${r.hint}`,
    market: r.market,
    complimentaryDays: r.complimentaryDays,
    used: `${r.usedCount}/${r.maxUses}`,
    shops: r._count.shops,
    expiresAt: r.expiresAt.toISOString(),
    revoked: r.revokedAt !== null,
    note: r.note,
  }));
}

/** `--revoke <id|code>` (the code itself or its id). */
export async function revokePilotCode(prisma: PrismaClient, idOrCode: string, note: string | undefined) {
  const code = normalisePilotCode(idOrCode);
  const row =
    (await prisma.pilotCode.findUnique({ where: { id: idOrCode } })) ??
    (code ? await prisma.pilotCode.findUnique({ where: { codeHash: hashPilotCode(code) } }) : null);
  if (!row) throw new PilotCodeCliError('No such pilot code');
  if (row.revokedAt) return { id: row.id, revoked: true, already: true };
  await prisma.pilotCode.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
  await writePlatformAudit(prisma, { action: 'pilot_code.revoked', userId: null, data: { codeId: row.id, note: note?.trim() || null } });
  return { id: row.id, revoked: true, already: false };
}
