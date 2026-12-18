import { Controller, Get, Head, Inject, Req, Res } from '@nestjs/common';
import { StorageError } from '@repairos/storage';
import type { Request, Response } from 'express';
import { Public } from '../auth/auth-context';
import { ApiException, notFound } from '../common/errors';
import { LOCAL_FILES_ROUTE } from '../config';
import { FileStorageService } from './storage.service';

/**
 * GET /api/files/local/<key>?op=get&exp&sig (contracts `STORAGE_PATHS.localFile`): serves a file of the local-disk
 * adapter (dev/CI) or of the private Vercel Blob store (streamed from Blob) for a signed URL (HMAC with
 * STORAGE_SIGNING_SECRET + expiry). With the S3/R2 adapter the route answers 404 and browsers fetch R2 presigned URLs. No session needed: the signature
 * is the permission (it is only issued after the tenant/permission check). Tampered or expired → 403.
 */
@Controller('files/local')
export class LocalFilesController {
  constructor(@Inject(FileStorageService) private readonly storage: FileStorageService) {}

  @Public()
  @Get('{*key}')
  get(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.serve(req, res, false);
  }

  @Public()
  @Head('{*key}')
  head(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.serve(req, res, true);
  }

  private async serve(req: Request, res: Response, headOnly: boolean): Promise<void> {
    const local = this.storage.signedSource;
    if (!local) throw notFound();
    const prefix = `${LOCAL_FILES_ROUTE}/`;
    const path = req.path.startsWith(prefix) ? req.path.slice(prefix.length) : '';
    let key: string;
    try {
      key = decodeURIComponent(path);
    } catch {
      throw notFound();
    }
    let file;
    try {
      const verified = local.verifyRequest(key, req.query as Record<string, string>, headOnly ? 'HEAD' : 'GET');
      file = await local.readForDownload(verified);
    } catch (err) {
      if (err instanceof StorageError) {
        if (err.code === 'INVALID_KEY') throw notFound();
        throw new ApiException(403, 'FORBIDDEN', err.code === 'EXPIRED' ? 'This link has expired' : 'Invalid link');
      }
      throw err;
    }
    if (!file) throw notFound();
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', file.contentDisposition);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Length', String(file.body.length));
    res.status(200);
    if (headOnly) res.end();
    else res.end(file.body);
  }
}
