import { Inject, Injectable } from '@nestjs/common';
import {
  type CreateRegisterInput,
  MAX_ACTIVE_REGISTERS,
  type Register as RegisterDto,
  type RegisterListResponse,
  type UpdateRegisterInput,
} from '@repairos/contracts';
import type { Register, ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { isUniqueViolation, writeAudit } from '../common/audit';
import { apiError } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { lockRegisters, lockSalesSettings } from '../repair/locks';
import { people, personOf, sessionRef } from './session-read';

const NOT_FOUND = 'This register does not exist.';

/** Register DTOs with their open session and last closed session (contract ask 1), in the given order. */
export async function registerDtos(
  tx: ScopedTx,
  registers: Register[],
  now = new Date(),
): Promise<RegisterDto[]> {
  if (registers.length === 0) return [];
  const ids = registers.map((r) => r.id);
  const [open, lastClosed] = await Promise.all([
    tx.registerSession.findMany({ where: { registerId: { in: ids }, status: 'OPEN' } }),
    tx.$queryRaw<
      {
        id: string;
        registerId: string;
        number: number;
        closedAt: Date;
        closedByUserId: string;
        leftInDrawerMinor: number;
      }[]
    >`
      SELECT DISTINCT ON ("registerId") "id", "registerId", "number", "closedAt", "closedByUserId", "leftInDrawerMinor"
        FROM "register_sessions"
       WHERE "shopId" = app_current_shop_id() AND "registerId" = ANY(${ids}::text[]) AND "status" = 'CLOSED'
       ORDER BY "registerId", "number" DESC`,
  ]);
  const names = await people(tx, [
    ...open.map((s) => s.openedByUserId),
    ...lastClosed.map((s) => s.closedByUserId),
  ]);
  const openBy = new Map(open.map((s) => [s.registerId, s]));
  const closedBy = new Map(lastClosed.map((s) => [s.registerId, s]));
  return registers.map((r) => {
    const o = openBy.get(r.id);
    const c = closedBy.get(r.id);
    return {
      id: r.id,
      name: r.name,
      locationId: r.locationId,
      archivedAt: r.archivedAt?.toISOString() ?? null,
      openSession: o ? sessionRef(o, names, now) : null,
      lastClosedSession: c
        ? {
            id: c.id,
            number: Number(c.number),
            closedAt: c.closedAt.toISOString(),
            closedByName: personOf(names, c.closedByUserId).first,
            leftInDrawerMinor: Number(c.leftInDrawerMinor),
          }
        : null,
      createdAt: r.createdAt.toISOString(),
    };
  });
}

/** Story §1 ST2: named registers (max 3 active, archive keeps history). */
@Injectable()
export class RegistersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  list(actor: Actor, archived: 'active' | 'archived' | 'all'): Promise<RegisterListResponse> {
    return this.db(actor).tx(async (tx) => {
      const rows = await tx.register.findMany({
        where:
          archived === 'active'
            ? { archivedAt: null }
            : archived === 'archived'
              ? { archivedAt: { not: null } }
              : {},
      });
      // Active first, then by name (case-insensitive), id as the tie-break.
      rows.sort(
        (a, b) =>
          Number(!!a.archivedAt) - Number(!!b.archivedAt) ||
          a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
          a.id.localeCompare(b.id),
      );
      return { items: await registerDtos(tx, rows) };
    });
  }

  private async load(tx: ScopedTx, id: string): Promise<Register> {
    const r = await tx.register.findFirst({ where: { id } });
    if (!r) throw apiError('NOT_FOUND', undefined, NOT_FOUND);
    return r;
  }

  private async assertNameFree(tx: ScopedTx, name: string, exceptId: string | null): Promise<void> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "registers" WHERE "shopId" = app_current_shop_id() AND "archivedAt" IS NULL AND lower("name") = lower(${name})
         AND "id" <> ${exceptId ?? ''} LIMIT 1`;
    if (rows.length) throw apiError('REGISTER_NAME_TAKEN');
  }

  private async activeCount(tx: ScopedTx): Promise<number> {
    return tx.register.count({ where: { archivedAt: null } });
  }

  /** The partial unique index on active names is the real guard; a concurrent duplicate maps to the same error. */
  private async guardName<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (
        isUniqueViolation(err) ||
        (err instanceof Error && /registers_active_name_key/.test(err.message))
      )
        throw apiError('REGISTER_NAME_TAKEN');
      throw err;
    }
  }

  private async one(tx: ScopedTx, id: string): Promise<RegisterDto> {
    return (await registerDtos(tx, [await this.load(tx, id)]))[0]!;
  }

  create(actor: Actor, input: CreateRegisterInput): Promise<RegisterDto> {
    return this.guardName(() =>
      this.db(actor).tx(async (tx) => {
        // Serialises register creation/restore per shop (the 3-active limit): the settings row is this shop's one row.
        await lockSalesSettings(tx);
        if ((await this.activeCount(tx)) >= MAX_ACTIVE_REGISTERS) throw apiError('REGISTER_LIMIT');
        await this.assertNameFree(tx, input.name, null);
        const location = await tx.location.findFirst({
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
          select: { id: true },
        });
        if (!location) throw apiError('NOT_FOUND', undefined, 'This shop has no location.');
        const row = await tx.register.create({
          data: { shopId: actor.shopId, locationId: location.id, name: input.name },
        });
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'register.created',
          entityId: row.id,
          after: { registerId: row.id },
        });
        return this.one(tx, row.id);
      }),
    );
  }

  rename(actor: Actor, id: string, input: UpdateRegisterInput): Promise<RegisterDto> {
    return this.guardName(() =>
      this.db(actor).tx(async (tx) => {
        await lockRegisters(tx, [id]);
        const r = await this.load(tx, id);
        if (r.name === input.name) return this.one(tx, id);
        if (!r.archivedAt) await this.assertNameFree(tx, input.name, id);
        await tx.register.update({ where: { id }, data: { name: input.name } });
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'register.updated',
          entityId: id,
          after: { registerId: id, fields: ['name'] },
        });
        return this.one(tx, id);
      }),
    );
  }

  archive(actor: Actor, id: string, now = new Date()): Promise<RegisterDto> {
    return this.db(actor).tx(async (tx) => {
      // Lock order 1c → 1d: the register, then its sessions (none may be open). Opening takes the register lock first,
      // so no session can open between this check and the archive.
      await lockRegisters(tx, [id]);
      const r = await this.load(tx, id);
      if (r.archivedAt) throw apiError('CONFLICT', undefined, 'This register is already archived.');
      const open = await tx.registerSession.findFirst({
        where: { registerId: id, status: 'OPEN' },
        select: { id: true },
      });
      if (open)
        throw apiError('REGISTER_HAS_OPEN_SESSION', undefined, undefined, { sessionId: open.id });
      if ((await this.activeCount(tx)) <= 1)
        throw apiError('CONFLICT', undefined, 'A shop needs one register.');
      await tx.register.update({ where: { id }, data: { archivedAt: now } });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'register.archived',
        entityId: id,
        before: { archivedAt: null },
        after: { registerId: id, archivedAt: now },
      });
      return this.one(tx, id);
    });
  }

  restore(actor: Actor, id: string): Promise<RegisterDto> {
    return this.guardName(() =>
      this.db(actor).tx(async (tx) => {
        await lockRegisters(tx, [id]);
        await lockSalesSettings(tx);
        const r = await this.load(tx, id);
        if (!r.archivedAt) throw apiError('CONFLICT', undefined, 'This register is not archived.');
        if ((await this.activeCount(tx)) >= MAX_ACTIVE_REGISTERS) throw apiError('REGISTER_LIMIT');
        await this.assertNameFree(tx, r.name, id);
        await tx.register.update({ where: { id }, data: { archivedAt: null } });
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'register.restored',
          entityId: id,
          before: { archivedAt: r.archivedAt },
          after: { registerId: id, archivedAt: null },
        });
        return this.one(tx, id);
      }),
    );
  }
}
