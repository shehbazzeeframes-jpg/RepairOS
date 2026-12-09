import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  ATTACHMENT_BATCH_WINDOW_SECONDS,
  type Attachment as AttachmentDto,
  type AttachmentListQuery,
  type AttachmentListResponse,
  canDeleteAttachment,
  CaptureSignatureFields,
  CHECK_IN_UPLOAD_WINDOW_MINUTES,
  type DeleteAttachmentInput,
  hasPermission,
  MAX_PHOTOS_PER_TICKET,
  PhotoUploadFields,
  SHOP_STORAGE_SOFT_CAP_BYTES,
  type SignatureContext,
  STAGED_UPLOAD_TTL_HOURS,
  type StagedUpload as StagedUploadDto,
  StagedUploadFields,
  type StorageUsage,
  type UpdateAttachmentInput,
  type UserRef,
} from '@repairos/contracts';
import type { Attachment, ScopedTx, StagedUpload } from '@repairos/db';
import { ticketPhotoKeys, buildTicketObjectKey } from '@repairos/storage';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { ApiException, apiError, forbidden, notFound, validationFailed } from '../common/errors';
import { ZodValidationPipe } from '../common/zod';
import { RedisService } from '../files/redis.service';
import { FileStorageService } from '../files/storage.service';
import { processPhoto, processSignature, type ProcessedFile } from '../files/upload';
import { PrismaService } from '../prisma/prisma.service';
import { lockTickets } from '../repair/locks';
import { userRefs } from '../repair/read';

export type DeleteAttachmentData = ReturnType<typeof import('@repairos/contracts').DeleteAttachmentInput.parse>;

const iso = (d: Date) => d.toISOString();

/** A file stored for a request, before its database row exists. */
interface StoredFile {
  storageKey: string;
  thumbKey: string | null;
  file: ProcessedFile;
}

/**
 * Photos, signatures and staged uploads (story §3, §5; R3: multipart through the API). Uploads are processed
 * (`processImage`: magic bytes, re-encode, metadata stripped) before anything is stored; files are stored before the
 * transaction that records them (guarded against orphans, see FileStorageService) and attachment rows are written
 * under the ticket row lock (photo limit, lock order level 4b).
 */
@Injectable()
export class AttachmentsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FileStorageService) private readonly storage: FileStorageService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private rateLimit(actor: Actor): Promise<void> {
    const l = this.storage.config.uploadRateLimit;
    return this.redis.rateLimit(`upload:${actor.userId}`, l.max, l.windowSeconds);
  }

  /** Stores processed files under keys guarded against orphans; failure → 503 (and best-effort delete). */
  private async store(actor: Actor, files: { key: string; file: ProcessedFile }[]): Promise<void> {
    await this.storage.guard(actor.shopId, actor.userId, files.map((f) => f.key));
    try {
      for (const f of files) await this.storage.put(actor.shopId, f.key, f.file.data, f.file.contentType);
    } catch (err) {
      await this.storage.deleteNow(files.map((f) => f.key));
      throw err;
    }
  }

  // ---------- DTOs ----------

  async dtos(tx: ScopedTx, actor: Actor, rows: Attachment[], now = new Date()): Promise<AttachmentDto[]> {
    const users = await userRefs(tx, rows.map((r) => r.uploadedByUserId));
    const termIds = [...new Set(rows.map((r) => r.termsVersionId).filter((x): x is string => !!x))];
    const terms = new Map((termIds.length ? await tx.termsVersion.findMany({ where: { id: { in: termIds } }, select: { id: true, number: true } }) : []).map((t) => [t.id, t.number]));
    const canEdit = hasPermission(actor.role, 'tickets.edit');
    const canDeleteAny = hasPermission(actor.role, 'customers.export_delete');
    return Promise.all(rows.map((r) => this.dto(actor, r, users, terms, { canEdit, canDeleteAny }, now)));
  }

  private async dto(
    actor: Actor,
    r: Attachment,
    users: Map<string, UserRef>,
    terms: Map<string, number>,
    perms: { canEdit: boolean; canDeleteAny: boolean },
    now: Date,
  ): Promise<AttachmentDto> {
    const decision = canDeleteAttachment({ kind: r.kind as AttachmentDto['kind'], uploadedByUserId: r.uploadedByUserId, createdAt: r.createdAt }, { userId: actor.userId, ...perms }, now);
    return {
      id: r.id,
      ticketId: r.ticketId,
      kind: r.kind as AttachmentDto['kind'],
      visibility: r.visibility,
      caption: r.caption,
      containsPersonalData: r.containsPersonalData,
      contentType: r.contentType as AttachmentDto['contentType'],
      width: r.width,
      height: r.height,
      byteSize: r.byteSize,
      thumb: r.thumbKey ? await this.storage.signedUrl(actor.shopId, r.thumbKey) : null,
      full: await this.storage.signedUrl(actor.shopId, r.storageKey),
      signature:
        r.kind === 'SIGNATURE'
          ? {
              context: r.signatureContext as SignatureContext,
              signerName: r.signerName,
              termsVersion: r.termsVersionId ? { id: r.termsVersionId, number: terms.get(r.termsVersionId) ?? 0 } : null,
            }
          : null,
      uploadedBy: r.uploadedByUserId ? (users.get(r.uploadedByUserId) ?? null) : null,
      createdAt: iso(r.createdAt),
      canDelete: decision.ok,
      deleteNeedsReason: decision.ok ? decision.needsReason : false,
    };
  }

  // ---------- Ticket photos ----------

  /** `tickets.edit`, or `tickets.create` on a ticket this user created within the last 30 minutes (check-in). */
  private canUploadTo(actor: Actor, t: { createdByUserId: string | null; createdAt: Date }, now: Date): boolean {
    if (hasPermission(actor.role, 'tickets.edit')) return true;
    return (
      hasPermission(actor.role, 'tickets.create') &&
      t.createdByUserId === actor.userId &&
      now.getTime() - t.createdAt.getTime() <= CHECK_IN_UPLOAD_WINDOW_MINUTES * 60_000
    );
  }

  async uploadPhoto(actor: Actor, ticketId: string, file: Buffer, rawFields: Record<string, string>, now = new Date()): Promise<AttachmentDto> {
    const fields = new ZodValidationPipe(PhotoUploadFields).transform(rawFields);
    // The ticket (tenant + permission) is checked before anything is processed or stored.
    const t = await this.db(actor).client.ticket.findFirst({ where: { id: ticketId }, select: { id: true, createdByUserId: true, createdAt: true } });
    if (!t) throw notFound();
    if (!this.canUploadTo(actor, t, now)) throw forbidden();
    await this.rateLimit(actor);
    const photo = await processPhoto(file, this.storage.maxUploadBytes);
    const keys = ticketPhotoKeys(actor.shopId, ticketId, 'jpg');
    await this.store(actor, [
      { key: keys.image, file: photo.image },
      { key: keys.thumbnail, file: photo.thumb },
    ]);
    try {
      return await this.db(actor).tx(async (tx) => {
        await lockTickets(tx, [ticketId], 'update');
        const row = await this.insertPhoto(tx, actor, ticketId, { storageKey: keys.image, thumbKey: keys.thumbnail, file: photo.image }, fields, now);
        return (await this.dtos(tx, actor, [row], now))[0]!;
      });
    } catch (err) {
      await this.storage.deleteNow([keys.image, keys.thumbnail]);
      throw err;
    }
  }

  /**
   * Inserts a photo row (caller holds the ticket lock): 20-photo limit, guard rows released, `attachment_added`
   * batched per uploader within 60 s.
   */
  async insertPhoto(
    tx: ScopedTx,
    actor: Actor,
    ticketId: string,
    stored: StoredFile,
    fields: { visibility: 'INTERNAL' | 'CUSTOMER'; caption: string | null; containsPersonalData: boolean },
    now: Date,
  ): Promise<Attachment> {
    const count = await tx.attachment.count({ where: { ticketId, kind: 'PHOTO', deletedAt: null } });
    if (count >= MAX_PHOTOS_PER_TICKET) throw apiError('ATTACHMENT_LIMIT_REACHED');
    const row = await tx.attachment.create({
      data: {
        shopId: actor.shopId,
        ticketId,
        kind: 'PHOTO',
        visibility: fields.visibility,
        caption: fields.caption,
        containsPersonalData: fields.containsPersonalData,
        storageKey: stored.storageKey,
        thumbKey: stored.thumbKey,
        contentType: stored.file.contentType,
        width: stored.file.width,
        height: stored.file.height,
        byteSize: stored.file.bytes,
        sha256: stored.file.sha256,
        uploadedByUserId: actor.userId,
        createdAt: now,
      },
    });
    await this.storage.release(tx, [stored.storageKey, stored.thumbKey].filter((k): k is string => !!k));
    const recent = await tx.ticketEvent.findFirst({
      where: { ticketId, type: 'attachment_added', actorUserId: actor.userId, createdAt: { gt: new Date(now.getTime() - ATTACHMENT_BATCH_WINDOW_SECONDS * 1000) } },
      select: { id: true },
    });
    if (!recent) {
      await tx.ticketEvent.create({ data: { shopId: actor.shopId, ticketId, actorUserId: actor.userId, type: 'attachment_added', data: { firstAttachmentId: row.id }, createdAt: now } });
    }
    return row;
  }

  async list(actor: Actor, ticketId: string, q: AttachmentListQuery, now = new Date()): Promise<AttachmentListResponse> {
    return this.db(actor).tx(async (tx) => {
      const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { id: true } });
      if (!t) throw notFound();
      const rows = await tx.attachment.findMany({
        where: { ticketId, deletedAt: null, kind: q.kind ? q.kind : { in: ['PHOTO', 'SIGNATURE'] }, ...(q.visibility ? { visibility: q.visibility } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const photoCount = await tx.attachment.count({ where: { ticketId, kind: 'PHOTO', deletedAt: null } });
      return { items: await this.dtos(tx, actor, rows, now), photoCount, photoLimit: MAX_PHOTOS_PER_TICKET };
    });
  }

  async update(actor: Actor, ticketId: string, id: string, input: UpdateAttachmentInput, now = new Date()): Promise<AttachmentDto> {
    return this.db(actor).tx(async (tx) => {
      await lockTickets(tx, [ticketId], 'update');
      const a = await tx.attachment.findFirst({ where: { id, ticketId, deletedAt: null } });
      if (!a) throw notFound();
      if (a.kind !== 'PHOTO') throw validationFailed([{ path: [], message: 'Signatures can’t be edited' }]);
      const updated = await tx.attachment.update({
        where: { id },
        data: {
          ...(input.visibility ? { visibility: input.visibility } : {}),
          ...(input.caption !== undefined ? { caption: input.caption || null } : {}),
          ...(input.containsPersonalData !== undefined ? { containsPersonalData: input.containsPersonalData } : {}),
        },
      });
      if (input.visibility && input.visibility !== a.visibility) {
        await tx.ticketEvent.create({
          data: { shopId: actor.shopId, ticketId, actorUserId: actor.userId, type: 'attachment_visibility_changed', data: { attachmentId: id, from: a.visibility, to: input.visibility } },
        });
      }
      return (await this.dtos(tx, actor, [updated], now))[0]!;
    });
  }

  /** B36 / PH3: own photo ≤ 10 min, else O/M with a reason; tombstone; files deleted after commit; audited. */
  async remove(actor: Actor, ticketId: string, id: string, input: DeleteAttachmentData, now = new Date()): Promise<void> {
    await this.db(actor).tx(async (tx) => {
      await lockTickets(tx, [ticketId], 'update');
      const a = await tx.attachment.findFirst({ where: { id, ticketId, deletedAt: null } });
      if (!a) throw notFound();
      const decision = canDeleteAttachment(
        { kind: a.kind as AttachmentDto['kind'], uploadedByUserId: a.uploadedByUserId, createdAt: a.createdAt },
        { userId: actor.userId, canEdit: hasPermission(actor.role, 'tickets.edit'), canDeleteAny: hasPermission(actor.role, 'customers.export_delete') },
        now,
      );
      if (!decision.ok) {
        if (decision.code === 'FORBIDDEN') throw forbidden();
        throw apiError(decision.code);
      }
      if (decision.needsReason && !input.reason) throw validationFailed([{ path: ['reason'], message: 'Choose a reason' }]);
      const reason = input.reason ?? 'MISTAKE';
      await tx.attachment.update({ where: { id }, data: { deletedAt: now, deletedByUserId: actor.userId, deleteReason: reason, deleteNote: input.note } });
      await this.storage.scheduleDelete(tx, actor.shopId, actor.userId, [a.storageKey, a.thumbKey]);
      await tx.ticketEvent.create({ data: { shopId: actor.shopId, ticketId, actorUserId: actor.userId, type: 'attachment_deleted', data: { attachmentId: id, kind: a.kind, reason } } });
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'attachment.deleted', entityId: id, after: { ticketId, kind: a.kind, reason } });
    });
  }

  // ---------- Signatures ----------

  /** POST /api/tickets/:id/signatures (SG1.5): an INTAKE signature after check-in. */
  async captureSignature(actor: Actor, ticketId: string, file: Buffer, rawFields: Record<string, string>, now = new Date()): Promise<AttachmentDto> {
    const fields = new ZodValidationPipe(CaptureSignatureFields).transform(rawFields);
    const db = this.db(actor);
    const t = await db.client.ticket.findFirst({ where: { id: ticketId }, select: { id: true } });
    if (!t) throw notFound();
    const terms = await db.client.termsVersion.findFirst({ where: { id: fields.termsVersionId } });
    if (!terms) throw notFound('Terms version not found');
    await this.rateLimit(actor);
    const sig = await processSignature(file);
    const key = buildTicketObjectKey(actor.shopId, ticketId, 'png');
    await this.store(actor, [{ key, file: sig }]);
    try {
      return await db.tx(async (tx) => {
        await lockTickets(tx, [ticketId], 'update');
        const exists = await tx.attachment.findFirst({ where: { ticketId, kind: 'SIGNATURE', signatureContext: 'INTAKE', deletedAt: null }, select: { id: true } });
        if (exists) throw apiError('SIGNATURE_EXISTS', { context: 'intake' });
        const row = await this.insertSignature(tx, actor, ticketId, { storageKey: key, thumbKey: null, file: sig }, { context: 'INTAKE', termsVersionId: terms.id, termsNumber: terms.number, signerName: fields.signerName }, now);
        return (await this.dtos(tx, actor, [row], now))[0]!;
      });
    } catch (err) {
      await this.storage.deleteNow([key]);
      throw err;
    }
  }

  /** Inserts a signature row + `signature_captured` (caller holds the ticket lock). */
  async insertSignature(
    tx: ScopedTx,
    actor: Actor,
    ticketId: string,
    stored: StoredFile,
    sig: { context: SignatureContext; termsVersionId: string | null; termsNumber: number | null; signerName: string },
    now: Date,
  ): Promise<Attachment> {
    const row = await tx.attachment.create({
      data: {
        shopId: actor.shopId,
        ticketId,
        kind: 'SIGNATURE',
        visibility: 'INTERNAL',
        storageKey: stored.storageKey,
        thumbKey: null,
        contentType: 'image/png',
        width: stored.file.width,
        height: stored.file.height,
        byteSize: stored.file.bytes,
        sha256: stored.file.sha256,
        uploadedByUserId: actor.userId,
        signatureContext: sig.context,
        termsVersionId: sig.termsVersionId,
        signerName: sig.signerName,
        createdAt: now,
      },
    });
    await this.storage.release(tx, [stored.storageKey]);
    await tx.ticketEvent.create({
      data: {
        shopId: actor.shopId,
        ticketId,
        actorUserId: actor.userId,
        type: 'signature_captured',
        data: { attachmentId: row.id, context: sig.context, signerName: sig.signerName, termsVersionNumber: sig.termsNumber },
        createdAt: now,
      },
    });
    return row;
  }

  // ---------- Staged uploads (check-in photos, signatures inside other actions) ----------

  async stage(actor: Actor, file: Buffer, rawFields: Record<string, string>, now = new Date()): Promise<StagedUploadDto> {
    const fields = new ZodValidationPipe(StagedUploadFields).transform(rawFields);
    const allowed =
      fields.purpose === 'TICKET_PHOTO'
        ? hasPermission(actor.role, 'tickets.create') || hasPermission(actor.role, 'tickets.edit')
        : hasPermission(actor.role, 'tickets.create') || hasPermission(actor.role, 'tickets.edit') || hasPermission(actor.role, 'tickets.cancel');
    if (!allowed) throw forbidden();
    await this.rateLimit(actor);
    const id = randomUUID();
    const base = `shops/${actor.shopId}/staged/${id}`;
    let files: { key: string; file: ProcessedFile }[];
    if (fields.purpose === 'TICKET_PHOTO') {
      const p = await processPhoto(file, this.storage.maxUploadBytes);
      files = [
        { key: `${base}.jpg`, file: p.image },
        { key: `${base}.thumb.jpg`, file: p.thumb },
      ];
    } else {
      files = [{ key: `${base}.png`, file: await processSignature(file) }];
    }
    await this.store(actor, files);
    const main = files[0]!;
    try {
      const row = await this.db(actor).tx(async (tx) => {
        const r = await tx.stagedUpload.create({
          data: {
            shopId: actor.shopId,
            userId: actor.userId,
            purpose: fields.purpose,
            storageKey: main.key,
            thumbKey: files[1]?.key ?? null,
            contentType: main.file.contentType,
            width: main.file.width,
            height: main.file.height,
            byteSize: main.file.bytes,
            sha256: main.file.sha256,
            visibility: fields.visibility,
            caption: fields.caption,
            containsPersonalData: fields.containsPersonalData,
            expiresAt: new Date(now.getTime() + STAGED_UPLOAD_TTL_HOURS * 3_600_000),
            createdAt: now,
          },
        });
        // The staged row now owns the files (expiry purges them); no longer orphans.
        await this.storage.release(tx, files.map((f) => f.key));
        return r;
      });
      return {
        stagedId: row.id,
        purpose: row.purpose as StagedUploadDto['purpose'],
        width: row.width,
        height: row.height,
        byteSize: row.byteSize,
        thumb: await this.storage.signedUrl(actor.shopId, row.thumbKey ?? row.storageKey),
        expiresAt: iso(row.expiresAt),
      };
    } catch (err) {
      await this.storage.deleteNow(files.map((f) => f.key));
      throw err;
    }
  }

  async unstage(actor: Actor, stagedId: string): Promise<void> {
    await this.db(actor).tx(async (tx) => {
      const r = await tx.stagedUpload.findFirst({ where: { id: stagedId, userId: actor.userId } });
      if (!r) throw notFound();
      await tx.stagedUpload.delete({ where: { id: r.id } });
      await this.storage.scheduleDelete(tx, actor.shopId, actor.userId, [r.storageKey, r.thumbKey]);
    });
  }

  /**
   * Claims staged uploads inside an action's transaction (lock order 4b: after the ticket): each must be this
   * user's, of `purpose` (else 404) and not expired (410 UPLOAD_EXPIRED). The rows are deleted; the caller records
   * the files as attachments.
   */
  async claimStaged(tx: ScopedTx, actor: Actor, ids: readonly string[], purpose: 'TICKET_PHOTO' | 'SIGNATURE', now: Date): Promise<StagedUpload[]> {
    if (ids.length === 0) return [];
    const sorted = [...new Set(ids)].sort();
    await tx.$queryRaw`SELECT "id" FROM "staged_uploads" WHERE "id" = ANY(${sorted}::text[]) AND "shopId" = app_current_shop_id() ORDER BY "id" COLLATE "C" FOR UPDATE`;
    const rows = await tx.stagedUpload.findMany({ where: { id: { in: sorted } } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: StagedUpload[] = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r || r.userId !== actor.userId || r.purpose !== purpose) throw new ApiException(404, 'NOT_FOUND', 'Upload not found');
      if (r.expiresAt.getTime() <= now.getTime()) throw apiError('UPLOAD_EXPIRED');
      out.push(r);
    }
    await tx.stagedUpload.deleteMany({ where: { id: { in: sorted } } });
    return out;
  }

  static stagedFile(r: StagedUpload): StoredFile {
    return {
      storageKey: r.storageKey,
      thumbKey: r.thumbKey,
      file: { data: Buffer.alloc(0), contentType: r.contentType as 'image/jpeg' | 'image/png', ext: r.contentType === 'image/png' ? 'png' : 'jpg', width: r.width, height: r.height, bytes: r.byteSize, sha256: r.sha256 },
    };
  }

  // ---------- Storage usage (B16) ----------

  async usage(actor: Actor): Promise<StorageUsage> {
    return this.db(actor).tx(async (tx) => {
      const [sum, photos] = await Promise.all([
        tx.attachment.aggregate({ where: { deletedAt: null }, _sum: { byteSize: true } }),
        tx.attachment.count({ where: { deletedAt: null, kind: 'PHOTO' } }),
      ]);
      const bytesUsed = sum._sum.byteSize ?? 0;
      return { bytesUsed, softCapBytes: SHOP_STORAGE_SOFT_CAP_BYTES, overSoftCap: bytesUsed >= SHOP_STORAGE_SOFT_CAP_BYTES, photoCount: photos };
    });
  }
}

export type { DeleteAttachmentInput };
