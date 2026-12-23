import { Controller, Delete, Get, HttpCode, Inject, Injectable, Param, Patch, Post } from '@nestjs/common';
import {
  CreateCategoryInput,
  DeleteCategoryQuery,
  MAX_PRODUCT_CATEGORIES,
  type ProductCategory,
  type ProductCategoryListResponse,
  UpdateCategoryInput,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { isUniqueViolation, writeAudit } from '../common/audit';
import { ApiException, apiError, notFound } from '../common/errors';
import { ZodBody, ZodQuery } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { bumpProductCatalogue, lockProductCatalogue } from './inventory-read';

/** PD5: a flat per-shop category list. Writes take the catalogue lock (level 1b) like product writes. */
@Injectable()
export class CategoriesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private async dto(tx: ScopedTx, id: string): Promise<ProductCategory> {
    const c = await tx.productCategory.findFirst({ where: { id } });
    if (!c) throw notFound();
    const productCount = await tx.product.count({ where: { categoryId: id } });
    return { id: c.id, name: c.name, productCount, createdAt: c.createdAt.toISOString() };
  }

  async list(actor: Actor): Promise<ProductCategoryListResponse> {
    return this.db(actor).tx(async (tx) => {
      const rows = await tx.productCategory.findMany();
      const counts = await tx.product.groupBy({ by: ['categoryId'], where: { categoryId: { in: rows.map((r) => r.id) } }, _count: { _all: true } });
      const countBy = new Map(counts.map((c) => [c.categoryId, c._count._all]));
      return {
        items: rows
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id))
          .map((c) => ({ id: c.id, name: c.name, productCount: countBy.get(c.id) ?? 0, createdAt: c.createdAt.toISOString() })),
      };
    });
  }

  private async checkUnique(tx: ScopedTx, name: string, exceptId = '') {
    const twin = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "product_categories" WHERE lower("name") = lower(${name}) AND "id" <> ${exceptId} AND "shopId" = app_current_shop_id() LIMIT 1`;
    if (twin.length) throw apiError('CATEGORY_DUPLICATE');
  }

  private mapUnique(e: unknown): never {
    if (isUniqueViolation(e)) throw apiError('CATEGORY_DUPLICATE');
    throw e;
  }

  async create(actor: Actor, input: CreateCategoryInput): Promise<ProductCategory> {
    return this.db(actor)
      .tx(async (tx) => {
        await lockProductCatalogue(tx, actor.shopId);
        if ((await tx.productCategory.count()) >= MAX_PRODUCT_CATEGORIES) throw apiError('CATEGORY_LIMIT_REACHED');
        await this.checkUnique(tx, input.name);
        const c = await tx.productCategory.create({ data: { shopId: actor.shopId, name: input.name } });
        await bumpProductCatalogue(tx);
        await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'product_category.created', entityId: c.id, after: { name: c.name } });
        return this.dto(tx, c.id);
      })
      .catch((e: unknown) => this.mapUnique(e));
  }

  async rename(actor: Actor, id: string, input: UpdateCategoryInput): Promise<ProductCategory> {
    return this.db(actor)
      .tx(async (tx) => {
        await lockProductCatalogue(tx, actor.shopId);
        const c = await tx.productCategory.findFirst({ where: { id } });
        if (!c) throw notFound();
        if (c.name !== input.name) {
          await this.checkUnique(tx, input.name, id);
          await tx.productCategory.update({ where: { id }, data: { name: input.name } });
          await bumpProductCatalogue(tx);
          await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'product_category.updated', entityId: id, before: { name: c.name }, after: { name: input.name } });
        }
        return this.dto(tx, id);
      })
      .catch((e: unknown) => this.mapUnique(e));
  }

  /** A category in use is deleted only with `moveProducts` (its products move to "No category"). */
  async remove(actor: Actor, id: string, moveProducts: boolean): Promise<void> {
    await this.db(actor).tx(async (tx) => {
      await lockProductCatalogue(tx, actor.shopId);
      const c = await tx.productCategory.findFirst({ where: { id } });
      if (!c) throw notFound();
      const productCount = await tx.product.count({ where: { categoryId: id } });
      if (productCount > 0 && !moveProducts) {
        throw new ApiException(409, 'CONFLICT', `${productCount} products use this category. Move them to "No category" first.`, undefined, { productCount });
      }
      if (productCount > 0) await tx.product.updateMany({ where: { categoryId: id }, data: { categoryId: null } });
      await tx.productCategory.delete({ where: { id } });
      await bumpProductCatalogue(tx);
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'product_category.deleted',
        entityId: id,
        before: { name: c.name },
        after: { movedProducts: productCount },
      });
    });
  }
}

@Controller('product-categories')
export class ProductCategoriesController {
  constructor(@Inject(CategoriesService) private readonly categories: CategoriesService) {}

  @RequirePermission('inventory.view')
  @Get()
  list(@CurrentActor() actor: Actor): Promise<ProductCategoryListResponse> {
    return this.categories.list(actor);
  }

  @RequirePermission('inventory.manage')
  @Post()
  create(@CurrentActor() actor: Actor, @ZodBody(CreateCategoryInput) input: CreateCategoryInput): Promise<ProductCategory> {
    return this.categories.create(actor, input);
  }

  @RequirePermission('inventory.manage')
  @Patch(':id')
  rename(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(UpdateCategoryInput) input: UpdateCategoryInput): Promise<ProductCategory> {
    return this.categories.rename(actor, id, input);
  }

  @RequirePermission('inventory.manage')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(DeleteCategoryQuery) q: DeleteCategoryQuery): Promise<void> {
    await this.categories.remove(actor, id, q.moveProducts);
  }
}
