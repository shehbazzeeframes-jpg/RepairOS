import { Inject, Injectable } from '@nestjs/common';
import {
  type CreateSupplierInput,
  CreateSupplierInput as CreateSupplierSchema,
  hasPermission,
  normalizePhone,
  type Supplier as SupplierDto,
  type SupplierListQuery,
  type SupplierListResponse,
  type SupplierNamesResponse,
  type SupplierVersionInput,
  type UpdateSupplierInput,
  UpdateSupplierInput as UpdateSupplierSchema,
} from '@repairos/contracts';
import { Prisma, type ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { isUniqueViolation, writeAudit } from '../common/audit';
import { decodeKeyset, encodeKeyset } from '../common/cursor';
import { ApiException, apiError, forbidden, validationFailed } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { lockSuppliers } from '../repair/locks';
import { loadShopInfo } from '../repair/read';
import { supplierDto, supplierDtos } from './po-read';
import { hasAnyRows } from '../common/has-any';

export type CreateSupplierData = ReturnType<typeof CreateSupplierSchema.parse>;
export type UpdateSupplierData = ReturnType<typeof UpdateSupplierSchema.parse>;
export type { CreateSupplierInput, UpdateSupplierInput };

const STALE = 'Someone else changed this supplier. Reload to see their changes.';
const PHONE_MESSAGE = 'Enter a phone number like +44 20 7946 0958';
const EDITABLE = ['name', 'contactName', 'email', 'phone', 'website', 'address', 'accountNumber', 'leadTimeDays', 'notes'] as const;

/** Story §7 SU1: suppliers (`purchasing.manage`), plus the names list for `inventory.view`. */
@Injectable()
export class SuppliersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  async list(actor: Actor, q: SupplierListQuery): Promise<SupplierListResponse | SupplierNamesResponse> {
    if (q.names) {
      const rows = await this.db(actor).client.supplier.findMany({ where: { archivedAt: null }, orderBy: [{ name: 'asc' }, { id: 'asc' }], select: { id: true, name: true } });
      return { items: rows.map((r) => ({ id: r.id, name: r.name, archived: false })) };
    }
    if (!hasPermission(actor.role, 'purchasing.manage')) throw forbidden();
    const after = decodeKeyset(q.cursor, ['string', 'string']) as [string, string] | null;
    return this.db(actor).tx(async (tx) => {
      const where: Prisma.Sql[] = [Prisma.sql`"shopId" = ${actor.shopId}`];
      if (q.archived === 'active') where.push(Prisma.sql`"archivedAt" IS NULL`);
      if (q.archived === 'archived') where.push(Prisma.sql`"archivedAt" IS NOT NULL`);
      if (q.q) {
        const like = Prisma.sql`'%' || app_like_escape(${q.q}) || '%'`;
        where.push(Prisma.sql`("name" ILIKE ${like} OR coalesce("contactName", '') ILIKE ${like} OR coalesce("accountNumber", '') ILIKE ${like})`);
      }
      if (after) {
        where.push(Prisma.sql`(lower("name") COLLATE "C" > ${after[0]} OR (lower("name") COLLATE "C" = ${after[0]} AND "id" COLLATE "C" > ${after[1]}))`);
      }
      const ids = await tx.$queryRaw<{ id: string; k: string }[]>`
        SELECT "id", lower("name") AS "k" FROM "suppliers" WHERE ${Prisma.join(where, ' AND ')}
         ORDER BY lower("name") COLLATE "C", "id" COLLATE "C" LIMIT ${q.limit + 1}`;
      const page = ids.slice(0, q.limit);
      const rows = await tx.supplier.findMany({ where: { id: { in: page.map((r) => r.id) } } });
      const byId = new Map(rows.map((r) => [r.id, r]));
      const items = await supplierDtos(
        tx,
        page.map((r) => byId.get(r.id)!),
      );
      const last = page[page.length - 1];
      return {
        items,
        nextCursor: ids.length > q.limit && last ? encodeKeyset([last.k, last.id]) : null,
        hasAny: await hasAnyRows({ itemCount: items.length, cursor: q.cursor }, () => tx.supplier.findFirst({ select: { id: true } })),
      };
    });
  }

  async get(actor: Actor, id: string): Promise<SupplierDto> {
    return this.db(actor).tx((tx) => supplierDto(tx, id));
  }

  private phoneOf(raw: string | null | undefined, country: Parameters<typeof normalizePhone>[1]): string | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    const e164 = normalizePhone(raw, country);
    if (!e164) throw validationFailed([{ path: ['phone'], message: PHONE_MESSAGE }]);
    return e164;
  }

  private async assertNameFree(tx: ScopedTx, name: string, exceptId?: string): Promise<void> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "suppliers" WHERE "shopId" = app_current_shop_id() AND "archivedAt" IS NULL AND lower("name") = lower(${name})
        AND "id" <> ${exceptId ?? ''} LIMIT 1`;
    if (rows.length) throw apiError('SUPPLIER_DUPLICATE');
  }

  /** The partial unique index (active names) is the real guard; a concurrent duplicate maps to the same error. */
  private async guardDuplicate<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (isUniqueViolation(err) || (err instanceof Error && /suppliers_active_name_key/.test(err.message))) throw apiError('SUPPLIER_DUPLICATE');
      throw err;
    }
  }

  async create(actor: Actor, input: CreateSupplierData): Promise<SupplierDto> {
    return this.guardDuplicate(() =>
      this.db(actor).tx(async (tx) => {
        const shop = await loadShopInfo(tx);
        const phone = this.phoneOf(input.phone, shop.country) ?? null;
        await this.assertNameFree(tx, input.name);
        const row = await tx.supplier.create({
          data: {
            shopId: actor.shopId,
            name: input.name,
            contactName: input.contactName,
            email: input.email ?? null,
            phone,
            website: input.website,
            address: input.address,
            accountNumber: input.accountNumber,
            leadTimeDays: input.leadTimeDays ?? null,
            notes: input.notes,
            createdByUserId: actor.userId,
          },
        });
        await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'supplier.created', entityId: row.id, after: { name: row.name } });
        return supplierDto(tx, row.id);
      }),
    );
  }

  async update(actor: Actor, id: string, input: UpdateSupplierData): Promise<SupplierDto> {
    return this.guardDuplicate(() =>
      this.db(actor).tx(async (tx) => {
        const shop = await loadShopInfo(tx);
        await lockSuppliers(tx, [id]);
        const s = await tx.supplier.findFirst({ where: { id } });
        if (!s) throw apiError('NOT_FOUND', undefined, 'This supplier does not exist.');
        if (s.version !== input.version) throw new ApiException(409, 'STALE_RECORD', STALE);
        const next = {
          name: input.name,
          contactName: input.contactName,
          email: input.email,
          phone: this.phoneOf(input.phone, shop.country),
          website: input.website,
          address: input.address,
          accountNumber: input.accountNumber,
          leadTimeDays: input.leadTimeDays,
          notes: input.notes,
        };
        const changed = EDITABLE.filter((k) => next[k] !== undefined && (next[k] ?? null) !== (s[k] ?? null));
        if (changed.length === 0) return supplierDto(tx, id);
        if (changed.includes('name') && s.archivedAt === null) await this.assertNameFree(tx, next.name!, id);
        await tx.supplier.update({ where: { id }, data: { ...next, version: { increment: 1 } } });
        await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'supplier.updated', entityId: id, after: { fields: changed } });
        return supplierDto(tx, id);
      }),
    );
  }

  async setArchived(actor: Actor, id: string, input: SupplierVersionInput, archived: boolean, now = new Date()): Promise<SupplierDto> {
    return this.guardDuplicate(() =>
      this.db(actor).tx(async (tx) => {
        await lockSuppliers(tx, [id]);
        const s = await tx.supplier.findFirst({ where: { id } });
        if (!s) throw apiError('NOT_FOUND', undefined, 'This supplier does not exist.');
        if (s.version !== input.version) throw new ApiException(409, 'STALE_RECORD', STALE);
        if (archived && s.archivedAt) throw apiError('SUPPLIER_ARCHIVED');
        if (!archived && !s.archivedAt) throw apiError('CONFLICT', undefined, 'This supplier is not archived.');
        if (!archived) await this.assertNameFree(tx, s.name, id);
        const archivedAt = archived ? now : null;
        await tx.supplier.update({ where: { id }, data: { archivedAt, version: { increment: 1 } } });
        await writeAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: archived ? 'supplier.archived' : 'supplier.restored',
          entityId: id,
          before: { archivedAt: s.archivedAt },
          after: { archivedAt },
        });
        return supplierDto(tx, id);
      }),
    );
  }
}
