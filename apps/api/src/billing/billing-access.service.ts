import { Inject, Injectable } from '@nestjs/common';
import { type BillingAccess, billingAccess, type BillingAccessOptions } from '@repairos/contracts';
import { type BillingSnapshotRow, loadBillingSnapshot, type RawSqlTx } from '@repairos/db';
import type { AuthedRequest } from '../auth/auth-context';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Sprint 6 (F20): the shop's access state, computed per request from its billing row with the pure contracts
 * `billingAccess`. The read-only guard, GET /api/me, the seat limit and the SMS allowance all use this one rule.
 */
@Injectable()
export class BillingAccessService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Options of `billingAccess` from the configuration (provider, SMS allowances). */
  options(smsOverride: number | null = null): BillingAccessOptions {
    const provider = this.config.notify.billingAssumePaid ? 'none' : this.config.billing.provider;
    return { provider, smsSegmentsPlan: this.config.notify.smsSegmentsPlan, smsSegmentsTrial: this.config.notify.smsSegmentsTrial, smsOverride };
  }

  /** Access from an already loaded snapshot (inside a caller's transaction). */
  fromSnapshot(row: BillingSnapshotRow, now: Date = new Date(), smsOverride: number | null = null): BillingAccess {
    return billingAccess(row, now, this.options(smsOverride));
  }

  /** Loads the snapshot in the caller's transaction (lock as `loadBillingSnapshot`) and computes access. */
  async inTx(tx: RawSqlTx, shopId: string, opts: { now?: Date; lock?: 'update' | 'share' } = {}): Promise<{ row: BillingSnapshotRow; access: BillingAccess }> {
    const row = await loadBillingSnapshot(tx, shopId, opts.lock);
    if (!row) throw new Error(`Billing snapshot: shop ${shopId} not visible`);
    return { row, access: this.fromSnapshot(row, opts.now) };
  }

  /** One scoped read (own transaction). */
  async forShop(shopId: string, userId: string | null = null, now: Date = new Date()): Promise<BillingAccess> {
    return this.prisma.forShop({ shopId, userId }).tx(async (tx) => (await this.inTx(tx, shopId, { now })).access);
  }

  /** Per request: computed once and kept on the request (the guard and the handler share it). */
  async forRequest(req: AuthedRequest & { billingAccess?: BillingAccess }, shopId: string, userId: string | null): Promise<BillingAccess> {
    if (!req.billingAccess) req.billingAccess = await this.forShop(shopId, userId);
    return req.billingAccess;
  }
}
