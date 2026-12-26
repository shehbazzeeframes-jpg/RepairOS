/**
 * Sprint 7 §3 data import (customers + devices, open tickets): templates, dry run, background commit, history, resume
 * and undo. Endpoints in imports.controller.ts; shapes in packages/contracts/src/imports.ts and
 * docs/stories/sprint7-import-api-notes.md.
 */
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ACTIVE_IMPORT_STATUSES,
  autoMapImport,
  type DataImportCommitResponse,
  type DataImportPreviewResponse,
  type DataImportPreviewRowsResponse,
  DataImportPreviewRowsQuery,
  formatTicketNumber,
  type ImportBatchDetail,
  type ImportBatchListResponse,
  ImportBatchListQuery,
  type ImportBatchStatus,
  type ImportBatchSummary,
  importBatchKindOf,
  importDateOrder,
  importDryRunFilename,
  importErrorsFilename,
  type ImportExistingMode,
  IMPORT_CHUNK_ROWS,
  type ImportCancelOutcome,
  IMPORT_FIELD_LABELS,
  IMPORT_ROW_RETENTION_DAYS,
  IMPORT_STUCK_MINUTES,
  IMPORT_UNDO_STUCK_MINUTES,
  IMPORT_FIELDS,
  IMPORT_OPEN_TICKETS_FLAG,
  type ImportKindParam,
  importKindParamOf,
  ImportMapping,
  importMappingProblems,
  type ImportMessage,
  ImportPreviewFields,
  ImportRecheckInput,
  ImportStatusMapping,
  importTemplateFilename,
  type ImportUndoState,
  CUSTOMER_IMPORT_COLUMNS,
  CUSTOMER_IMPORT_TEMPLATE_ROWS,
  isPasscodeHeader,
  TICKET_IMPORT_COLUMNS,
  TICKET_IMPORT_TEMPLATE_ROWS,
} from '@repairos/contracts';
import { completedStatusOf, Prisma, type ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { FeatureFlagsService } from '../beta/feature-flags.service';
import { BillingAccessService } from '../billing/billing-access.service';
import { csvLine, csvDocument } from '../catalog/csv';
import { decodeKeyset, encodeKeyset } from '../common/cursor';
import { ApiException, apiError, notFound, validationFailed } from '../common/errors';
import { localDateOf } from '../common/time';
import { CONFIG, type AppConfig } from '../config';
import { RedisService } from '../files/redis.service';
import type { UploadedFileBuffer } from '../files/upload';
import type { ImportJob, JobTransport } from '../jobs/transport';
import { JOB_TRANSPORT } from '../jobs/transport.provider';
import { PrismaService } from '../prisma/prisma.service';
import { loadShopInfo, userRefs } from '../repair/read';
import { readImportFile } from './import-file';
import { type EvaluatedRow, evaluateImport, rowSearchText, type ShopImportContext } from './import-plan';
import { PREVIEW_TTL_SECONDS, type PreviewMeta, PreviewStore, type RowIndexEntry } from './import-store';
import { undoState, undoUntil } from './import-undo';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVAL_TX = { timeout: 60_000, maxWait: 10_000 };
const MAX_FILE_NAME = 200;

const safeFileName = (name: string | undefined) => {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (cleaned || 'import.csv').slice(0, MAX_FILE_NAME);
};

type BatchRow = Prisma.ImportBatchGetPayload<object>;

@Injectable()
export class ImportsService {
  private readonly store: PreviewStore;
  private readonly logger = new Logger('Imports');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) redis: RedisService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(JOB_TRANSPORT) private readonly transport: JobTransport,
    @Inject(BillingAccessService) private readonly billing: BillingAccessService,
    @Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService,
  ) {
    this.store = new PreviewStore(redis);
  }

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  /**
   * Unknown kinds, and `tickets` while open-ticket import is off for the caller's shop, are a 404. Pass `tx` when the
   * caller is already inside a scoped transaction (the flags are then read in it).
   */
  async assertKind(actor: Actor, kind: string, tx?: ScopedTx): Promise<ImportKindParam> {
    if (kind !== 'customers' && kind !== 'tickets') throw notFound();
    if (kind === 'tickets' && !(await this.ticketImportOn(actor, tx))) throw notFound();
    return kind;
  }

  /**
   * The `import.openTickets` feature flag of the caller's shop (FLAGS_FORCE_OFF → FLAGS_FORCE_ON → `pnpm flags:set`
   * row → default off), OR the env override IMPORT_OPEN_TICKETS (config `importOpenTickets`: development/test only,
   * always false in production builds). FLAGS_FORCE_OFF wins over the override too.
   */
  private async ticketImportOn(actor: Actor, tx?: ScopedTx): Promise<boolean> {
    if (this.config.flags.forceOff.includes(IMPORT_OPEN_TICKETS_FLAG)) return false;
    if (this.config.importOpenTickets) return true;
    const flags = tx ? await this.flags.inTx(tx) : await this.flags.forShop(actor.shopId, actor.userId);
    return flags[IMPORT_OPEN_TICKETS_FLAG];
  }

  private async context(tx: ScopedTx): Promise<{ shop: Awaited<ReturnType<typeof loadShopInfo>>; ctx: ShopImportContext }> {
    const shop = await loadShopInfo(tx);
    const [settings, statuses, members] = await Promise.all([
      tx.shopTicketSettings.findFirst({ select: { nextNumber: true } }),
      tx.ticketStatus.findMany({ orderBy: [{ position: 'asc' }, { id: 'asc' }], select: { id: true, name: true, category: true, isHidden: true, position: true } }),
      tx.membership.findMany({ where: { status: 'ACTIVE' }, select: { userId: true, user: { select: { email: true } } } }),
    ]);
    return {
      shop,
      ctx: {
        shopId: shop.id,
        country: shop.country,
        currency: shop.currency,
        timezone: shop.timezone,
        prefix: shop.prefix,
        nextNumber: settings?.nextNumber ?? 1,
        statuses,
        members: new Map(members.map((m) => [m.user.email.toLowerCase(), m.userId])),
      },
    };
  }

  // ---------- Template ----------

  async templateCsv(actor: Actor, kindRaw: string): Promise<{ filename: string; body: string }> {
    if (kindRaw !== 'customers' && kindRaw !== 'tickets') throw notFound();
    const { kind, shop } = await this.db(actor).tx(async (tx) => ({ kind: await this.assertKind(actor, kindRaw, tx), shop: await loadShopInfo(tx) }));
    const cols: readonly string[] = kind === 'customers' ? CUSTOMER_IMPORT_COLUMNS : TICKET_IMPORT_COLUMNS;
    const examples: readonly Partial<Record<string, string>>[] = kind === 'customers' ? CUSTOMER_IMPORT_TEMPLATE_ROWS[shop.country] : TICKET_IMPORT_TEMPLATE_ROWS[shop.country];
    return { filename: importTemplateFilename(kind), body: csvDocument(cols, examples.map((r) => cols.map((c) => r[c] ?? ''))) };
  }

  // ---------- Preview ----------

  private parseMapping(kind: ImportKindParam, header: readonly string[], raw: unknown): ImportMapping {
    if (raw === undefined || raw === null || raw === '') return autoMapImport(kind, header);
    let value: unknown = raw;
    if (typeof raw === 'string') {
      try {
        value = JSON.parse(raw);
      } catch {
        throw apiError('IMPORT_MAPPING_INVALID');
      }
    }
    const parsed = ImportMapping.safeParse(value);
    if (!parsed.success) throw apiError('IMPORT_MAPPING_INVALID');
    const allowed = new Set<string>([...IMPORT_FIELDS[kind], 'IGNORE']);
    const byIndex = new Map(parsed.data.map((m) => [m.index, m.field]));
    if (parsed.data.some((m) => m.index >= header.length || !allowed.has(m.field))) throw apiError('IMPORT_MAPPING_INVALID');
    // Columns not mentioned are ignored; headers always come from the file; passcode columns are always Ignore.
    return header.map((h, index) => ({ index, header: h, field: (isPasscodeHeader(h) ? 'IGNORE' : (byIndex.get(index) ?? 'IGNORE')) as ImportMapping[number]['field'] }));
  }

  private parseStatusMapping(raw: unknown): ImportStatusMapping | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    let value: unknown = raw;
    if (typeof raw === 'string') {
      try {
        value = JSON.parse(raw);
      } catch {
        throw apiError('IMPORT_MAPPING_INVALID');
      }
    }
    const parsed = ImportStatusMapping.safeParse(value);
    if (!parsed.success) throw apiError('IMPORT_MAPPING_INVALID');
    return parsed.data;
  }

  /** POST /api/imports/:kind/preview: parse, map (auto or given), dry run. Nothing is written. */
  async preview(actor: Actor, kindRaw: string, file: UploadedFileBuffer, body: Record<string, unknown>, now = new Date()): Promise<DataImportPreviewResponse> {
    const kind = await this.assertKind(actor, kindRaw);
    const fields = ImportPreviewFields.safeParse(body ?? {});
    if (!fields.success) throw validationFailed(fields.error.issues.map((i) => ({ path: i.path, message: i.message })));
    const parsed = readImportFile(kind, file.buffer);
    const mapping = this.parseMapping(kind, parsed.header, fields.data.mapping);
    const statusMapping = kind === 'tickets' ? this.parseStatusMapping(fields.data.statusMapping) : undefined;
    return this.dryRun(actor, kind, {
      fileName: safeFileName(file.originalName),
      header: parsed.header,
      rows: parsed.rows,
      separator: parsed.separator,
      encodingConverted: parsed.encodingConverted,
      mapping,
      existingMode: fields.data.existingMode,
      statusMapping,
      now,
    });
  }

  /** POST /api/imports/previews/:previewId/check: the same file (kept with the preview) with a new mapping. */
  async recheck(actor: Actor, previewId: string, body: unknown, now = new Date()): Promise<DataImportPreviewResponse> {
    const input = ImportRecheckInput.safeParse(body ?? {});
    if (!input.success) throw validationFailed(input.error.issues.map((i) => ({ path: i.path, message: i.message })));
    const meta = await this.meta(actor, previewId);
    const kind = meta.kind;
    const rows: { rowNumber: number; cells: string[] }[] = [];
    for (let c = 0; c < meta.chunks; c++) {
      const cells = await this.store.cells(actor.shopId, previewId, c);
      if (!cells) throw apiError('IMPORT_PREVIEW_EXPIRED');
      cells.forEach((cs, k) => rows.push({ rowNumber: meta.rowNumbers[c * IMPORT_CHUNK_ROWS + k]!, cells: cs }));
    }
    const mapping = input.data.mapping ? this.parseMapping(kind, meta.header, input.data.mapping) : meta.mapping;
    return this.dryRun(actor, kind, {
      fileName: meta.fileName,
      header: meta.header,
      rows,
      separator: meta.response.separator,
      encodingConverted: meta.response.encodingConverted,
      mapping,
      existingMode: input.data.existingMode,
      statusMapping: kind === 'tickets' ? (input.data.statusMapping ?? meta.statusMapping ?? undefined) : undefined,
      now,
    });
  }

  private async dryRun(
    actor: Actor,
    kind: ImportKindParam,
    f: {
      fileName: string;
      header: string[];
      rows: { rowNumber: number; cells: string[] }[];
      separator: ',' | ';';
      encodingConverted: boolean;
      mapping: ImportMapping;
      existingMode: ImportExistingMode;
      statusMapping: ImportStatusMapping | undefined;
      now: Date;
    },
  ): Promise<DataImportPreviewResponse> {
    const mappingProblems = importMappingProblems(kind, f.mapping);
    const suggested = autoMapImport(kind, f.header);
    const { result, ctx } = await this.db(actor).tx(async (tx) => {
      const { ctx } = await this.context(tx);
      if (mappingProblems.length) return { result: null, ctx };
      return { result: await evaluateImport(tx, kind, ctx, f.header, f.rows, f.mapping, { existingMode: f.existingMode, statusMapping: f.statusMapping, now: f.now }), ctx };
    }, EVAL_TX);
    const rows: EvaluatedRow[] = result?.rows ?? [];
    const previewId = randomUUID();
    const expiresAt = new Date(f.now.getTime() + PREVIEW_TTL_SECONDS * 1000).toISOString();
    const counts = result?.counts ?? { create: 0, addDevice: 0, fill: 0, skip: 0, merge: 0, error: 0, warning: 0, createWithCustomer: 0, devices: 0, importable: 0 };
    const statusProblems = result?.statusProblems ?? [];
    const notices = [
      ...(f.encodingConverted
        ? [{ code: 'ENCODING_CONVERTED', level: 'warning' as const, text: 'This file was not UTF-8 and was converted from Windows-1252. Check names with accents before importing.' }]
        : []),
      ...(result?.notices ?? []),
    ];
    const response: DataImportPreviewResponse = {
      previewId,
      kind,
      expiresAt,
      fileName: f.fileName,
      separator: f.separator,
      encodingConverted: f.encodingConverted,
      rowCount: f.rows.length,
      columns: f.header.map((header, index) => {
        const samples: string[] = [];
        for (const r of f.rows) {
          const v = r.cells[index];
          if (v) samples.push(v.slice(0, 80));
          if (samples.length === 3) break;
        }
        const never = isPasscodeHeader(header);
        const field = f.mapping[index]?.field ?? 'IGNORE';
        const sug = suggested[index]?.field ?? 'IGNORE';
        return {
          index,
          header,
          samples: never ? [] : samples,
          field: field === 'IGNORE' ? null : field,
          suggestedField: sug === 'IGNORE' ? null : sug,
          autoMatched: sug !== 'IGNORE' && sug === field,
          neverImported: never,
        };
      }),
      mapping: f.mapping,
      mappingProblems: [...mappingProblems, ...statusProblems],
      notices,
      existingMode: f.existingMode,
      ...(kind === 'tickets' ? { statusValues: result?.statusValues ?? [] } : {}),
      dateOrder: importDateOrder(ctx.country),
      counts,
      ticketNumberPreview: kind === 'tickets' ? (result?.ticketNumberPreview ?? null) : null,
      canCommit: mappingProblems.length === 0 && statusProblems.length === 0 && counts.importable > 0,
    };
    const index: RowIndexEntry[] = rows.map((r) => [
      r.outcome,
      (r.messages.some((m) => m.level === 'error') || r.outcome === 'ERROR' ? 1 : 0) | (r.messages.some((m) => m.level === 'warning') ? 2 : 0),
      rowSearchText(r),
    ]);
    const meta: PreviewMeta = {
      kind,
      shopId: actor.shopId,
      userId: actor.userId,
      fileName: f.fileName,
      header: f.header,
      rowNumbers: f.rows.map((r) => r.rowNumber),
      mapping: f.mapping,
      existingMode: f.existingMode,
      statusMapping: f.statusMapping ?? null,
      response,
      index,
      chunks: Math.ceil(f.rows.length / IMPORT_CHUNK_ROWS),
    };
    await this.store.save(
      previewId,
      meta,
      f.rows.map((r) => r.cells),
      rows,
    );
    return response;
  }

  private async meta(actor: Actor, previewId: string): Promise<PreviewMeta> {
    const meta = await this.store.meta(actor.shopId, previewId);
    if (!meta || meta.shopId !== actor.shopId) throw apiError('IMPORT_PREVIEW_EXPIRED');
    await this.assertKind(actor, meta.kind);
    return meta;
  }

  /** GET /api/imports/previews/:previewId/rows: one page (≤ 100) of the dry-run rows, Problems by default. */
  async previewRows(actor: Actor, previewId: string, query: unknown): Promise<DataImportPreviewRowsResponse> {
    const q = DataImportPreviewRowsQuery.safeParse(query ?? {});
    if (!q.success) throw validationFailed(q.error.issues.map((i) => ({ path: i.path, message: i.message })));
    const meta = await this.meta(actor, previewId);
    const { show, q: search, cursor, limit } = q.data;
    const needle = search?.toLowerCase().replace(/[\s()-]/g, '') ?? '';
    const match = (e: RowIndexEntry) => {
      const [, flags, s] = e;
      if (show === 'errors' && !(flags & 1)) return false;
      if (show === 'warnings' && !(flags & 2)) return false;
      if (show === 'problems' && !flags) return false;
      return !needle || s.replace(/[\s()-]/g, '').includes(needle);
    };
    const start = cursor ? Number(cursor) : 0;
    const positions: number[] = [];
    let total = 0;
    let next: number | null = null;
    meta.index.forEach((e, i) => {
      if (!match(e)) return;
      total++;
      if (i < start) return;
      if (positions.length < limit) positions.push(i);
      else if (next === null) next = i;
    });
    const chunks = new Map<number, EvaluatedRow[]>();
    for (const c of new Set(positions.map((p) => Math.floor(p / IMPORT_CHUNK_ROWS)))) {
      const rows = await this.store.rows(actor.shopId, previewId, c);
      if (!rows) throw apiError('IMPORT_PREVIEW_EXPIRED');
      chunks.set(c, rows);
    }
    return {
      rows: positions.map((p) => {
        const r = chunks.get(Math.floor(p / IMPORT_CHUNK_ROWS))![p % IMPORT_CHUNK_ROWS]!;
        return {
          rowNumber: r.rowNumber,
          outcome: r.outcome,
          skipReason: r.skipReason,
          mergeWithRow: r.mergeWithRow,
          existingCustomer: r.existingCustomer,
          existingTicket: r.existingTicket,
          addsDevice: r.addsDevice,
          display: r.display,
          messages: r.messages,
        };
      }),
      nextCursor: next === null ? null : String(next),
      total,
    };
  }

  /** GET /api/imports/previews/:previewId/result.csv: every row, its cells, outcome and messages (streamed in chunks). */
  async resultCsv(actor: Actor, previewId: string, now = new Date()): Promise<{ filename: string; write: (emit: (s: string) => Promise<void>) => Promise<void> }> {
    const meta = await this.meta(actor, previewId);
    const shop = await this.db(actor).tx((tx) => loadShopInfo(tx));
    return {
      filename: importDryRunFilename(meta.kind, localDateOf(now, shop.timezone)),
      write: async (emit) => {
        await emit(`\uFEFF${csvLine(['row', 'outcome', 'messages', ...meta.header])}`);
        for (let c = 0; c < meta.chunks; c++) {
          const [cells, rows] = await Promise.all([this.store.cells(actor.shopId, previewId, c), this.store.rows(actor.shopId, previewId, c)]);
          if (!cells) throw apiError('IMPORT_PREVIEW_EXPIRED');
          let out = '';
          cells.forEach((cs, k) => {
            const r = rows?.[k];
            out += csvLine([
              meta.rowNumbers[c * IMPORT_CHUNK_ROWS + k],
              r ? outcomeLabel(r.outcome, r.mergeWithRow) : 'Not checked',
              r ? messagesText(r.messages, IMPORT_FIELD_LABELS[meta.kind]) : '',
              ...cs.map((v, i) => (isPasscodeHeader(meta.header[i] ?? '') ? '' : v)),
            ]);
          });
          await emit(out);
        }
      },
    };
  }

  // ---------- Commit ----------

  /** POST /api/imports/previews/:previewId/commit → 202. Same preview or Idempotency-Key again: the same batch. */
  async commit(actor: Actor, previewId: string, idempotencyKey: string | undefined, now = new Date()): Promise<DataImportCommitResponse> {
    if (idempotencyKey !== undefined && !UUID.test(idempotencyKey)) throw validationFailed([{ path: ['Idempotency-Key'], message: 'Use a UUID' }]);
    const db = this.db(actor);
    // A repeat after the preview expired still answers with its batch.
    const prior = await db.client.importBatch.findFirst({
      where: { OR: [{ previewId }, ...(idempotencyKey ? [{ idempotencyKey }] : [])] },
      select: { id: true, status: true, previewId: true, kind: true },
    });
    if (prior) {
      await this.assertKind(actor, importKindParamOf(prior.kind as 'CUSTOMERS' | 'TICKETS'));
      if (prior.previewId !== previewId) throw apiError('IDEMPOTENCY_KEY_REUSED');
      // S5: the first send may have failed after the commit; the job id is idempotent, so sending again is safe.
      if (prior.status === 'QUEUED') await this.send({ shopId: actor.shopId, batchId: prior.id, op: 'run' }, `import-run-${prior.id}`);
      return { batchId: prior.id, status: prior.status as ImportBatchStatus };
    }
    const meta = await this.meta(actor, previewId);
    if (!meta.response.canCommit) throw apiError('IMPORT_MAPPING_INVALID', undefined, meta.response.mappingProblems[0] ?? 'Nothing in this file can be imported.');
    let batchId: string;
    try {
      batchId = await db.tx(async (tx) => {
        const active = await tx.importBatch.findFirst({ where: { status: { in: [...ACTIVE_IMPORT_STATUSES] } }, select: { id: true } });
        if (active) throw apiError('IMPORT_IN_PROGRESS', undefined, undefined, { batchId: active.id });
        const batch = await tx.importBatch.create({
          data: {
            shopId: actor.shopId,
            kind: importBatchKindOf(meta.kind),
            status: 'QUEUED',
            fileName: meta.fileName,
            previewId,
            idempotencyKey: idempotencyKey ?? null,
            rowCount: meta.index.length,
            mapping: meta.mapping.map((m) => ({ index: m.index, header: m.header, field: m.field })) as unknown as Prisma.InputJsonValue,
            existingMode: meta.existingMode,
            statusMapping: meta.statusMapping ? (meta.statusMapping as Prisma.InputJsonValue) : Prisma.DbNull,
            createdByUserId: actor.userId,
            createdAt: now,
          },
          select: { id: true },
        });
        for (let c = 0; c < meta.chunks; c++) {
          const rows = await this.store.rows(actor.shopId, previewId, c);
          if (!rows) throw apiError('IMPORT_PREVIEW_EXPIRED');
          await tx.importBatchRow.createMany({
            data: rows.map((r) => {
              // Rows with nothing to write are final at once (value-free messages only).
              const final = r.outcome === 'ERROR' || !r.payload;
              return {
                shopId: actor.shopId,
                batchId: batch.id,
                rowKey: `r${r.rowNumber}`,
                rowNumber: r.rowNumber,
                position: r.position,
                outcome: r.outcome,
                payload: final ? Prisma.DbNull : (r.payload as unknown as Prisma.InputJsonValue),
                entityIds: r.existingTicket ? ({ ticketId: r.existingTicket.id } as Prisma.InputJsonValue) : Prisma.DbNull,
                messages: r.messages as unknown as Prisma.InputJsonValue,
                appliedAt: final ? now : null,
              };
            }),
          });
        }
        return batch.id;
      }, EVAL_TX);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const again = await db.client.importBatch.findFirst({ where: { previewId }, select: { id: true, status: true } });
        if (again) {
          if (again.status === 'QUEUED') await this.send({ shopId: actor.shopId, batchId: again.id, op: 'run' }, `import-run-${again.id}`);
          return { batchId: again.id, status: again.status as ImportBatchStatus };
        }
        throw apiError('IMPORT_IN_PROGRESS');
      }
      throw err;
    }
    await this.store.setCommitted(actor.shopId, previewId, batchId);
    await this.send({ shopId: actor.shopId, batchId, op: 'run' }, `import-run-${batchId}`);
    return { batchId, status: 'QUEUED' };
  }

  /**
   * S5: sends an import step after its transaction committed. A queue error is logged, not thrown: the batch is
   * already QUEUED / UNDOING, so the caller still gets its 202, and the stuck-import sweeper (or POST …/retry, or a
   * repeated commit) sends it again.
   */
  private async send(job: ImportJob, idempotencyKey: string): Promise<boolean> {
    try {
      await this.transport.sendImport(job, { idempotencyKey });
      return true;
    } catch (err) {
      this.logger.warn(`ALERT import-enqueue-failed batch=${job.batchId} op=${job.op}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  // ---------- History ----------

  private async summaries(tx: ScopedTx, rows: BatchRow[], prefix: string): Promise<ImportBatchSummary[]> {
    const users = await userRefs(tx, rows.flatMap((b) => [b.createdByUserId, b.undoneByUserId]));
    return rows.map((b) => {
      const by = users.get(b.createdByUserId)!;
      const undoneBy = b.undoneByUserId && b.undoneAt ? users.get(b.undoneByUserId) : undefined;
      const until = b.undoneAt ? null : undoUntil(b);
      return {
        id: b.id,
        kind: importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'),
        status: b.status as ImportBatchStatus,
        fileName: b.fileName,
        rowCount: b.rowCount,
        progressRows: b.progressRows,
        createdCount: b.createdCount,
        updatedCount: b.updatedCount,
        skippedCount: b.skippedCount,
        errorCount: b.errorCount,
        warningCount: b.warningCount,
        mergedCount: b.mergedCount,
        devicesCreatedCount: b.devicesCreatedCount,
        customersCreatedCount: b.customersCreatedCount,
        existingMode: b.existingMode as ImportExistingMode,
        ticketNumbers:
          b.ticketNumberFrom !== null && b.ticketNumberTo !== null
            ? { from: b.ticketNumberFrom, to: b.ticketNumberTo, fromLabel: formatTicketNumber(prefix, b.ticketNumberFrom), toLabel: formatTicketNumber(prefix, b.ticketNumberTo) }
            : null,
        createdBy: { userId: by.userId, name: by.name },
        createdByName: by.name,
        createdAt: b.createdAt.toISOString(),
        startedAt: b.startedAt?.toISOString() ?? null,
        completedAt: b.completedAt?.toISOString() ?? null,
        undoneAt: b.undoneAt?.toISOString() ?? null,
        undoneBy: undoneBy ? { userId: undoneBy.userId, name: undoneBy.name } : null,
        undoUntil: until?.toISOString() ?? null,
        errorCsvUrl: b.errorCount > 0 && !b.rowsPurgedAt ? `/api/imports/${b.id}/errors.csv` : null,
        errorsPurged: !!b.rowsPurgedAt,
        version: b.version,
      };
    });
  }

  /** GET /api/imports: newest first, last 12 months. */
  async list(actor: Actor, query: unknown, now = new Date()): Promise<ImportBatchListResponse> {
    const q = ImportBatchListQuery.safeParse(query ?? {});
    if (!q.success) throw validationFailed(q.error.issues.map((i) => ({ path: i.path, message: i.message })));
    const { kind, cursor, limit } = q.data;
    const after = decodeKeyset(cursor, ['date', 'string']) as [Date, string] | null;
    const since = new Date(now.getTime() - 366 * 86_400_000);
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const rows = await tx.importBatch.findMany({
        where: {
          createdAt: { gte: since },
          ...(kind ? { kind: importBatchKindOf(kind) } : {}),
          ...(after
            ? { OR: [{ createdAt: { lt: after[0] } }, { createdAt: after[0], id: { gt: after[1] } }] }
            : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: await this.summaries(tx, page, shop.prefix),
        nextCursor: rows.length > limit && last ? encodeKeyset([last.createdAt.toISOString(), last.id]) : null,
      };
    });
  }

  private async readOnly(actor: Actor): Promise<boolean> {
    const access = await this.billing.forShop(actor.shopId, actor.userId);
    return access.mode === 'READ_ONLY';
  }

  /** GET /api/imports/:batchId: summary + columns used + fresh undo eligibility. */
  async detail(actor: Actor, batchId: string, now = new Date()): Promise<ImportBatchDetail> {
    const readOnly = await this.readOnly(actor);
    return this.db(actor).tx(async (tx) => {
      const b = await tx.importBatch.findFirst({ where: { id: batchId } });
      if (!b) throw notFound();
      await this.assertKind(actor, importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), tx);
      const shop = await loadShopInfo(tx);
      const [summary] = await this.summaries(tx, [b], shop.prefix);
      const labels = IMPORT_FIELD_LABELS[importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS')];
      const mapping = (b.mapping as { index: number; header: string; field: string }[]).map((m) => ({ index: m.index, header: m.header, field: m.field === 'IGNORE' ? null : (labels[m.field] ?? m.field) }));
      let statusMapping: ImportBatchDetail['statusMapping'] = null;
      if (b.statusMapping && typeof b.statusMapping === 'object') {
        const statuses = new Map((await tx.ticketStatus.findMany({ select: { id: true, name: true } })).map((s) => [s.id, s.name]));
        statusMapping = Object.entries(b.statusMapping as Record<string, string>).map(([value, id]) => ({
          value,
          statusId: id === 'SKIP' ? null : id,
          statusName: id === 'SKIP' ? null : (statuses.get(id) ?? null),
        }));
      }
      const undo: ImportUndoState = await undoState(tx, b, { now, readOnly, prefix: shop.prefix });
      const stuck = isStuck(b, now);
      return {
        ...summary!,
        mapping,
        statusMapping,
        canResume: b.status === 'FAILED' && !b.rowsPurgedAt,
        undo,
        errorsNote: b.rowsPurgedAt && b.errorCount > 0 ? errorsPurgedText(b.rowsPurgedAt, shop.timezone) : null,
        stuck,
        canRetry: stuck && !readOnly,
        canCancel: stuck && !readOnly,
        lastError: b.lastError,
      };
    });
  }

  /** GET /api/imports/:batchId/errors.csv: the rows that were not imported, with value-free reasons (no file data is kept). */
  async errorsCsv(actor: Actor, batchId: string, now = new Date()): Promise<{ filename: string; write: (emit: (s: string) => Promise<void>) => Promise<void> }> {
    const db = this.db(actor);
    const b = await db.client.importBatch.findFirst({ where: { id: batchId }, select: { id: true, kind: true, rowsPurgedAt: true, errorCount: true } });
    if (!b) throw notFound();
    const { kind, shop } = await db.tx(async (tx) => ({
      kind: await this.assertKind(actor, importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), tx),
      shop: await loadShopInfo(tx),
    }));
    // N7: after the 7-day purge the rows are gone; say so instead of sending an empty file.
    if (b.rowsPurgedAt) {
      throw apiError('IMPORT_ERRORS_PURGED', { days: String(IMPORT_ROW_RETENTION_DAYS) }, b.errorCount > 0 ? errorsPurgedText(b.rowsPurgedAt, shop.timezone) : undefined, {
        purgedAt: b.rowsPurgedAt.toISOString(),
      });
    }
    return {
      filename: importErrorsFilename(kind, localDateOf(now, shop.timezone)),
      write: async (emit) => {
        await emit(`\uFEFF${csvLine(['row', 'outcome', 'field', 'problem'])}`);
        let position = -1;
        for (;;) {
          const rows = await db.client.importBatchRow.findMany({
            where: { batchId, position: { gt: position }, outcome: 'ERROR' },
            orderBy: { position: 'asc' },
            take: IMPORT_CHUNK_ROWS,
            select: { position: true, rowNumber: true, messages: true },
          });
          if (!rows.length) break;
          let out = '';
          for (const r of rows) {
            const errors = (r.messages as ImportMessage[]).filter((m) => m.level === 'error');
            if (!errors.length) out += csvLine([r.rowNumber, 'Error', '', '']);
            for (const m of errors) out += csvLine([r.rowNumber, 'Error', m.field ? (IMPORT_FIELD_LABELS[kind][m.field] ?? m.field) : '', m.text]);
          }
          await emit(out);
          position = rows[rows.length - 1]!.position;
        }
      },
    };
  }

  // ---------- Resume, undo ----------

  /** POST /api/imports/:batchId/resume: FAILED → QUEUED (continues after the last committed chunk). */
  async resume(actor: Actor, batchId: string, now = new Date()): Promise<ImportBatchDetail> {
    try {
      await this.db(actor).tx(async (tx) => {
        const [b] = await tx.$queryRaw<{ status: string; kind: string; rowsPurgedAt: Date | null }[]>`
          SELECT "status", "kind", "rowsPurgedAt" FROM "import_batches" WHERE "id" = ${batchId} AND "shopId" = app_current_shop_id() FOR UPDATE`;
        if (!b) throw notFound();
        await this.assertKind(actor, importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), tx);
        const active = await tx.importBatch.findFirst({ where: { status: { in: [...ACTIVE_IMPORT_STATUSES] } }, select: { id: true } });
        if (active) throw apiError('IMPORT_IN_PROGRESS', undefined, undefined, { batchId: active.id });
        // N7: the rows still to apply were purged with the rest (7 days after it stopped).
        if (b.status !== 'FAILED' || b.rowsPurgedAt) throw apiError('IMPORT_RESUME_NOT_ALLOWED');
        await tx.importBatch.update({ where: { id: batchId }, data: { status: 'QUEUED', lastError: null, version: { increment: 1 } } });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw apiError('IMPORT_IN_PROGRESS');
      throw err;
    }
    await this.send({ shopId: actor.shopId, batchId, op: 'run' }, `import-resume-${batchId}-${now.getTime()}`);
    return this.detail(actor, batchId, now);
  }

  /**
   * POST /api/imports/:batchId/undo (`{ version? }`) → 202 detail (status UNDOING). 409 IMPORT_UNDO_EXPIRED,
   * 409 IMPORT_UNDO_BLOCKED `{ blockers }`, 409 STALE_RECORD (version), 409 IMPORT_IN_PROGRESS.
   */
  async undo(actor: Actor, batchId: string, body: unknown, now = new Date()): Promise<ImportBatchDetail> {
    const version = body && typeof body === 'object' && 'version' in body ? (body as { version?: unknown }).version : undefined;
    if (version !== undefined && (typeof version !== 'number' || !Number.isInteger(version))) throw validationFailed([{ path: ['version'], message: 'Expected a whole number' }]);
    const readOnly = await this.readOnly(actor);
    try {
      await this.db(actor).tx(async (tx) => {
        const [locked] = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "import_batches" WHERE "id" = ${batchId} AND "shopId" = app_current_shop_id() FOR UPDATE`;
        if (!locked) throw notFound();
        const b = (await tx.importBatch.findFirst({ where: { id: batchId } }))!;
        await this.assertKind(actor, importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), tx);
        if (version !== undefined && version !== b.version) throw apiError('STALE_RECORD');
        const shop = await loadShopInfo(tx);
        const state = await undoState(tx, b, { now, readOnly, prefix: shop.prefix });
        if (!state.allowed) {
          if (state.blockers.some((x) => x.code === 'EXPIRED')) {
            const until = undoUntil(b);
            throw apiError('IMPORT_UNDO_EXPIRED', { until: until ? localDateOf(until, shop.timezone) : '' }, undefined, { until: until?.toISOString() ?? null });
          }
          throw apiError('IMPORT_UNDO_BLOCKED', undefined, undefined, { blockers: state.blockers });
        }
        const active = await tx.importBatch.findFirst({ where: { status: { in: [...ACTIVE_IMPORT_STATUSES] } }, select: { id: true } });
        if (active) throw apiError('IMPORT_IN_PROGRESS', undefined, undefined, { batchId: active.id });
        await tx.importBatch.update({ where: { id: batchId }, data: { status: 'UNDOING', undoneByUserId: actor.userId, undoStartedAt: null, lastError: null, version: { increment: 1 } } });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw apiError('IMPORT_IN_PROGRESS');
      if (err instanceof ApiException) throw err;
      throw err;
    }
    await this.send({ shopId: actor.shopId, batchId, op: 'undo' }, `import-undo-${batchId}-${now.getTime()}`);
    return this.detail(actor, batchId, now);
  }

  // ---------- Stuck batches (review S5) ----------

  /** Locks the batch and checks it is stuck (409 IMPORT_NOT_STUCK otherwise). */
  private async lockStuck(actor: Actor, tx: ScopedTx, batchId: string, now: Date): Promise<BatchRow> {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "import_batches" WHERE "id" = ${batchId} AND "shopId" = app_current_shop_id() FOR UPDATE`;
    if (!locked) throw notFound();
    const b = (await tx.importBatch.findFirst({ where: { id: batchId } }))!;
    await this.assertKind(actor, importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), tx);
    if (!isStuck(b, now)) {
      const minutes = b.status === 'UNDOING' ? IMPORT_UNDO_STUCK_MINUTES : IMPORT_STUCK_MINUTES;
      throw apiError('IMPORT_NOT_STUCK', { minutes: String(minutes) }, ACTIVE_IMPORT_STATUSES.includes(b.status as ImportBatchStatus) ? undefined : 'This import is not running, so there is nothing to retry or cancel.', {
        batchId,
        stuckAfterMinutes: minutes,
      });
    }
    return b;
  }

  /**
   * POST /api/imports/:batchId/retry → 202 detail. A stuck QUEUED / RUNNING batch gets its run job again; a stuck
   * UNDOING batch its undo job (it continues where it stopped). 409 IMPORT_NOT_STUCK when it moved recently or is not
   * active. Audited `import.retried`.
   */
  async retry(actor: Actor, batchId: string, now = new Date()): Promise<ImportBatchDetail> {
    const job = await this.db(actor).tx(async (tx) => {
      const b = await this.lockStuck(actor, tx, batchId, now);
      const op = b.status === 'UNDOING' ? ('undo' as const) : ('run' as const);
      await tx.importBatch.update({ where: { id: b.id }, data: { updatedAt: now, lastError: null, version: { increment: 1 } } });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'import.retried',
        entityId: actor.shopId,
        after: { batchId: b.id, kind: importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), status: b.status, op },
      });
      return { shopId: actor.shopId, batchId: b.id, op };
    });
    await this.send(job, `import-retry-${batchId}-${now.getTime()}`);
    return this.detail(actor, batchId, now);
  }

  /**
   * POST /api/imports/:batchId/cancel → 202 detail. Frees the shop for other imports (`ImportCancelOutcome`):
   * QUEUED / RUNNING → FAILED (resumable); UNDOING before deleting → back to completed; UNDOING after deletes started
   * → UNDONE, keeping what was not deleted yet. 409 IMPORT_NOT_STUCK otherwise. Audited `import.cancelled`.
   */
  async cancel(actor: Actor, batchId: string, now = new Date()): Promise<ImportBatchDetail> {
    await this.db(actor).tx(async (tx) => {
      const b = await this.lockStuck(actor, tx, batchId, now);
      let outcome: ImportCancelOutcome;
      let kept: { keptCustomers: number; keptDevices: number } | null = null;
      if (b.status !== 'UNDOING') {
        outcome = 'FAILED';
        await tx.importBatch.update({ where: { id: b.id }, data: { status: 'FAILED', lastError: IMPORT_CANCELLED_MESSAGE, version: { increment: 1 } } });
      } else if (!b.undoStartedAt) {
        outcome = 'RESTORED';
        await tx.importBatch.update({
          where: { id: b.id },
          data: { status: completedStatusOf(b.errorCount), undoneByUserId: null, lastError: 'Undo was cancelled. Nothing was deleted.', version: { increment: 1 } },
        });
      } else {
        outcome = 'UNDONE_PARTLY';
        const [k] = await tx.$queryRaw<{ customers: number; devices: number }[]>`
          SELECT (SELECT count(*)::int FROM "customers" WHERE "shopId" = app_current_shop_id() AND "importBatchId" = ${b.id}) AS "customers",
                 (SELECT count(*)::int FROM "devices" WHERE "shopId" = app_current_shop_id() AND "importBatchId" = ${b.id}) AS "devices"`;
        kept = { keptCustomers: Number(k?.customers ?? 0), keptDevices: Number(k?.devices ?? 0) };
        await tx.importBatch.update({
          where: { id: b.id },
          data: {
            status: 'UNDONE',
            undoneAt: now,
            lastError: `Undo was stopped part-way: ${kept.keptCustomers.toLocaleString('en-US')} customers and ${kept.keptDevices.toLocaleString('en-US')} devices were kept.`,
            version: { increment: 1 },
          },
        });
      }
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'import.cancelled',
        entityId: actor.shopId,
        before: { status: b.status },
        after: { batchId: b.id, kind: importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), status: b.status, outcome, ...(kept ?? {}) },
      });
    });
    return this.detail(actor, batchId, now);
  }
}

/** Text shown on a batch the owner cancelled while it was stuck (it can be resumed). */
export const IMPORT_CANCELLED_MESSAGE = 'This import was stopped because it was stuck. Resume it to continue from where it stopped.';

/** S5: an active batch that has not changed for IMPORT_STUCK_MINUTES (UNDOING: IMPORT_UNDO_STUCK_MINUTES). */
export function isStuck(b: { status: string; updatedAt: Date }, now: Date): boolean {
  if (b.status === 'QUEUED' || b.status === 'RUNNING') return now.getTime() - b.updatedAt.getTime() >= IMPORT_STUCK_MINUTES * 60_000;
  if (b.status === 'UNDOING') return now.getTime() - b.updatedAt.getTime() >= IMPORT_UNDO_STUCK_MINUTES * 60_000;
  return false;
}

/** N7: "Error details are no longer available: they were deleted on 2 Jan, 7 days after the import finished." */
export function errorsPurgedText(purgedAt: Date, timezone: string): string {
  const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: timezone }).format(purgedAt);
  return `Error details are no longer available: they were deleted on ${day}, ${IMPORT_ROW_RETENTION_DAYS} days after the import finished.`;
}

function outcomeLabel(outcome: string, mergeWithRow: number | null): string {
  switch (outcome) {
    case 'CREATE':
      return 'Create';
    case 'CREATE_WITH_CUSTOMER':
      return 'Create with new customer';
    case 'ADD_DEVICE':
      return 'Add device to existing customer';
    case 'FILL':
      return 'Fill empty fields';
    case 'SKIP':
      return 'Skip';
    case 'MERGE':
      return `Merge with row ${mergeWithRow ?? ''}`.trim();
    default:
      return 'Error';
  }
}

function messagesText(messages: readonly ImportMessage[], labels: Record<string, string>): string {
  return messages.map((m) => `${m.level === 'error' ? 'Error' : 'Warning'}${m.field ? ` (${labels[m.field] ?? m.field})` : ''}: ${m.text}`).join('; ');
}
