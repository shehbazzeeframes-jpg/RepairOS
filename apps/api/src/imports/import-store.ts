/**
 * Dry-run previews in Redis (§3.3.1: 30 minutes, IMPORT_PREVIEW_EXPIRED after). Stored in pages so no request loads
 * more than it needs (review SEC-09 memory safety): one small `meta` key (settings, counts and a compact per-row
 * index for paging and filtering) plus 500-row chunks of the raw cells (for "Check again" without a re-upload and the
 * dry-run CSV) and of the evaluated rows (for the rows endpoint and the commit).
 */
import { IMPORT_CHUNK_ROWS, IMPORT_PREVIEW_TTL_MINUTES, type DataImportPreviewResponse, type ImportKindParam, type ImportMapping, type ImportStatusMapping } from '@repairos/contracts';
import type { RedisService } from '../files/redis.service';
import type { EvaluatedRow } from './import-plan';

export const PREVIEW_TTL_SECONDS = IMPORT_PREVIEW_TTL_MINUTES * 60;

/** Per row: outcome, 1 = has error, 2 = has warning (bit flags), lower-cased search text. */
export type RowIndexEntry = [outcome: string, flags: number, search: string];

export interface PreviewMeta {
  kind: ImportKindParam;
  shopId: string;
  userId: string;
  fileName: string;
  header: string[];
  /** Line numbers of the data rows (same order as the cells chunks). */
  rowNumbers: number[];
  mapping: ImportMapping;
  existingMode: 'SKIP' | 'FILL_EMPTY';
  statusMapping: ImportStatusMapping | null;
  response: DataImportPreviewResponse;
  index: RowIndexEntry[];
  chunks: number;
}

const base = (shopId: string, previewId: string) => `imports:preview:${shopId}:${previewId}`;

export class PreviewStore {
  constructor(private readonly redis: RedisService) {}

  async save(previewId: string, meta: PreviewMeta, cells: readonly string[][], rows: readonly EvaluatedRow[]): Promise<void> {
    const k = base(meta.shopId, previewId);
    const multi = this.redis.redis.multi();
    multi.set(`${k}:meta`, JSON.stringify(meta), 'EX', PREVIEW_TTL_SECONDS);
    for (let i = 0; i * IMPORT_CHUNK_ROWS < Math.max(cells.length, rows.length); i++) {
      const from = i * IMPORT_CHUNK_ROWS;
      multi.set(`${k}:cells:${i}`, JSON.stringify(cells.slice(from, from + IMPORT_CHUNK_ROWS)), 'EX', PREVIEW_TTL_SECONDS);
      multi.set(`${k}:rows:${i}`, JSON.stringify(rows.slice(from, from + IMPORT_CHUNK_ROWS)), 'EX', PREVIEW_TTL_SECONDS);
    }
    await multi.exec();
  }

  meta(shopId: string, previewId: string): Promise<PreviewMeta | null> {
    if (!/^[0-9a-f-]{36}$/.test(previewId)) return Promise.resolve(null);
    return this.redis.getJson<PreviewMeta>(`${base(shopId, previewId)}:meta`);
  }

  async cells(shopId: string, previewId: string, chunk: number): Promise<string[][] | null> {
    return this.redis.getJson<string[][]>(`${base(shopId, previewId)}:cells:${chunk}`);
  }

  async rows(shopId: string, previewId: string, chunk: number): Promise<EvaluatedRow[] | null> {
    return this.redis.getJson<EvaluatedRow[]>(`${base(shopId, previewId)}:rows:${chunk}`);
  }

  /** Marks the preview committed (a repeat commit returns the same batch). */
  async setCommitted(shopId: string, previewId: string, batchId: string): Promise<void> {
    await this.redis.redis.set(`${base(shopId, previewId)}:batch`, batchId, 'EX', PREVIEW_TTL_SECONDS);
  }

  committed(shopId: string, previewId: string): Promise<string | null> {
    return this.redis.redis.get(`${base(shopId, previewId)}:batch`);
  }
}
