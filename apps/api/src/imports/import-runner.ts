/**
 * Sprint 7 §3.3.2 (G16): the background commit of an import batch, and its undo (G17).
 *
 * A batch's rows were copied to `import_batch_rows` at commit (payload = what to write, value-free messages). The
 * runner applies pending rows in file order, `IMPORT_CHUNK_ROWS` per transaction; each applied row stores its outcome
 * and entity ids and drops its payload in the same transaction, so a retried or resumed chunk never writes twice.
 * Progress / status live on `import_batches` and are updated in their own short transaction after each chunk (lock
 * order: the batch row is never locked inside a chunk). A per-batch advisory lock keeps two deliveries of the same job
 * from running chunks side by side.
 *
 * Chunk locks follow packages/db/README.md: statuses FOR SHARE → customers → devices → ticket counter (one UPDATE for
 * the chunk's numbers). Matching runs again under the locks, so customers are never duplicated or overwritten.
 *
 * Each invocation works for at most `budgetMs`, then re-queues itself (Vercel function limits). Nothing here sends a
 * customer message: tickets get an `imported` event (not in the notification outbox trigger), never `created`.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type CurrencyCode,
  computeDefaultDueAt,
  dueAtFor,
  formatTicketNumber,
  IMPORT_CHUNK_ROWS,
  IMPORT_UNDO_CHUNK,
  IMPORTED_CONSENT_SOURCE,
  IMPORTED_ESTIMATE_LINE_DESCRIPTION,
  type ImportMessage,
  importKindParamOf,
  MAX_OTHER_PAYMENT_METHODS,
  PAID_BEFORE_REPAIROS_LABEL,
  PAID_BEFORE_REPAIROS_METHOD_ID,
  PAID_BEFORE_REPAIROS_METHOD_KEY,
} from '@repairos/contracts';
import { type EmailProvider, escapeHtml } from '@repairos/email';
import { completedStatusOf, Prisma, type ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { CONFIG, type AppConfig } from '../config';
import { CONSENT_COLUMN } from '../customers/customer-write';
import { EMAIL_PROVIDER } from '../email/email.service';
import { digestEnqueue } from '../inventory-io/inventory-jobs';
import type { ImportJob, JobTransport } from '../jobs/transport';
import { JOB_TRANSPORT } from '../jobs/transport.provider';
import { PrismaService } from '../prisma/prisma.service';
import { amountsData, compute, type LineContext, rateFor, finishLineWrite } from '../quotes/lines';
import { lockCustomers, lockDevices, lockSalesSettings, lockStatuses, lockTickets } from '../repair/locks';
import { loadShopInfo, refreshCustomerCounters, type ShopInfo } from '../repair/read';
import { storedMethods, type StoredMethod } from '../registers/sales-settings.service';
import {
  type CustomerPayload,
  type CustomerRowPayload,
  type DevicePayload,
  fillableFields,
  identKeys,
  loadExistingCustomers,
  matchCustomers,
  type TicketRowPayload,
} from './import-plan';
import { customerUsedSql, deviceUsedSql, usedBlockers } from './import-undo';

/** Per invocation (a Vercel function has 60–300 s; leave room for the progress write and re-queue). */
export const IMPORT_RUN_BUDGET_MS = 40_000;
const CHUNK_TX = { timeout: 120_000, maxWait: 15_000 };
export const IMPORT_FAILED_MESSAGE = 'The import stopped unexpectedly. Resume it to continue from where it stopped.';
/** S5: an undo whose deletes started and then stopped (it stays UNDOING and continues). */
export const IMPORT_UNDO_PAUSED_MESSAGE = 'Undo stopped part-way. It continues automatically, or retry it from this page.';

interface RowRecord {
  id: string;
  rowKey: string;
  rowNumber: number;
  position: number;
  outcome: string;
  payload: unknown;
  messages: unknown;
}

interface BatchRecord {
  id: string;
  shopId: string;
  kind: string;
  status: string;
  existingMode: string;
  createdByUserId: string;
  fileName: string;
  rowCount: number;
  ticketNumberFrom: number | null;
  ticketNumberTo: number | null;
  undoneByUserId: string | null;
}

export interface EntityIds {
  customerId?: string | null;
  customerCreated?: boolean;
  deviceId?: string | null;
  deviceCreated?: boolean;
  ticketId?: string;
  number?: number;
}

const warn = (field: string | null, code: string, text: string): ImportMessage => ({ field, level: 'warning', code, text });
const fail = (field: string | null, code: string, text: string): ImportMessage => ({ field, level: 'error', code, text });

export function formatMoney(minor: number, currency: CurrencyCode): string {
  if (currency === 'PKR') return `Rs ${Math.round(minor / 100).toLocaleString('en-US')}`;
  const symbol = currency === 'GBP' ? '£' : '$';
  return `${symbol}${(minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

@Injectable()
export class ImportRunner {
  private readonly logger = new Logger('Imports');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(JOB_TRANSPORT) private readonly transport: JobTransport,
    @Inject(EMAIL_PROVIDER) private readonly email: EmailProvider,
  ) {}

  private db(shopId: string, userId: string | null = null) {
    return this.prisma.forShop({ shopId, userId });
  }

  /**
   * One job delivery. Returns what happened (tests and logs); never throws for a data problem: a batch that can't go
   * on is marked FAILED (resumable) and the job is acknowledged.
   */
  async run(job: ImportJob, opts: { budgetMs?: number; now?: () => Date } = {}): Promise<'done' | 'requeued' | 'busy' | 'stopped' | 'failed'> {
    const budget = opts.budgetMs ?? IMPORT_RUN_BUDGET_MS;
    const clock = opts.now ?? (() => new Date());
    const started = Date.now();
    try {
      if (job.op === 'undo') return await this.undo(job, clock, started, budget);
      const batch = await this.start(job);
      if (!batch) return 'stopped';
      if (batch.kind === 'TICKETS') await this.ensurePaidBeforeMethod(batch);
      for (;;) {
        const r = await this.chunk(batch, clock());
        if (r === 'busy') {
          await this.transport.sendImport(job, { delaySeconds: 15 });
          return 'busy';
        }
        const finished = await this.progress(batch, clock());
        if (r === 'done' || finished) return 'done';
        if (r === 'stopped') return 'stopped';
        if (Date.now() - started > budget) {
          await this.transport.sendImport(job);
          return 'requeued';
        }
      }
    } catch (err) {
      this.logger.error(`import ${job.op} ${job.batchId} failed: ${err instanceof Error ? err.message : String(err)}`);
      await this.markFailed(job).catch(() => undefined);
      return 'failed';
    }
  }

  /** QUEUED → RUNNING (short transaction, batch row locked). Null when there is nothing to run. */
  private async start(job: ImportJob): Promise<BatchRecord | null> {
    return this.db(job.shopId).tx(async (tx) => {
      const [b] = await tx.$queryRaw<BatchRecord[]>`
        SELECT "id", "shopId", "kind", "status", "existingMode", "createdByUserId", "fileName", "rowCount",
               "ticketNumberFrom", "ticketNumberTo", "undoneByUserId"
          FROM "import_batches" WHERE "id" = ${job.batchId} AND "shopId" = app_current_shop_id() FOR UPDATE`;
      if (!b || (b.status !== 'QUEUED' && b.status !== 'RUNNING')) return null;
      if (b.status === 'QUEUED') {
        await tx.importBatch.update({ where: { id: b.id }, data: { status: 'RUNNING', startedAt: new Date(), lastError: null, version: { increment: 1 } } });
      }
      return { ...b, status: 'RUNNING' };
    });
  }

  private async markFailed(job: ImportJob): Promise<void> {
    await this.db(job.shopId).tx(async (tx) => {
      const [b] = await tx.$queryRaw<{ status: string; kind: string }[]>`
        SELECT "status", "kind" FROM "import_batches" WHERE "id" = ${job.batchId} AND "shopId" = app_current_shop_id() FOR UPDATE`;
      if (!b) return;
      if (job.op === 'undo' && b.status === 'UNDOING') {
        const [u] = await tx.$queryRaw<{ undoStartedAt: Date | null; errorCount: number }[]>`
          SELECT "undoStartedAt", "errorCount" FROM "import_batches" WHERE "id" = ${job.batchId} AND "shopId" = app_current_shop_id()`;
        if (u?.undoStartedAt) {
          // Deletes already started (S5): stay UNDOING; the sweeper (or POST …/retry) continues with the next chunk.
          await tx.importBatch.update({ where: { id: job.batchId }, data: { lastError: IMPORT_UNDO_PAUSED_MESSAGE, version: { increment: 1 } } });
        } else {
          await tx.importBatch.update({
            where: { id: job.batchId },
            data: { status: completedStatusOf(Number(u?.errorCount ?? 0)), undoneByUserId: null, lastError: 'Undo stopped unexpectedly. Nothing was deleted; try again.', version: { increment: 1 } },
          });
        }
      } else if (job.op === 'run' && (b.status === 'RUNNING' || b.status === 'QUEUED')) {
        await tx.importBatch.update({ where: { id: job.batchId }, data: { status: 'FAILED', lastError: IMPORT_FAILED_MESSAGE, version: { increment: 1 } } });
      }
    });
  }

  // ---------- Chunks ----------

  private async chunk(batch: BatchRecord, now: Date): Promise<'more' | 'done' | 'busy' | 'stopped'> {
    return this.db(batch.shopId, batch.createdByUserId).tx(async (tx) => {
      const [lock] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`import-batch:${batch.id}`}, 0)) AS "ok"`;
      if (!lock?.ok) return 'busy';
      const current = await tx.importBatch.findFirst({ where: { id: batch.id }, select: { status: true } });
      if (current?.status !== 'RUNNING') return 'stopped';
      const rows = await tx.$queryRaw<RowRecord[]>`
        SELECT "id", "rowKey", "rowNumber", "position", "outcome", "payload", "messages" FROM "import_batch_rows"
         WHERE "shopId" = app_current_shop_id() AND "batchId" = ${batch.id} AND "appliedAt" IS NULL
         ORDER BY "position" LIMIT ${IMPORT_CHUNK_ROWS}::int`;
      if (!rows.length) return 'done';
      const shop = await loadShopInfo(tx);
      if (batch.kind === 'CUSTOMERS') await this.applyCustomers(tx, batch, shop, rows, now);
      else await this.applyTickets(tx, batch, shop, rows, now);
      return rows.length < IMPORT_CHUNK_ROWS ? 'done' : 'more';
    }, CHUNK_TX);
  }

  private async finishRow(tx: ScopedTx, row: RowRecord, outcome: string, entityIds: EntityIds | null, messages: ImportMessage[], now: Date) {
    await tx.importBatchRow.update({
      where: { id: row.id },
      data: { outcome, entityIds: entityIds ? (entityIds as Prisma.InputJsonValue) : Prisma.DbNull, messages: messages as unknown as Prisma.InputJsonValue, appliedAt: now, payload: Prisma.DbNull },
    });
  }

  private async insertCustomer(tx: ScopedTx, batch: BatchRecord, c: CustomerPayload, now: Date, messages: ImportMessage[]): Promise<string> {
    let externalId = c.externalId;
    if (externalId) {
      const [taken] = await matchCustomers(tx, [{ externalId, phones: [], email: null }]);
      if (taken) {
        messages.push(warn('external_id', 'EXTERNAL_ID_TAKEN', 'This customer ID is already used by another customer: left empty'));
        externalId = null;
      }
    }
    const at = c.consent ? (c.consent.at ? new Date(c.consent.at) : now) : null;
    const consentCols = c.consent ? Object.fromEntries(c.consent.channels.map((ch) => [CONSENT_COLUMN[ch], at])) : {};
    const created = await tx.customer.create({
      data: {
        shopId: batch.shopId,
        kind: c.kind,
        firstName: c.firstName,
        lastName: c.lastName,
        businessName: c.businessName,
        businessContactName: c.businessContactName,
        displayName: c.displayName,
        email: c.email,
        addressLine1: c.addressLine1,
        addressLine2: c.addressLine2,
        city: c.city,
        region: c.region,
        postcode: c.postcode,
        notes: c.notes,
        externalId,
        importBatchId: batch.id,
        createdByUserId: batch.createdByUserId,
        createdAt: now,
        ...consentCols,
      },
      select: { id: true },
    });
    if (c.phones.length) {
      await tx.customerPhone.createMany({
        data: c.phones.map((e164, i) => ({ shopId: batch.shopId, customerId: created.id, e164, digits: e164.slice(1), label: 'MOBILE' as const, isPrimary: i === 0, isWhatsapp: false, position: i })),
      });
    }
    if (c.consent?.channels.length) {
      // G18: provenance "Imported from previous system" with the file's date (or the import time).
      await tx.customerConsentEvent.createMany({
        data: c.consent.channels.map((channel) => ({
          shopId: batch.shopId,
          customerId: created.id,
          channel,
          purpose: 'MARKETING' as const,
          state: 'GRANTED' as const,
          source: IMPORTED_CONSENT_SOURCE,
          note: 'Imported from previous system',
          recordedByUserId: batch.createdByUserId,
          createdAt: at!,
        })),
      });
    }
    return created.id;
  }

  private async insertDevice(tx: ScopedTx, batch: BatchRecord, customerId: string, d: DevicePayload, now: Date): Promise<string> {
    const created = await tx.device.create({
      data: {
        shopId: batch.shopId,
        customerId,
        type: d.type,
        brand: d.brand,
        model: d.model,
        colour: d.colour,
        imei: d.imei,
        serial: d.serial,
        notes: d.notes,
        importBatchId: batch.id,
        createdByUserId: batch.createdByUserId,
        createdAt: now,
        updatedAt: now,
      },
      select: { id: true },
    });
    return created.id;
  }

  /** An existing, not archived device of the customer: same IMEI or serial, or (without either) same brand + model. */
  private async findDevice(tx: ScopedTx, customerId: string, d: DevicePayload, byModel: boolean): Promise<string | null> {
    const or: Prisma.DeviceWhereInput[] = [];
    if (d.imei) or.push({ imei: d.imei });
    if (d.serial) or.push({ serial: d.serial });
    if (!or.length && byModel) or.push({ brand: { equals: d.brand, mode: 'insensitive' }, model: { equals: d.model, mode: 'insensitive' } });
    if (!or.length) return null;
    const found = await tx.device.findFirst({ where: { customerId, archivedAt: null, OR: or }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], select: { id: true } });
    return found?.id ?? null;
  }

  private async applyCustomers(tx: ScopedTx, batch: BatchRecord, shop: ShopInfo, rows: RowRecord[], now: Date): Promise<void> {
    const payloads = rows.map((r) => r.payload as CustomerRowPayload | null);
    // Heads: match again (a customer may have been added since the dry run). Merge rows: their head's customer.
    const headIdx = payloads.map((p, i) => (p && p.customer ? i : -1)).filter((i) => i >= 0);
    const matched = await matchCustomers(tx, headIdx.map((i) => payloads[i]!.ident));
    const matchOf = new Map(headIdx.map((i, k) => [i, matched[k] ?? null]));
    const mergeHeads = [...new Set(payloads.filter((p) => p && !p.customer).map((p) => `r${p!.headRow}`))];
    const priorHeads = mergeHeads.length
      ? await tx.importBatchRow.findMany({ where: { batchId: batch.id, rowKey: { in: mergeHeads }, appliedAt: { not: null } }, select: { rowKey: true, entityIds: true } })
      : [];
    const headCustomer = new Map<string, string | null>(priorHeads.map((h) => [h.rowKey, ((h.entityIds as EntityIds | null)?.customerId as string | undefined) ?? null]));
    // Level 3: every existing customer this chunk touches, sorted.
    await lockCustomers(tx, [...matched, ...headCustomer.values()]);
    const existing = await loadExistingCustomers(tx, matched.filter((x): x is string => !!x));

    for (const [i, row] of rows.entries()) {
      const p = payloads[i];
      const messages = Array.isArray(row.messages) ? [...(row.messages as ImportMessage[])] : [];
      if (!p) {
        await this.finishRow(tx, row, row.outcome, null, messages, now);
        continue;
      }
      let customerId: string | null;
      let outcome: string;
      let customerCreated = false;
      if (p.customer) {
        const exId = matchOf.get(i) ?? null;
        const ex = exId ? existing.get(exId) : undefined;
        if (ex) {
          customerId = ex.id;
          outcome = 'SKIP';
          if (batch.existingMode === 'FILL_EMPTY') {
            const [extOwner] = p.customer.externalId ? await matchCustomers(tx, [{ externalId: p.customer.externalId, phones: [], email: null }]) : [null];
            const fill = fillableFields(ex, p.customer, !!extOwner && extOwner !== ex.id);
            const { phones, ...fields } = fill;
            if (Object.keys(fields).length) await tx.customer.update({ where: { id: ex.id }, data: { ...fields, version: { increment: 1 } } });
            if (phones?.length) {
              await tx.customerPhone.createMany({
                data: phones.map((e164, k) => ({ shopId: batch.shopId, customerId: ex.id, e164, digits: e164.slice(1), label: 'MOBILE' as const, isPrimary: k === 0, isWhatsapp: false, position: k })),
                skipDuplicates: true,
              });
            }
            if (Object.keys(fill).length) {
              outcome = 'FILL';
              // Later rows of this chunk see the filled values.
              Object.assign(ex, fields, phones?.length ? { phoneCount: phones.length } : {});
            }
          }
        } else {
          customerId = await this.insertCustomer(tx, batch, p.customer, now, messages);
          customerCreated = true;
          outcome = 'CREATE';
        }
        headCustomer.set(row.rowKey, customerId);
      } else {
        customerId = headCustomer.get(`r${p.headRow}`) ?? null;
        outcome = 'MERGE';
        if (!customerId) {
          messages.push(fail(null, 'HEAD_FAILED', `Row ${p.headRow} (the first row of this customer) was not imported`));
          await this.finishRow(tx, row, 'ERROR', null, messages, now);
          continue;
        }
      }
      let deviceId: string | null = null;
      let deviceCreated = false;
      if (p.device) {
        const dup = await this.findDevice(tx, customerId, p.device, false);
        if (dup) {
          if (!messages.some((m) => m.code === 'DEVICE_EXISTS')) messages.push(warn(null, 'DEVICE_EXISTS', 'This device is already on the customer: not added again'));
          deviceId = dup;
        } else {
          deviceId = await this.insertDevice(tx, batch, customerId, p.device, now);
          deviceCreated = true;
          if (outcome === 'SKIP') outcome = 'ADD_DEVICE';
        }
      }
      await this.finishRow(tx, row, outcome, { customerId, customerCreated, deviceId, deviceCreated }, messages, now);
    }
    void shop;
  }

  private async applyTickets(tx: ScopedTx, batch: BatchRecord, shop: ShopInfo, rows: RowRecord[], now: Date): Promise<void> {
    const payloads = rows.map((r) => r.payload as TicketRowPayload | null);
    // Pre-reads (no locks): already imported refs, customers, devices, statuses, assignees.
    const refs = [...new Set(payloads.filter((p): p is TicketRowPayload => !!p).map((p) => p.externalRef.toLowerCase()))];
    const done = refs.length
      ? await tx.$queryRaw<{ k: string; id: string; number: number }[]>`
          SELECT lower("externalRef") AS "k", "id", "number" FROM "tickets" WHERE "shopId" = app_current_shop_id() AND lower("externalRef") = ANY(${refs}::text[])`
      : [];
    const doneBy = new Map(done.map((d) => [d.k, d]));
    const matched = await matchCustomers(tx, payloads.map((p) => p?.ident ?? { externalId: null, phones: [], email: null }));
    const deviceOf: (string | null)[] = [];
    for (const [i, p] of payloads.entries()) deviceOf.push(p && matched[i] ? await this.findDevice(tx, matched[i]!, p.device, true) : null);
    const statusIds = [...new Set(payloads.filter((p): p is TicketRowPayload => !!p).map((p) => p.statusId))];
    const assignees = [...new Set(payloads.map((p) => p?.assigneeUserId).filter((x): x is string => !!x))];
    // S3: rows reusing the customer of an earlier row (customerHeadRow). Heads applied in an earlier chunk: their customer.
    const chunkKeys = new Set(rows.map((r) => r.rowKey));
    const priorHeadKeys = [...new Set(payloads.map((p) => (p?.customerHeadRow ? `r${p.customerHeadRow}` : null)).filter((k): k is string => !!k && !chunkKeys.has(k)))];
    const priorHeads = priorHeadKeys.length
      ? await tx.importBatchRow.findMany({ where: { batchId: batch.id, rowKey: { in: priorHeadKeys }, appliedAt: { not: null } }, select: { rowKey: true, entityIds: true } })
      : [];
    const headCustomer = new Map<string, string>();
    for (const h of priorHeads) {
      const id = (h.entityIds as EntityIds | null)?.customerId;
      if (id) headCustomer.set(h.rowKey, id);
    }

    // Locks: statuses (share) → customers → devices; then re-read under them.
    await lockStatuses(tx, statusIds, 'share');
    await lockCustomers(tx, [...matched, ...headCustomer.values()]);
    await lockDevices(tx, deviceOf);
    const statuses = new Map((await tx.ticketStatus.findMany({ where: { id: { in: statusIds } } })).map((s) => [s.id, s]));
    const liveCustomers = new Set(
      (
        await tx.customer.findMany({
          where: { id: { in: [...matched.filter((x): x is string => !!x), ...headCustomer.values()] }, erasedAt: null },
          select: { id: true },
        })
      ).map((c) => c.id),
    );
    for (const [k, id] of headCustomer) if (!liveCustomers.has(id)) headCustomer.delete(k);
    const liveDevices = new Map(
      (await tx.device.findMany({ where: { id: { in: deviceOf.filter((x): x is string => !!x) }, archivedAt: null }, select: { id: true, customerId: true } })).map((d) => [d.id, d.customerId]),
    );
    const activeMembers = new Set(
      (await tx.membership.findMany({ where: { userId: { in: assignees }, status: 'ACTIVE' }, select: { userId: true } })).map((m) => m.userId),
    );

    type Plan = { row: RowRecord; p: TicketRowPayload; customerId: string | null; deviceId: string | null; messages: ImportMessage[] };
    const plans: Plan[] = [];
    const seenRefs = new Set<string>();
    for (const [i, row] of rows.entries()) {
      const p = payloads[i];
      const messages = Array.isArray(row.messages) ? [...(row.messages as ImportMessage[])] : [];
      if (!p) {
        await this.finishRow(tx, row, row.outcome, null, messages, now);
        continue;
      }
      const ref = p.externalRef.toLowerCase();
      const prior = doneBy.get(ref);
      if (prior || seenRefs.has(ref)) {
        if (prior) messages.push(warn('external_ref', 'ALREADY_IMPORTED', `Already imported (${formatTicketNumber(shop.prefix, Number(prior.number))})`));
        await this.finishRow(tx, row, 'SKIP', prior ? { ticketId: prior.id, number: Number(prior.number) } : null, messages, now);
        continue;
      }
      seenRefs.add(ref);
      const status = statuses.get(p.statusId);
      if (!status || status.category === 'CLOSED') {
        messages.push(fail('status', 'STATUS_UNAVAILABLE', 'The mapped status can no longer be used'));
        await this.finishRow(tx, row, 'ERROR', null, messages, now);
        continue;
      }
      const customerId = matched[i] && liveCustomers.has(matched[i]!) ? matched[i]! : null;
      const d = deviceOf[i];
      const deviceId = d && customerId && liveDevices.get(d) === customerId ? d : null;
      if (p.assigneeUserId && !activeMembers.has(p.assigneeUserId)) {
        messages.push(warn('assigned_to_email', 'ASSIGNEE_INACTIVE', 'This team member is no longer active: left unassigned'));
        p.assigneeUserId = null;
      }
      plans.push({ row, p, customerId, deviceId, messages });
    }
    if (!plans.length) return;

    // Level 6: the chunk's numbers in one statement (gapless; check-in waits at most one chunk).
    const [counter] = await tx.$queryRaw<{ first: number }[]>`
      UPDATE "shop_ticket_settings" SET "nextNumber" = "nextNumber" + ${plans.length}::int, "updatedAt" = CURRENT_TIMESTAMP
       WHERE "shopId" = app_current_shop_id() RETURNING "nextNumber" - ${plans.length}::int AS "first"`;
    if (!counter) throw new Error('Shop has no ticket settings');
    let number = Number(counter.first);

    const rates = await tx.taxRate.findMany();
    const touched = new Set<string>();
    const creator = { userId: batch.createdByUserId, shopId: batch.shopId, name: '', email: '', role: 'OWNER' } as Actor;
    // S3: customers created in this chunk by identity key (customer ID, phone, email): a later row naming the same
    // customer reuses it even without `customerHeadRow` (batches committed before the fix, or a head that failed).
    const createdByKey = new Map<string, string>();
    for (const plan of plans) {
      const { p, messages } = plan;
      let customerId = plan.customerId;
      let customerCreated = false;
      if (!customerId && p.customerHeadRow) customerId = headCustomer.get(`r${p.customerHeadRow}`) ?? null;
      if (!customerId) customerId = identKeys(p.ident).map((k) => createdByKey.get(k)).find((x): x is string => !!x) ?? null;
      if (!customerId) {
        customerId = await this.insertCustomer(tx, batch, p.customer, now, messages);
        customerCreated = true;
        for (const k of identKeys(p.ident)) if (!createdByKey.has(k)) createdByKey.set(k, customerId);
      }
      headCustomer.set(plan.row.rowKey, customerId);
      let deviceId = plan.deviceId;
      let deviceCreated = false;
      if (!deviceId) {
        deviceId = customerCreated ? null : await this.findDevice(tx, customerId, p.device, true);
        if (!deviceId) {
          deviceId = await this.insertDevice(tx, batch, customerId, p.device, now);
          deviceCreated = true;
        }
      }
      const status = statuses.get(p.statusId)!;
      const due = p.due ? dueAtFor(p.due.date, p.due.time, shop.hours, shop.timezone) : computeDefaultDueAt(now, shop.turnaroundDays, shop.hours, shop.timezone);
      const ticket = await tx.ticket.create({
        data: {
          shopId: batch.shopId,
          number,
          statusId: status.id,
          statusCategory: status.category,
          statusChangedAt: now,
          priority: p.priority,
          customerId,
          deviceId,
          assigneeUserId: p.assigneeUserId,
          description: p.problem,
          conditionNotes: p.conditionNotes,
          accessoriesOther: p.accessories,
          currency: shop.currency,
          dueAt: new Date(due.dueAt),
          dueHasTime: due.dueHasTime,
          createdByUserId: batch.createdByUserId,
          createdAt: now,
          importBatchId: batch.id,
          externalRef: p.externalRef,
          originalCheckedInAt: p.checkedInAt ? new Date(p.checkedInAt) : null,
          importedDepositMinor: p.depositMinor,
        },
      });
      number++;
      if (p.accessories) await tx.ticketAccessory.create({ data: { shopId: batch.shopId, ticketId: ticket.id, code: 'OTHER' } });
      if (p.estimateMinor) {
        // IM4.7: one custom service line at the estimate, default services tax; no stock.
        const ctx: LineContext = { shopId: batch.shopId, actor: creator, ticket, rates, now };
        const rate = rateFor(ctx, 'SERVICES');
        const amounts = compute(ctx, { quantity: 1, unitPriceMinor: p.estimateMinor, taxClass: 'SERVICES', rateMilliPct: rate.rateMilliPct });
        await tx.ticketItem.create({
          data: {
            shopId: batch.shopId,
            ticketId: ticket.id,
            position: 0,
            kind: 'CUSTOM',
            serviceId: null,
            productId: null,
            parentItemId: null,
            chargeMode: null,
            description: IMPORTED_ESTIMATE_LINE_DESCRIPTION,
            quantity: 1,
            listUnitPriceMinor: null,
            unitPriceMinor: p.estimateMinor,
            taxClass: 'SERVICES',
            taxRateId: rate.taxRateId,
            taxRateName: rate.taxRateName,
            warrantyDays: null,
            stockState: 'NOT_TRACKED',
            stockedQuantity: 0,
            unitCostMinor: null,
            createdByUserId: batch.createdByUserId,
            importBatchId: batch.id,
            ...amountsData(amounts),
          },
        });
        await finishLineWrite(tx, ticket, false);
      }
      if (p.depositMinor) {
        await tx.ticketNote.create({
          data: {
            shopId: batch.shopId,
            ticketId: ticket.id,
            authorUserId: batch.createdByUserId,
            visibility: 'INTERNAL',
            body: `Deposit paid in previous system: ${formatMoney(p.depositMinor, shop.currency)}. Take it at checkout with “${PAID_BEFORE_REPAIROS_LABEL}”.`,
            importBatchId: batch.id,
            createdAt: now,
          },
        });
      }
      if (p.internalNote) {
        await tx.ticketNote.create({
          data: { shopId: batch.shopId, ticketId: ticket.id, authorUserId: batch.createdByUserId, visibility: 'INTERNAL', body: p.internalNote, importBatchId: batch.id, createdAt: now },
        });
      }
      await tx.ticketEvent.create({
        data: {
          shopId: batch.shopId,
          ticketId: ticket.id,
          actorUserId: batch.createdByUserId,
          type: 'imported',
          data: { externalRef: p.externalRef, originalCheckedInAt: p.checkedInAt, importBatchId: batch.id },
          createdAt: now,
        },
      });
      touched.add(customerId);
      await this.finishRow(tx, plan.row, customerCreated ? 'CREATE_WITH_CUSTOMER' : 'CREATE', { customerId, customerCreated, deviceId, deviceCreated, ticketId: ticket.id, number: ticket.number }, messages, now);
    }
    await refreshCustomerCounters(tx, touched);
  }

  /**
   * IM4.8: the "Paid before RepairOS" Other method, created once (switched on) before a ticket batch runs; an
   * owner-made method with the same name is adopted. Own short transaction (lock 6c). No free slot (8 methods): a
   * warning in the log; deposits are still noted on the tickets.
   */
  private async ensurePaidBeforeMethod(batch: BatchRecord): Promise<void> {
    const deposits = await this.db(batch.shopId).client.importBatchRow.count({
      where: { batchId: batch.id, appliedAt: null, payload: { path: ['depositMinor'], gt: 0 } },
    });
    if (!deposits) return;
    await this.db(batch.shopId, batch.createdByUserId).tx(async (tx) => {
      await lockSalesSettings(tx);
      const row = await tx.shopSalesSettings.findFirst();
      if (!row) return;
      const methods = storedMethods(row);
      if (methods.some((m) => m.systemKey === PAID_BEFORE_REPAIROS_METHOD_KEY)) return;
      const same = methods.find((m) => m.label.trim().toLowerCase() === PAID_BEFORE_REPAIROS_LABEL.toLowerCase());
      let next: StoredMethod[];
      if (same) next = methods.map((m) => (m === same ? { ...m, systemKey: PAID_BEFORE_REPAIROS_METHOD_KEY } : m));
      else if (methods.length >= MAX_OTHER_PAYMENT_METHODS) {
        this.logger.warn(`import ${batch.id}: no free payment method slot for ${PAID_BEFORE_REPAIROS_LABEL}`);
        return;
      } else {
        const id = methods.some((m) => m.id === PAID_BEFORE_REPAIROS_METHOD_ID) ? `${PAID_BEFORE_REPAIROS_METHOD_ID}_${Date.now()}` : PAID_BEFORE_REPAIROS_METHOD_ID;
        next = [...methods, { id, label: PAID_BEFORE_REPAIROS_LABEL, active: true, systemKey: PAID_BEFORE_REPAIROS_METHOD_KEY }];
      }
      await tx.shopSalesSettings.update({ where: { id: row.id }, data: { otherPaymentMethods: next as unknown as Prisma.InputJsonValue, version: { increment: 1 } } });
      await writeAudit(tx, {
        shopId: batch.shopId,
        actorUserId: batch.createdByUserId,
        action: 'shop.sales_settings_updated',
        entityId: batch.shopId,
        before: { otherPaymentMethodCount: methods.length },
        after: { changed: ['otherPaymentMethods'], otherPaymentMethodCount: next.length, importBatchId: batch.id },
      });
    });
  }

  // ---------- Progress and completion ----------

  /** Recounts the batch from its rows (own short transaction, batch row locked). True when it just completed. */
  async progress(batch: Pick<BatchRecord, 'id' | 'shopId'>, now: Date): Promise<boolean> {
    const done = await this.db(batch.shopId).tx(async (tx) => {
      const [b] = await tx.$queryRaw<(BatchRecord & { completedAt: Date | null })[]>`
        SELECT "id", "shopId", "kind", "status", "createdByUserId", "fileName", "rowCount" FROM "import_batches"
         WHERE "id" = ${batch.id} AND "shopId" = app_current_shop_id() FOR UPDATE`;
      if (!b) return null;
      const [a] = await tx.$queryRaw<
        { applied: number; pending: number; created: number; withCustomer: number; filled: number; skipped: number; errors: number; merged: number; warnings: number; devices: number; customers: number; numFrom: number | null; numTo: number | null }[]
      >`
        SELECT count(*) FILTER (WHERE "appliedAt" IS NOT NULL)::int AS "applied",
               count(*) FILTER (WHERE "appliedAt" IS NULL)::int AS "pending",
               count(*) FILTER (WHERE "appliedAt" IS NOT NULL AND "outcome" IN ('CREATE', 'CREATE_WITH_CUSTOMER'))::int AS "created",
               count(*) FILTER (WHERE "appliedAt" IS NOT NULL AND "outcome" = 'CREATE_WITH_CUSTOMER')::int AS "withCustomer",
               count(*) FILTER (WHERE "appliedAt" IS NOT NULL AND "outcome" = 'FILL')::int AS "filled",
               count(*) FILTER (WHERE "appliedAt" IS NOT NULL AND "outcome" = 'SKIP')::int AS "skipped",
               count(*) FILTER (WHERE "appliedAt" IS NOT NULL AND "outcome" = 'ERROR')::int AS "errors",
               count(*) FILTER (WHERE "appliedAt" IS NOT NULL AND "outcome" = 'MERGE')::int AS "merged",
               count(*) FILTER (WHERE "appliedAt" IS NOT NULL AND jsonb_path_exists("messages", '$[*] ? (@.level == "warning")'))::int AS "warnings",
               count(*) FILTER (WHERE ("entityIds"->>'deviceCreated')::boolean)::int AS "devices",
               count(*) FILTER (WHERE ("entityIds"->>'customerCreated')::boolean)::int AS "customers",
               min(("entityIds"->>'number')::int) FILTER (WHERE "outcome" IN ('CREATE', 'CREATE_WITH_CUSTOMER')) AS "numFrom",
               max(("entityIds"->>'number')::int) FILTER (WHERE "outcome" IN ('CREATE', 'CREATE_WITH_CUSTOMER')) AS "numTo"
          FROM "import_batch_rows" WHERE "shopId" = app_current_shop_id() AND "batchId" = ${batch.id}`;
      if (!a) return null;
      const n = (x: unknown) => Number(x ?? 0);
      const finished = b.status === 'RUNNING' && n(a.pending) === 0;
      const status = finished ? (n(a.errors) > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED') : b.status;
      await tx.importBatch.update({
        where: { id: b.id },
        data: {
          progressRows: Math.min(n(a.applied), b.rowCount),
          createdCount: b.kind === 'CUSTOMERS' ? n(a.customers) : n(a.created),
          updatedCount: n(a.filled),
          skippedCount: n(a.skipped),
          errorCount: n(a.errors),
          mergedCount: n(a.merged),
          warningCount: n(a.warnings),
          devicesCreatedCount: n(a.devices),
          customersCreatedCount: n(a.customers),
          ticketNumberFrom: a.numFrom === null ? null : n(a.numFrom),
          ticketNumberTo: a.numTo === null ? null : n(a.numTo),
          ...(finished ? { status, completedAt: now, lastError: null } : {}),
          version: { increment: 1 },
        },
      });
      if (!finished) return null;
      const kind = b.kind === 'CUSTOMERS' ? 'customers.imported' : 'tickets.imported';
      await writeAudit(tx, {
        shopId: b.shopId,
        actorUserId: b.createdByUserId,
        action: kind,
        entityId: b.shopId,
        after:
          b.kind === 'CUSTOMERS'
            ? { batchId: b.id, rowCount: b.rowCount, created: n(a.customers), devices: n(a.devices), filled: n(a.filled), skipped: n(a.skipped), merged: n(a.merged), errors: n(a.errors) }
            : {
                batchId: b.id,
                rowCount: b.rowCount,
                created: n(a.created),
                customersCreated: n(a.customers),
                skipped: n(a.skipped),
                errors: n(a.errors),
                numberFrom: a.numFrom === null ? null : n(a.numFrom),
                numberTo: a.numTo === null ? null : n(a.numTo),
              },
      });
      return { ...b, created: b.kind === 'CUSTOMERS' ? n(a.customers) : n(a.created), errors: n(a.errors), devices: n(a.devices) };
    });
    if (!done) return false;
    await this.sendFinishedEmail(done).catch((err: unknown) => this.logger.warn(`import ${done.id}: finished email not queued: ${err instanceof Error ? err.message : String(err)}`));
    return true;
  }

  /** U21: "Your import is done" to the person who started it (counts only; no customer data). */
  private async sendFinishedEmail(b: BatchRecord & { created: number; errors: number; devices: number }): Promise<void> {
    const member = await this.db(b.shopId).client.membership.findFirst({
      where: { userId: b.createdByUserId, status: 'ACTIVE' },
      select: { user: { select: { email: true, name: true } }, shop: { select: { name: true } } },
    });
    if (!member) return;
    const what = b.kind === 'CUSTOMERS' ? (b.created === 1 ? 'customer' : 'customers') : b.created === 1 ? 'open repair' : 'open repairs';
    const subject = `Your import is done: ${b.created.toLocaleString('en-US')} ${what}`;
    const url = `${this.config.appUrl}/settings/imports/${b.id}`;
    const lines = [
      `${b.created.toLocaleString('en-US')} ${what} imported${b.kind === 'CUSTOMERS' && b.devices ? `, ${b.devices.toLocaleString('en-US')} devices added` : ''}.`,
      b.errors ? `${b.errors.toLocaleString('en-US')} rows had errors and were not imported. Download them from the import page.` : 'Every row was imported.',
      'You can undo this import for 7 days from Settings → Imports.',
    ];
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#1d2433;">
<p>Hi ${escapeHtml(member.user.name)},</p>
<p>The import of <strong>${escapeHtml(b.fileName)}</strong> into ${escapeHtml(member.shop.name)} has finished.</p>
${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('\n')}
<p><a href="${escapeHtml(url)}">View the import</a></p>
</body></html>`;
    const text = [`Hi ${member.user.name},`, '', `The import of ${b.fileName} into ${member.shop.name} has finished.`, ...lines, '', `View the import: ${url}`].join('\n');
    await digestEnqueue(this.config, this.transport, this.email)({ to: member.user.email, subject, html, text }, { shopId: b.shopId, dedupeKey: `import-done-${b.id}` });
  }

  // ---------- Undo ----------

  /**
   * G17 / review S5: undo in steps, each its own transaction, until done or the time budget (then it re-queues
   * itself, like the run). Every step locks the batch row first (FOR UPDATE: a cancel or a second delivery waits).
   *  1. Start (`undoStartedAt` null): blockers are checked again.
   *     - TICKETS batches (≤ 2,000 rows, so bounded): everything in this one transaction, all-or-nothing as before:
   *       customers → tickets → devices of the batch locked (levels 3–5) → ticket counter (6) → blockers → hard
   *       deletes (tickets cascade to their notes, lines, events) → counter reset → UNDONE + audit.
   *     - CUSTOMERS batches (≤ 20,000 customers): blockers pass → `undoStartedAt` is set; nothing deleted yet.
   *     Blocked now → the batch returns to its completed status with the reason.
   *  2. Chunks (CUSTOMERS): up to IMPORT_UNDO_CHUNK customers of the batch (with their devices), then the batch's
   *     devices added to existing customers, are locked and deleted, re-checking "used" under the locks: anything used
   *     while the undo runs is kept, not deleted (counted in the audit and `lastError`).
   *  3. Nothing left to delete → UNDONE + `import.undone` audit.
   */
  private async undo(job: ImportJob, clock: () => Date, started: number, budget: number): Promise<'done' | 'stopped' | 'requeued'> {
    for (;;) {
      const r = await this.undoStep(job, clock());
      if (r !== 'more') return r;
      if (Date.now() - started > budget) {
        await this.transport.sendImport(job);
        return 'requeued';
      }
    }
  }

  private async undoStep(job: ImportJob, now: Date): Promise<'done' | 'stopped' | 'more'> {
    return this.db(job.shopId).tx(async (tx) => {
      const [b] = await tx.$queryRaw<(BatchRecord & { completedAt: Date | null; errorCount: number; undoStartedAt: Date | null; customersCreatedCount: number; devicesCreatedCount: number })[]>`
        SELECT "id", "shopId", "kind", "status", "createdByUserId", "fileName", "rowCount", "ticketNumberFrom", "ticketNumberTo",
               "completedAt", "errorCount", "undoneByUserId", "undoStartedAt", "customersCreatedCount", "devicesCreatedCount"
          FROM "import_batches" WHERE "id" = ${job.batchId} AND "shopId" = app_current_shop_id() FOR UPDATE`;
      if (!b || b.status !== 'UNDOING') return 'stopped' as const;
      if (b.kind === 'TICKETS') return this.undoTickets(tx, b, now);
      if (!b.undoStartedAt) {
        const shop = await loadShopInfo(tx);
        const blockers = await usedBlockers(tx, { ...b, completedAt: b.completedAt }, shop.prefix);
        if (blockers.length) {
          await this.undoBlocked(tx, b, blockers);
          return 'stopped' as const;
        }
        await tx.importBatch.update({ where: { id: b.id }, data: { undoStartedAt: now, lastError: null } });
        return 'more' as const;
      }
      // Customers of the batch that are still unused (with their batch devices), in id order.
      const candidates = await tx.$queryRaw<{ id: string }[]>`
        SELECT c."id" FROM "customers" c
         WHERE c."shopId" = app_current_shop_id() AND c."importBatchId" = ${b.id}
           AND NOT ${customerUsedSql(b.id)}
           AND NOT EXISTS (SELECT 1 FROM "devices" d WHERE d."shopId" = c."shopId" AND d."customerId" = c."id" AND d."importBatchId" = ${b.id} AND ${deviceUsedSql(b.id)})
         ORDER BY c."id" COLLATE "C" LIMIT ${IMPORT_UNDO_CHUNK}::int`;
      if (candidates.length) {
        const ids = candidates.map((c) => c.id);
        await lockCustomers(tx, ids);
        const devices = (await tx.device.findMany({ where: { customerId: { in: ids }, importBatchId: b.id }, select: { id: true } })).map((d) => d.id);
        await lockDevices(tx, devices);
        // Again under the locks (READ COMMITTED: this statement sees what committed before the locks were granted).
        const unused = (
          await tx.$queryRaw<{ id: string }[]>`
            SELECT c."id" FROM "customers" c
             WHERE c."shopId" = app_current_shop_id() AND c."id" = ANY(${ids}::text[]) AND c."importBatchId" = ${b.id}
               AND NOT ${customerUsedSql(b.id)}
               AND NOT EXISTS (SELECT 1 FROM "devices" d WHERE d."shopId" = c."shopId" AND d."customerId" = c."id" AND d."importBatchId" = ${b.id} AND ${deviceUsedSql(b.id)})`
        ).map((c) => c.id);
        if (unused.length) {
          await tx.device.deleteMany({ where: { customerId: { in: unused }, importBatchId: b.id } });
          await tx.customer.deleteMany({ where: { id: { in: unused }, importBatchId: b.id } });
        }
        await tx.importBatch.update({ where: { id: b.id }, data: { updatedAt: now } });
        return 'more' as const;
      }
      // Devices the batch added to customers it did not create.
      const devices = await tx.$queryRaw<{ id: string }[]>`
        SELECT d."id" FROM "devices" d
         WHERE d."shopId" = app_current_shop_id() AND d."importBatchId" = ${b.id} AND NOT ${deviceUsedSql(b.id)}
           AND NOT EXISTS (SELECT 1 FROM "customers" c WHERE c."shopId" = d."shopId" AND c."id" = d."customerId" AND c."importBatchId" = ${b.id})
         ORDER BY d."id" COLLATE "C" LIMIT ${IMPORT_UNDO_CHUNK}::int`;
      if (devices.length) {
        const ids = devices.map((d) => d.id);
        await lockDevices(tx, ids);
        const unused = (
          await tx.$queryRaw<{ id: string }[]>`
            SELECT d."id" FROM "devices" d
             WHERE d."shopId" = app_current_shop_id() AND d."id" = ANY(${ids}::text[]) AND d."importBatchId" = ${b.id} AND NOT ${deviceUsedSql(b.id)}`
        ).map((d) => d.id);
        if (unused.length) await tx.device.deleteMany({ where: { id: { in: unused }, importBatchId: b.id } });
        await tx.importBatch.update({ where: { id: b.id }, data: { updatedAt: now } });
        return 'more' as const;
      }
      // Done: whatever still carries the batch id was used during the undo and is kept.
      const [kept] = await tx.$queryRaw<{ customers: number; devices: number }[]>`
        SELECT (SELECT count(*)::int FROM "customers" WHERE "shopId" = app_current_shop_id() AND "importBatchId" = ${b.id}) AS "customers",
               (SELECT count(*)::int FROM "devices" WHERE "shopId" = app_current_shop_id() AND "importBatchId" = ${b.id}) AS "devices"`;
      const keptCustomers = Number(kept?.customers ?? 0);
      const keptDevices = Number(kept?.devices ?? 0);
      const deleted = {
        tickets: 0,
        devices: Math.max(0, Number(b.devicesCreatedCount) - keptDevices),
        customers: Math.max(0, Number(b.customersCreatedCount) - keptCustomers),
      };
      await tx.importBatch.update({
        where: { id: b.id },
        data: { status: 'UNDONE', undoneAt: now, lastError: keptText(keptCustomers, keptDevices), version: { increment: 1 } },
      });
      await writeAudit(tx, {
        shopId: b.shopId,
        actorUserId: b.undoneByUserId ?? b.createdByUserId,
        action: 'import.undone',
        entityId: b.shopId,
        after: { batchId: b.id, kind: importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), ...deleted, counterResetTo: null, ...(keptCustomers || keptDevices ? { keptCustomers, keptDevices } : {}) },
      });
      return 'done' as const;
    }, CHUNK_TX);
  }

  private async undoBlocked(tx: ScopedTx, b: BatchRecord & { errorCount: number }, blockers: { text: string }[]): Promise<void> {
    await tx.importBatch.update({
      where: { id: b.id },
      data: { status: completedStatusOf(Number(b.errorCount)), undoneByUserId: null, lastError: `Undo was blocked: ${blockers.map((x) => x.text).join(' ')}`, version: { increment: 1 } },
    });
  }

  /** A ticket batch (≤ 2,000 tickets, customers and devices): one all-or-nothing transaction (the caller's). */
  private async undoTickets(tx: ScopedTx, b: BatchRecord & { completedAt: Date | null; errorCount: number }, now: Date): Promise<'done' | 'stopped'> {
    const shop = await loadShopInfo(tx);
    const customerIds = (await tx.customer.findMany({ where: { importBatchId: b.id }, select: { id: true } })).map((c) => c.id);
    const tickets = await tx.ticket.findMany({ where: { importBatchId: b.id }, select: { id: true, customerId: true } });
    const deviceIds = (await tx.device.findMany({ where: { importBatchId: b.id }, select: { id: true } })).map((d) => d.id);
    // Existing customers that got imported tickets: their counters are recomputed after the delete.
    const created = new Set(customerIds);
    const keptCustomers = [...new Set(tickets.map((t) => t.customerId))].filter((id) => !created.has(id));
    await lockCustomers(tx, [...customerIds, ...keptCustomers]);
    await lockTickets(tx, tickets.map((t) => t.id), 'update');
    await lockDevices(tx, deviceIds);
    const [counter] = await tx.$queryRaw<{ nextNumber: number }[]>`
      SELECT "nextNumber" FROM "shop_ticket_settings" WHERE "shopId" = app_current_shop_id() FOR NO KEY UPDATE`;
    const blockers = await usedBlockers(tx, { ...b, completedAt: b.completedAt }, shop.prefix);
    if (blockers.length) {
      await this.undoBlocked(tx, b, blockers);
      return 'stopped';
    }
    const deleted = { tickets: 0, devices: 0, customers: 0 };
    deleted.tickets = (await tx.ticket.deleteMany({ where: { importBatchId: b.id } })).count;
    deleted.devices = (await tx.device.deleteMany({ where: { importBatchId: b.id } })).count;
    deleted.customers = (await tx.customer.deleteMany({ where: { importBatchId: b.id } })).count;
    let counterResetTo: number | null = null;
    if (b.ticketNumberFrom !== null && b.ticketNumberTo !== null && counter && Number(counter.nextNumber) === b.ticketNumberTo + 1) {
      await tx.shopTicketSettings.updateMany({ data: { nextNumber: b.ticketNumberFrom } });
      counterResetTo = b.ticketNumberFrom;
    }
    if (keptCustomers.length) await refreshCustomerCounters(tx, keptCustomers);
    await tx.importBatch.update({ where: { id: b.id }, data: { status: 'UNDONE', undoneAt: now, undoStartedAt: now, lastError: null, version: { increment: 1 } } });
    await writeAudit(tx, {
      shopId: b.shopId,
      actorUserId: b.undoneByUserId ?? b.createdByUserId,
      action: 'import.undone',
      entityId: b.shopId,
      after: { batchId: b.id, kind: importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), ...deleted, counterResetTo },
    });
    return 'done';
  }
}

/** `lastError` of an undo that kept records used while it ran (null when everything was deleted). */
export function keptText(customers: number, devices: number): string | null {
  if (!customers && !devices) return null;
  const parts = [
    customers ? `${customers.toLocaleString('en-US')} ${customers === 1 ? 'customer' : 'customers'}` : null,
    devices ? `${devices.toLocaleString('en-US')} ${devices === 1 ? 'device' : 'devices'}` : null,
  ].filter(Boolean);
  return `Undone, except ${parts.join(' and ')} used while the undo ran: ${customers + devices === 1 ? 'it was' : 'they were'} kept.`;
}
