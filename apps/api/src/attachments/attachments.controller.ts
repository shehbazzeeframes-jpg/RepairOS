import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req, UseInterceptors } from '@nestjs/common';
import {
  type Attachment,
  AttachmentListQuery,
  type AttachmentListResponse,
  DeleteAttachmentInput,
  SIGNATURE_MAX_BYTES,
  type StagedUpload,
  STORAGE_MAX_UPLOAD_BYTES,
  type StorageUsage,
  UpdateAttachmentInput,
} from '@repairos/contracts';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodQuery, ZodValidationPipe } from '../common/zod';
import { formFields, requireFile, UploadInterceptor, type UploadRequest } from '../files/upload';
import { AttachmentsService, type DeleteAttachmentData } from './attachments.service';

/**
 * Ticket photos and signatures (story §3, §5). The route permission is the floor; the service applies the finer rules
 * (upload: `tickets.edit`, or `tickets.create` within 30 min of creating the ticket; delete: own ≤ 10 min or
 * `customers.export_delete`). The multipart body is limited to STORAGE_MAX_UPLOAD_BYTES (contracts default 15 MB; the
 * service re-checks the configured value).
 */
@Controller('tickets/:id')
export class TicketAttachmentsController {
  constructor(@Inject(AttachmentsService) private readonly attachments: AttachmentsService) {}

  @RequirePermission('tickets.view')
  @Post('attachments')
  @HttpCode(201)
  @UseInterceptors(UploadInterceptor(STORAGE_MAX_UPLOAD_BYTES))
  upload(@CurrentActor() actor: Actor, @Param('id') id: string, @Req() req: UploadRequest): Promise<Attachment> {
    return this.attachments.uploadPhoto(actor, id, requireFile(req).buffer, formFields(req));
  }

  @RequirePermission('tickets.view')
  @Get('attachments')
  list(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(AttachmentListQuery) q: AttachmentListQuery): Promise<AttachmentListResponse> {
    return this.attachments.list(actor, id, q);
  }

  @RequirePermission('tickets.edit')
  @Patch('attachments/:aid')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('aid') aid: string, @ZodBody(UpdateAttachmentInput) input: UpdateAttachmentInput): Promise<Attachment> {
    return this.attachments.update(actor, id, aid, input);
  }

  /** `tickets.edit` (own photo ≤ 10 min) is the floor; later deletions need `customers.export_delete` (service). */
  @RequirePermission('tickets.edit')
  @Delete('attachments/:aid')
  @HttpCode(204)
  async remove(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('aid') aid: string, @Body() body: unknown): Promise<void> {
    const input = new ZodValidationPipe<DeleteAttachmentData>(DeleteAttachmentInput).transform(body ?? {});
    await this.attachments.remove(actor, id, aid, input);
  }

  @RequirePermission('tickets.edit')
  @Post('signatures')
  @HttpCode(201)
  @UseInterceptors(UploadInterceptor(SIGNATURE_MAX_BYTES))
  signature(@CurrentActor() actor: Actor, @Param('id') id: string, @Req() req: UploadRequest): Promise<Attachment> {
    return this.attachments.captureSignature(actor, id, requireFile(req).buffer, formFields(req));
  }
}

/** Staged uploads (R3) and storage usage. */
@Controller()
export class StagedUploadsController {
  constructor(@Inject(AttachmentsService) private readonly attachments: AttachmentsService) {}

  /** Permission by purpose in the service (photo: create or edit; signature: create, edit or cancel). */
  @RequirePermission('tickets.view')
  @Post('attachments/staged')
  @HttpCode(201)
  @UseInterceptors(UploadInterceptor(STORAGE_MAX_UPLOAD_BYTES))
  stage(@CurrentActor() actor: Actor, @Req() req: UploadRequest): Promise<StagedUpload> {
    return this.attachments.stage(actor, requireFile(req).buffer, formFields(req));
  }

  @RequirePermission('tickets.view')
  @Delete('attachments/staged/:stagedId')
  @HttpCode(204)
  async unstage(@CurrentActor() actor: Actor, @Param('stagedId') stagedId: string): Promise<void> {
    await this.attachments.unstage(actor, stagedId);
  }

  @RequirePermission('settings.view')
  @Get('shop/storage-usage')
  usage(@CurrentActor() actor: Actor): Promise<StorageUsage> {
    return this.attachments.usage(actor);
  }
}
