import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  buildSearchText,
  type CsvCellError,
  IMPORT_PREVIEW_TTL_MINUTES,
  type ImportCommitResponse,
  type ImportPreviewResponse,
  type ImportPreviewRow,
  type ImportRowOutcome,
  normaliseModelKey,
  normaliseSearchText,
  parseServiceCsvRow,
  priceListCsvFilename,
  SERVICE_CSV_COLUMNS,
  SERVICE_CSV_MAX_ROWS,
  SERVICE_CSV_REQUIRED_COLUMNS,
  SERVICE_CSV_TEMPLATE_ROWS,
  type ServiceCsvColumn,
  serviceCsvMatchKey,
  serviceCsvPrice,
  type ServiceCsvValue,
} from '@repairos/contracts';
import type { ScopedTx, Service } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { ApiException, apiError, notFound } from '../common/errors';
import { localDateOf } from '../common/time';
import { RedisService } from '../files/redis.service';
import { PrismaService } from '../prisma/prisma.service';
import { loadShopInfo } from '../repair/read';
import { bumpPriceList, lockPriceList, priceListVersion, serviceAppliesTo } from './catalog-read';
import { CsvError, csvDocument, decodeCsv, detectSeparator, parseCsv, unescapeCell } from './csv';

/** What a preview stores (Redis, 30 min). */
interface StoredPreview {
  shopId: string;
  userId: string;
  version: number;
  header: string[];
  columns: ServiceCsvColumn[];
  rows: {
    rowNumber: number;
    outcome: ImportRowOutcome;
    serviceId: string | null;
    value: ServiceCsvValue | null;
    changedFields: string[];
    errors: CsvCellError[];
    raw: string[];
  }[];
  result: ImportCommitResponse | null;
}

const key = (shopId: string, previewId: string) => `pricelist:preview:${shopId}:${previewId}`;
const TTL = IMPORT_PREVIEW_TTL_MINUTES * 60;

/** Price list CSV import / export (PL3). */
@Injectable()
export class PriceListCsvService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  // ---------- Export & template ----------

  /** Every service (active and archived) in `SERVICE_CSV_COLUMNS` order, cells escaped against CSV injection. */
  async exportCsv(actor: Actor, now = new Date()): Promise<{ filename: string; body: string }> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const services = await tx.service.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }] });
      const [links, rates] = await Promise.all([
        tx.servicePart.findMany({ orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
        tx.taxRate.findMany(),
      ]);
      const products = new Map((await tx.product.findMany({ select: { id: true, sku: true } })).map((p) => [p.id, p.sku]));
      const rateName = new Map(rates.map((r) => [r.id, r.name]));
      const rows = services.map((s) => {
        const cells: Record<ServiceCsvColumn, string> = {
          code: s.code ?? '',
          name: s.name,
          device_type: s.deviceType ?? '',
          brand: s.brand ?? '',
          model: s.model ?? '',
          price: serviceCsvPrice(s.priceMinor, shop.currency),
          tax_class: s.taxClass,
          tax_rate_name: s.taxRateId ? (rateName.get(s.taxRateId) ?? '') : '',
          duration_minutes: s.durationMinutes === null ? '' : String(s.durationMinutes),
          warranty_days: String(s.warrantyDays),
          issue_code: s.issueCode ?? '',
          linked_parts: links
            .filter((l) => l.serviceId === s.id)
            .map((l) => `${products.get(l.productId)}:${l.quantity}:${l.chargeMode === 'INCLUDED' ? 'included' : 'separate'}`)
            .join(';'),
          active: s.archivedAt ? 'false' : 'true',
        };
        return SERVICE_CSV_COLUMNS.map((c) => cells[c]);
      });
      return { filename: priceListCsvFilename(localDateOf(now, shop.timezone)), body: csvDocument(SERVICE_CSV_COLUMNS, rows) };
    });
  }

  templateCsv(): string {
    return csvDocument(
      SERVICE_CSV_COLUMNS,
      SERVICE_CSV_TEMPLATE_ROWS.map((r) => SERVICE_CSV_COLUMNS.map((c) => r[c])),
    );
  }

  // ---------- Preview ----------

  async preview(actor: Actor, file: Buffer, now = new Date()): Promise<ImportPreviewResponse> {
    let text: string;
    try {
      text = decodeCsv(file);
    } catch (err) {
      throw this.csvInvalid(err);
    }
    const separator = detectSeparator(text);
    let parsed: { line: number; cells: string[] }[];
    try {
      parsed = parseCsv(text, separator);
    } catch (err) {
      throw this.csvInvalid(err);
    }
    const [headerRow, ...dataRows] = parsed;
    if (!headerRow) throw this.csvInvalid(new CsvError('the file is empty'));
    const header = headerRow.cells.map((h) => h.trim());
    const lower = header.map((h) => h.toLowerCase());
    const columns = lower.filter((h): h is ServiceCsvColumn => (SERVICE_CSV_COLUMNS as readonly string[]).includes(h));
    const unknownColumns = header.filter((_, i) => !(SERVICE_CSV_COLUMNS as readonly string[]).includes(lower[i]!) && header[i] !== '');
    const missing = SERVICE_CSV_REQUIRED_COLUMNS.filter((c) => !columns.includes(c));
    if (missing.length) throw this.csvInvalid(new CsvError(`missing column${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`));
    if (dataRows.length === 0) throw this.csvInvalid(new CsvError('there are no rows to import'));
    if (dataRows.length > SERVICE_CSV_MAX_ROWS) throw this.csvInvalid(new CsvError(`more than ${SERVICE_CSV_MAX_ROWS} rows`));

    const stored = await this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const version = await priceListVersion(tx);
      const [rates, products, services] = await Promise.all([
        tx.taxRate.findMany({ where: { archivedAt: null } }),
        tx.product.findMany({ where: { archivedAt: null }, select: { id: true, sku: true } }),
        tx.service.findMany({ orderBy: [{ archivedAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'desc' }] }),
      ]);
      const links = await tx.servicePart.findMany({ orderBy: [{ position: 'asc' }, { id: 'asc' }] });
      const skuById = new Map((await tx.product.findMany({ select: { id: true, sku: true } })).map((p) => [p.id, p.sku]));
      const allRateName = new Map((await tx.taxRate.findMany()).map((r) => [r.id, r.name]));
      const ctx = {
        currency: shop.currency,
        taxRateNames: new Set(rates.map((r) => r.name.toLowerCase())),
        knownSkus: new Set(products.map((p) => p.sku.toLowerCase())),
      };
      const byCode = new Map(services.filter((s) => s.code).map((s) => [s.code!.toLowerCase(), s]));
      const nameKey = (v: { name: string; deviceType: string | null; brand: string | null; model: string | null }) =>
        serviceCsvMatchKey({ ...v, code: null, deviceType: v.deviceType as ServiceCsvValue['deviceType'] });
      const byNameKey = new Map<string, Service>();
      for (const s of services) if (!byNameKey.has(nameKey(s))) byNameKey.set(nameKey(s), s);

      const rows: StoredPreview['rows'] = dataRows.map((r) => {
        const cells: Partial<Record<ServiceCsvColumn, string>> = {};
        lower.forEach((h, i) => {
          if ((SERVICE_CSV_COLUMNS as readonly string[]).includes(h)) cells[h as ServiceCsvColumn] = unescapeCell(r.cells[i] ?? '');
        });
        const p = parseServiceCsvRow(r.line, cells, ctx);
        if (!p.ok) return { rowNumber: r.line, outcome: 'ERROR', serviceId: null, value: null, changedFields: [], errors: p.errors, raw: r.cells };
        const match = p.value.code ? (byCode.get(p.value.code.toLowerCase()) ?? null) : (byNameKey.get(nameKey(p.value)) ?? null);
        return { rowNumber: r.line, outcome: 'CREATE', serviceId: match?.id ?? null, value: p.value, changedFields: [], errors: [], raw: r.cells };
      });

      // PL3.6: two rows with the same match key are both errors.
      const keyCount = new Map<string, number>();
      for (const row of rows) if (row.value) keyCount.set(serviceCsvMatchKey(row.value), (keyCount.get(serviceCsvMatchKey(row.value)) ?? 0) + 1);
      const servicesById = new Map(services.map((s) => [s.id, s]));
      for (const row of rows) {
        if (!row.value) continue;
        if ((keyCount.get(serviceCsvMatchKey(row.value)) ?? 0) > 1) {
          row.outcome = 'ERROR';
          row.errors = [{ column: null, message: `Row ${row.rowNumber}: this service appears more than once in the file` }];
          continue;
        }
        const existing = row.serviceId ? servicesById.get(row.serviceId)! : null;
        if (!existing) {
          // A new active service must not duplicate an active one with the same name/type/brand/model.
          const twin = byNameKey.get(nameKey(row.value));
          if (row.value.active && twin && !twin.archivedAt) {
            row.outcome = 'ERROR';
            row.errors = [{ column: 'name', message: `Row ${row.rowNumber}: this service already exists for ${serviceAppliesTo(row.value)}` }];
          }
          continue;
        }
        const changed = this.changedColumns(existing, row.value, columns, {
          currency: shop.currency,
          rateName: allRateName,
          parts: links.filter((l) => l.serviceId === existing.id).map((l) => `${skuById.get(l.productId)?.toLowerCase()}:${l.quantity}:${l.chargeMode}`),
        });
        row.changedFields = changed;
        row.outcome = changed.length ? 'UPDATE' : 'UNCHANGED';
        if (changed.length && row.value.active) {
          const twin = byNameKey.get(nameKey(row.value));
          if (twin && twin.id !== existing.id && !twin.archivedAt) {
            row.outcome = 'ERROR';
            row.changedFields = [];
            row.errors = [{ column: 'name', message: `Row ${row.rowNumber}: this service already exists for ${serviceAppliesTo(row.value)}` }];
          }
        }
      }
      return { shopId: actor.shopId, userId: actor.userId, version, header, columns, rows, result: null } satisfies StoredPreview;
    });

    const previewId = randomUUID();
    await this.redis.setJson(key(actor.shopId, previewId), stored, TTL);
    const counts = { create: 0, update: 0, unchanged: 0, error: 0 };
    for (const r of stored.rows) counts[r.outcome.toLowerCase() as keyof typeof counts]++;
    return {
      previewId,
      expiresAt: new Date(now.getTime() + TTL * 1000).toISOString(),
      priceListVersion: stored.version,
      separator,
      unknownColumns,
      counts,
      rows: stored.rows.map((r) => this.previewRow(r)),
    };
  }

  private previewRow(r: StoredPreview['rows'][number]): ImportPreviewRow {
    return {
      rowNumber: r.rowNumber,
      outcome: r.outcome,
      serviceId: r.outcome === 'UPDATE' || r.outcome === 'UNCHANGED' ? r.serviceId : null,
      name: r.value?.name ?? null,
      appliesToLabel: r.value ? serviceAppliesTo(r.value) : null,
      priceMinor: r.value?.priceMinor ?? null,
      changedFields: r.changedFields,
      errors: r.errors,
    };
  }

  /** CSV column names whose value differs from the stored service (only columns present in the file). */
  private changedColumns(
    s: Service,
    v: ServiceCsvValue,
    columns: ServiceCsvColumn[],
    o: { currency: string; rateName: Map<string, string>; parts: string[] },
  ): string[] {
    const eq = (a: string | null | undefined, b: string | null | undefined) => (a ?? '') === (b ?? '');
    const ci = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
    const checks: Record<ServiceCsvColumn, () => boolean> = {
      code: () => eq(s.code, v.code),
      name: () => eq(s.name, v.name),
      device_type: () => eq(s.deviceType, v.deviceType),
      brand: () => eq(s.brand, v.brand),
      model: () => eq(s.model, v.model),
      price: () => s.priceMinor === v.priceMinor,
      tax_class: () => s.taxClass === v.taxClass,
      tax_rate_name: () => ci(s.taxRateId ? o.rateName.get(s.taxRateId) : null, v.taxRateName),
      duration_minutes: () => s.durationMinutes === v.durationMinutes,
      warranty_days: () => s.warrantyDays === v.warrantyDays,
      issue_code: () => eq(s.issueCode, v.issueCode),
      linked_parts: () => o.parts.join(';') === v.linkedParts.map((p) => `${p.sku.toLowerCase()}:${p.quantity}:${p.chargeMode}`).join(';'),
      active: () => (s.archivedAt === null) === v.active,
    };
    return columns.filter((c) => !checks[c]());
  }

  private csvInvalid(err: unknown): ApiException {
    const reason = err instanceof CsvError ? err.message : 'the file could not be read';
    return apiError('CSV_INVALID', { reason });
  }

  private async load(actor: Actor, previewId: string): Promise<StoredPreview> {
    if (!/^[0-9a-f-]{36}$/.test(previewId)) throw notFound();
    const p = await this.redis.getJson<StoredPreview>(key(actor.shopId, previewId));
    if (!p) throw apiError('IMPORT_PREVIEW_EXPIRED');
    if (p.userId !== actor.userId || p.shopId !== actor.shopId) throw notFound();
    return p;
  }

  // ---------- Commit ----------

  async commit(actor: Actor, previewId: string): Promise<ImportCommitResponse> {
    const p = await this.load(actor, previewId);
    if (p.result) return p.result;
    const result = await this.db(actor).tx(async (tx) => {
      const before = await lockPriceList(tx, actor.shopId);
      if (before !== p.version) throw new ApiException(409, 'STALE_RECORD', 'The price list changed since this preview. Upload the file again.');
      const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0 };
      const rates = new Map((await tx.taxRate.findMany({ where: { archivedAt: null } })).map((r) => [r.name.toLowerCase(), r.id]));
      const skus = new Map((await tx.product.findMany({ where: { archivedAt: null }, select: { id: true, sku: true } })).map((x) => [x.sku.toLowerCase(), x.id]));
      const now = new Date();
      for (const row of p.rows) {
        if (row.outcome === 'ERROR' || !row.value) {
          counts.skipped++;
          continue;
        }
        if (row.outcome === 'UNCHANGED') {
          counts.unchanged++;
          continue;
        }
        const v = row.value;
        const has = (c: ServiceCsvColumn) => p.columns.includes(c);
        const data = {
          ...(has('code') || row.outcome === 'CREATE' ? { code: v.code } : {}),
          name: v.name,
          ...(has('device_type') || row.outcome === 'CREATE' ? { deviceType: v.deviceType } : {}),
          ...(has('brand') || row.outcome === 'CREATE' ? { brand: v.brand } : {}),
          ...(has('model') || row.outcome === 'CREATE' ? { model: v.model, modelKey: normaliseModelKey(v.model) } : {}),
          priceMinor: v.priceMinor,
          ...(has('tax_class') || row.outcome === 'CREATE' ? { taxClass: v.taxClass } : {}),
          ...(has('tax_rate_name') || row.outcome === 'CREATE' ? { taxRateId: v.taxRateName ? (rates.get(v.taxRateName.toLowerCase()) ?? null) : null } : {}),
          ...(has('duration_minutes') || row.outcome === 'CREATE' ? { durationMinutes: v.durationMinutes } : {}),
          ...(has('warranty_days') || row.outcome === 'CREATE' ? { warrantyDays: v.warrantyDays } : {}),
          ...(has('issue_code') || row.outcome === 'CREATE' ? { issueCode: v.issueCode } : {}),
          ...(has('active') || row.outcome === 'CREATE' ? { archivedAt: v.active ? null : now } : {}),
        };
        let serviceId: string;
        if (row.outcome === 'CREATE') {
          const s = await tx.service.create({
            data: { ...data, shopId: actor.shopId, createdByUserId: actor.userId, searchText: buildSearchText([v.name, v.code, v.brand, v.model]) },
          });
          serviceId = s.id;
          counts.created++;
        } else {
          const s = (await tx.service.findFirst({ where: { id: row.serviceId! } }))!;
          const merged = { ...s, ...data };
          await tx.service.update({
            where: { id: s.id },
            data: {
              ...data,
              ...(s.archivedAt && !v.active ? { archivedAt: s.archivedAt } : {}),
              version: { increment: 1 },
              searchText: buildSearchText([merged.name, merged.code, merged.brand, merged.model]),
            },
          });
          serviceId = s.id;
          counts.updated++;
        }
        if (has('linked_parts') || row.outcome === 'CREATE') {
          await tx.servicePart.deleteMany({ where: { serviceId } });
          const parts = v.linkedParts.filter((lp) => skus.has(lp.sku.toLowerCase()));
          if (parts.length) {
            await tx.servicePart.createMany({
              data: parts.map((lp, position) => ({ shopId: actor.shopId, serviceId, productId: skus.get(lp.sku.toLowerCase())!, quantity: lp.quantity, chargeMode: lp.chargeMode, position })),
            });
          }
        }
      }
      const version = await bumpPriceList(tx);
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'pricelist.imported', entityId: actor.shopId, after: counts });
      return {
        ...counts,
        errorCsvUrl: counts.skipped > 0 ? `/api/services/import/${previewId}/errors.csv` : null,
        priceListVersion: version,
      } satisfies ImportCommitResponse;
    });
    await this.redis.setJson(key(actor.shopId, previewId), { ...p, result }, TTL);
    return result;
  }

  /** The ERROR rows as uploaded plus an `errors` column. */
  async errorsCsv(actor: Actor, previewId: string): Promise<string> {
    const p = await this.load(actor, previewId);
    const errors = p.rows.filter((r) => r.outcome === 'ERROR');
    return csvDocument(
      [...p.header, 'errors'],
      errors.map((r) => [...p.header.map((_, i) => r.raw[i] ?? ''), r.errors.map((e) => e.message).join('; ')]),
    );
  }

  /** Test/maintenance helper: the normalised name used by the match key. */
  static normalisedName(name: string): string {
    return normaliseSearchText(name);
  }
}

export type { ScopedTx };
