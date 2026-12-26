import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AfterCheckoutPrint,
  CASH_ROUNDING_UNITS,
  type CurrencyCode,
  type OtherPaymentMethod,
  type SalesSettings,
  UpdateSalesSettingsInput,
  WHOLE_UNIT_CURRENCIES,
} from '@repairos/contracts';
import type { Prisma, ScopedTx, ShopSalesSettings } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import {
  ApiException,
  apiError,
  type ApiIssue,
  notFound,
  validationFailed,
} from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { lockSalesSettings } from '../repair/locks';

export type UpdateSalesSettingsData = ReturnType<typeof UpdateSalesSettingsInput.parse>;

const STALE = 'Someone else changed these settings. Reload to see their changes.';
const WHOLE_RUPEES = 'Use whole rupees';

export interface StoredMethod {
  id: string;
  label: string;
  active: boolean;
  /** Sprint 7: system methods (`PAID_BEFORE_REPAIROS`) keep their label and can't be removed. */
  systemKey?: 'PAID_BEFORE_REPAIROS';
}

/** Number and flag fields: their values go into the audit payload (story ST1.2: no free text). */
const VALUE_FIELDS = [
  'nextInvoiceNumber',
  'nextCreditNoteNumber',
  'cashRoundingUnitMinor',
  'defaultOpeningFloatMinor',
  'cashVarianceNoteThresholdMinor',
  'emailReceiptByDefault',
  'afterCheckoutPrint',
  'defaultProductWarrantyDays',
] as const;
/** Text fields: only their names are audited. */
const TEXT_FIELDS = ['invoicePrefix', 'creditNotePrefix', 'refundPolicyText'] as const;

export function storedMethods(row: Pick<ShopSalesSettings, 'otherPaymentMethods'>): StoredMethod[] {
  return Array.isArray(row.otherPaymentMethods)
    ? (row.otherPaymentMethods as unknown as StoredMethod[])
    : [];
}

/** G27: payments recorded with each other method (a used method can only be switched off). */
async function usedCounts(tx: ScopedTx): Promise<Map<string, number>> {
  const rows = await tx.$queryRaw<{ id: string; n: number }[]>`
    SELECT "otherMethodId" AS "id", count(*)::int AS "n" FROM "payments"
     WHERE "shopId" = app_current_shop_id() AND "otherMethodId" IS NOT NULL GROUP BY "otherMethodId"`;
  return new Map(rows.map((r) => [r.id, Number(r.n)]));
}

async function shopCurrency(tx: ScopedTx): Promise<CurrencyCode> {
  const shop = await tx.shop.findFirst({ select: { currency: true } });
  if (!shop) throw notFound();
  return shop.currency as CurrencyCode;
}

export async function loadSalesSettingsRow(tx: ScopedTx): Promise<ShopSalesSettings> {
  const row = await tx.shopSalesSettings.findFirst();
  if (!row) throw notFound('Sales settings are missing for this shop.');
  return row;
}

async function toDto(tx: ScopedTx, row: ShopSalesSettings): Promise<SalesSettings> {
  const [used, currency] = await Promise.all([usedCounts(tx), shopCurrency(tx)]);
  const methods: OtherPaymentMethod[] = storedMethods(row).map((m) => ({
    id: m.id,
    label: m.label,
    active: m.active,
    usedCount: used.get(m.id) ?? 0,
    ...(m.systemKey ? { systemKey: m.systemKey } : {}),
  }));
  return {
    invoicePrefix: row.invoicePrefix,
    nextInvoiceNumber: row.nextInvoiceNumber,
    creditNotePrefix: row.creditNotePrefix,
    nextCreditNoteNumber: row.nextCreditNoteNumber,
    otherPaymentMethods: methods,
    cashRoundingUnitMinor: row.cashRoundingUnitMinor,
    defaultOpeningFloatMinor: row.defaultOpeningFloatMinor,
    cashVarianceNoteThresholdMinor: row.cashVarianceNoteThresholdMinor,
    emailReceiptByDefault: row.emailReceiptByDefault,
    afterCheckoutPrint: row.afterCheckoutPrint as AfterCheckoutPrint,
    refundPolicyText: row.refundPolicyText,
    defaultProductWarrantyDays: row.defaultProductWarrantyDays,
    currency,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Validates the PATCH body with the contracts schema. A duplicate or reserved method label is 409
 * PAYMENT_METHOD_DUPLICATE (contract), every other problem 400 VALIDATION_FAILED.
 */
export function parseSalesSettingsPatch(body: unknown): UpdateSalesSettingsData {
  const parsed = UpdateSalesSettingsInput.safeParse(body);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues;
  const dup = issues.filter(
    (i) =>
      i.path[0] === 'otherPaymentMethods' &&
      i.path[2] === 'label' &&
      i.message === 'You already have a method with this name',
  );
  if (dup.length > 0 && dup.length === issues.length) {
    const methods =
      (body as { otherPaymentMethods?: { label?: unknown }[] }).otherPaymentMethods ?? [];
    const label = String(methods[Number(dup[0]!.path[1])]?.label ?? '').trim();
    throw apiError('PAYMENT_METHOD_DUPLICATE', { label }, undefined, { index: dup[0]!.path[1] });
  }
  throw validationFailed(
    issues.map((i) => ({ path: i.path as (string | number)[], message: i.message })),
  );
}

/** Story §1 ST1: Settings → Sales & registers (read `pos.sell`, write `settings.manage`). */
@Injectable()
export class SalesSettingsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  get(actor: Actor): Promise<SalesSettings> {
    return this.db(actor).tx(async (tx) => toDto(tx, await loadSalesSettingsRow(tx)));
  }

  update(actor: Actor, input: UpdateSalesSettingsData): Promise<SalesSettings> {
    // Under the settings row lock (6c) a checkout can't take a number between the check and the write.
    return this.db(actor).tx((tx) => this.updateIn(tx, actor, input));
  }

  private async updateIn(
    tx: ScopedTx,
    actor: Actor,
    input: UpdateSalesSettingsData,
  ): Promise<SalesSettings> {
    await lockSalesSettings(tx);
    const row = await loadSalesSettingsRow(tx);
    if (row.version !== input.version) throw new ApiException(409, 'STALE_RECORD', STALE);
    const currency = await shopCurrency(tx);
    const issues: ApiIssue[] = [];

    if (input.nextInvoiceNumber !== undefined && input.nextInvoiceNumber < row.nextInvoiceNumber) {
      throw apiError('INVOICE_NUMBER_TOO_LOW', { n: String(row.nextInvoiceNumber) }, undefined, {
        field: 'nextInvoiceNumber',
        min: row.nextInvoiceNumber,
      });
    }
    if (
      input.nextCreditNoteNumber !== undefined &&
      input.nextCreditNoteNumber < row.nextCreditNoteNumber
    ) {
      throw apiError('INVOICE_NUMBER_TOO_LOW', { n: String(row.nextCreditNoteNumber) }, undefined, {
        field: 'nextCreditNoteNumber',
        min: row.nextCreditNoteNumber,
      });
    }
    if (
      input.cashRoundingUnitMinor !== undefined &&
      input.cashRoundingUnitMinor !== null &&
      !CASH_ROUNDING_UNITS[currency].includes(input.cashRoundingUnitMinor)
    ) {
      issues.push({ path: ['cashRoundingUnitMinor'], message: 'Choose a rounding option' });
    }
    if (WHOLE_UNIT_CURRENCIES.includes(currency)) {
      for (const k of ['defaultOpeningFloatMinor', 'cashVarianceNoteThresholdMinor'] as const) {
        const v = input[k];
        if (v !== undefined && v % 100 !== 0) issues.push({ path: [k], message: WHOLE_RUPEES });
      }
    }

    // Payment methods: the full list. Known ids update label/active, no id = new, missing id = removed (unused only).
    let methods: StoredMethod[] | undefined;
    if (input.otherPaymentMethods !== undefined) {
      const current = storedMethods(row);
      const byId = new Map(current.map((m) => [m.id, m]));
      const used = await usedCounts(tx);
      const seen = new Set<string>();
      methods = [];
      input.otherPaymentMethods.forEach((m, i) => {
        if (m.id !== undefined) {
          if (!byId.has(m.id) || seen.has(m.id)) {
            issues.push({
              path: ['otherPaymentMethods', i, 'id'],
              message: 'Unknown payment method',
            });
            return;
          }
          seen.add(m.id);
          const prior = byId.get(m.id)!;
          // Sprint 7 (IM4.8): a system method ("Paid before RepairOS") can be switched off, not renamed.
          if (prior.systemKey) {
            if (m.label !== prior.label) issues.push({ path: ['otherPaymentMethods', i, 'label'], message: "This method's name can't be changed" });
            methods!.push({ id: m.id, label: prior.label, active: m.active, systemKey: prior.systemKey });
            return;
          }
          methods!.push({ id: m.id, label: m.label, active: m.active });
        } else {
          methods!.push({ id: randomUUID(), label: m.label, active: m.active });
        }
      });
      const removedSystem = current.find((m) => m.systemKey && !seen.has(m.id));
      if (removedSystem) issues.push({ path: ['otherPaymentMethods'], message: `${removedSystem.label} can't be removed. Switch it off instead.` });
      const removedUsed = current.find((m) => !seen.has(m.id) && (used.get(m.id) ?? 0) > 0);
      if (issues.length === 0 && removedUsed)
        throw apiError('PAYMENT_METHOD_IN_USE', { label: removedUsed.label }, undefined, {
          id: removedUsed.id,
        });
    }
    if (issues.length) throw validationFailed(issues);

    const next = {
      invoicePrefix: input.invoicePrefix,
      nextInvoiceNumber: input.nextInvoiceNumber,
      creditNotePrefix: input.creditNotePrefix,
      nextCreditNoteNumber: input.nextCreditNoteNumber,
      cashRoundingUnitMinor: input.cashRoundingUnitMinor,
      defaultOpeningFloatMinor: input.defaultOpeningFloatMinor,
      cashVarianceNoteThresholdMinor: input.cashVarianceNoteThresholdMinor,
      emailReceiptByDefault: input.emailReceiptByDefault,
      afterCheckoutPrint: input.afterCheckoutPrint,
      refundPolicyText: input.refundPolicyText,
      defaultProductWarrantyDays: input.defaultProductWarrantyDays,
    };
    const changed: string[] = [];
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const k of [...VALUE_FIELDS, ...TEXT_FIELDS]) {
      const v = next[k];
      if (v === undefined || (v ?? null) === (row[k] ?? null)) continue;
      changed.push(k);
      if ((VALUE_FIELDS as readonly string[]).includes(k)) {
        before[k] = row[k];
        after[k] = v;
      }
    }
    if (methods !== undefined && JSON.stringify(methods) !== JSON.stringify(storedMethods(row))) {
      changed.push('otherPaymentMethods');
      before.otherPaymentMethodCount = storedMethods(row).length;
      after.otherPaymentMethodCount = methods.length;
      after.activeOtherPaymentMethodCount = methods.filter((m) => m.active).length;
    }
    if (changed.length === 0) return toDto(tx, row);

    const data: Prisma.ShopSalesSettingsUpdateInput = { version: { increment: 1 } };
    for (const k of [...VALUE_FIELDS, ...TEXT_FIELDS])
      if (changed.includes(k)) (data as Record<string, unknown>)[k] = next[k];
    if (changed.includes('otherPaymentMethods'))
      data.otherPaymentMethods = methods as unknown as Prisma.InputJsonValue;
    const updated = await tx.shopSalesSettings.update({ where: { id: row.id }, data });
    await writeAudit(tx, {
      shopId: actor.shopId,
      actorUserId: actor.userId,
      action: 'shop.sales_settings_updated',
      entityId: actor.shopId,
      before,
      after: { changed, ...after },
    });
    return toDto(tx, updated);
  }
}
