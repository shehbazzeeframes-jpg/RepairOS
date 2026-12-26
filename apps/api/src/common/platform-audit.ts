import type { PlatformAuditAction } from '@repairos/contracts';
import type { Prisma, PrismaClient } from '@repairos/db';

/**
 * Sprint 7: writes one `platform_audit_logs` row (account/support events that belong to no shop). Append-only; never
 * pass codes, passwords or tokens in `data`. Best effort when `swallow` is set (an audit failure must not undo a
 * sign-in step that already happened in Better Auth).
 */
export async function writePlatformAudit(
  prisma: Pick<PrismaClient, 'platformAuditLog'> | Prisma.TransactionClient,
  e: { action: PlatformAuditAction; userId: string | null; data?: Record<string, unknown> },
): Promise<void> {
  await prisma.platformAuditLog.create({
    data: { action: e.action, userId: e.userId, ...(e.data ? { data: e.data as Prisma.InputJsonValue } : {}) },
  });
}
