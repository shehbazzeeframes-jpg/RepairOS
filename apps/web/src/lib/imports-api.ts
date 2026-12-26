'use client';

/* Sprint 7 customer / open-ticket imports (spec sprint7 §8): API calls, query keys and display helpers. */

import {
  ACTIVE_IMPORT_STATUSES,
  DataImportCommitResponse,
  DataImportPreviewResponse,
  DataImportPreviewRowsResponse,
  IMPORT_PATHS,
  ImportBatchDetail,
  ImportBatchListResponse,
  type ImportBatchStatus,
  type ImportExistingMode,
  type ImportKindParam,
  type ImportMapping,
  type ImportPreviewShow,
  type ImportRecheckInput,
  type ImportStatusMapping,
} from '@repairos/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiRequestError, apiFetch, responseError, shopHeaderFor } from './api';
import { SHOP_SCOPE } from './queries';
import { apiPath } from './sprint3-queries';

export const importsKeys = {
  all: (shopId: string) => [SHOP_SCOPE, shopId, 'imports'] as const,
  list: (shopId: string, cursor: string | null) => [SHOP_SCOPE, shopId, 'imports', 'list', cursor] as const,
  batch: (shopId: string, id: string) => [SHOP_SCOPE, shopId, 'imports', 'batch', id] as const,
  rows: (shopId: string, previewId: string, show: ImportPreviewShow, q: string, cursor: string | null) =>
    [SHOP_SCOPE, shopId, 'imports', 'preview', previewId, show, q, cursor] as const,
};

export interface PreviewRequest {
  kind: ImportKindParam;
  file: File;
  mapping?: ImportMapping;
  existingMode?: ImportExistingMode;
  statusMapping?: ImportStatusMapping;
}

/** POST /api/imports/:kind/preview (multipart): the first dry run of a file (auto-matching when `mapping` is absent). */
export async function postImportPreview(req: PreviewRequest): Promise<DataImportPreviewResponse> {
  const form = new FormData();
  form.append('file', req.file, req.file.name);
  if (req.mapping) form.append('mapping', JSON.stringify(req.mapping));
  if (req.existingMode) form.append('existingMode', req.existingMode);
  if (req.statusMapping) form.append('statusMapping', JSON.stringify(req.statusMapping));
  const path = apiPath(IMPORT_PATHS.preview, { kind: req.kind });
  let res: Response;
  try {
    res = await fetch(path, { method: 'POST', credentials: 'include', headers: { Accept: 'application/json', ...shopHeaderFor(path) }, body: form });
  } catch {
    throw new ApiRequestError({ statusCode: 0, code: 'NETWORK_ERROR', message: 'Could not reach RepairOS. Check your connection and try again.' });
  }
  if (!res.ok) throw await responseError(res);
  const parsed = DataImportPreviewResponse.safeParse(await res.json());
  if (!parsed.success) throw new ApiRequestError({ statusCode: res.status, code: 'INVALID_RESPONSE', message: 'The server sent a response this app does not understand.' });
  return parsed.data;
}

/** POST /api/imports/previews/:previewId/check: the same file again with new matching (a new previewId, no re-upload). */
export function recheckImport(previewId: string, input: ImportRecheckInput) {
  return apiFetch(apiPath(IMPORT_PATHS.recheck, { previewId }), DataImportPreviewResponse, { method: 'POST', json: input });
}

export function previewResultCsvPath(previewId: string) {
  return apiPath(IMPORT_PATHS.previewResultCsv, { previewId });
}

export function errorsCsvPath(batchId: string) {
  return apiPath(IMPORT_PATHS.errorsCsv, { batchId });
}

export function fetchPreviewRows(previewId: string, show: ImportPreviewShow, q: string, cursor: string | null) {
  return apiFetch(apiPath(IMPORT_PATHS.previewRows, { previewId }, { show, q, cursor }), DataImportPreviewRowsResponse);
}

export function commitImport(previewId: string, idempotencyKey: string) {
  return apiFetch(apiPath(IMPORT_PATHS.commit, { previewId }), DataImportCommitResponse, { method: 'POST', headers: { 'Idempotency-Key': idempotencyKey } });
}

export const fetchBatch = (id: string) => apiFetch(apiPath(IMPORT_PATHS.detail, { batchId: id }), ImportBatchDetail);
export const resumeBatch = (id: string) => apiFetch(apiPath(IMPORT_PATHS.resume, { batchId: id }), ImportBatchDetail, { method: 'POST' });
/** Review S5: a stuck batch's job is sent again (202 detail). Owner/Manager (`data.import`), when `canRetry`. */
export const retryBatch = (id: string) => apiFetch(apiPath(IMPORT_PATHS.retry, { batchId: id }), ImportBatchDetail, { method: 'POST' });
/** Review S5: a stuck batch is stopped (202 detail; the outcome depends on where it was, see `ImportCancelOutcome`). */
export const cancelBatch = (id: string) => apiFetch(apiPath(IMPORT_PATHS.cancel, { batchId: id }), ImportBatchDetail, { method: 'POST' });
export const undoBatch = (id: string, version: number) => apiFetch(apiPath(IMPORT_PATHS.undo, { batchId: id }), ImportBatchDetail, { method: 'POST', json: { version } });

export function useImportBatches(shopId: string, cursor: string | null) {
  return useQuery({ queryKey: importsKeys.list(shopId, cursor), queryFn: () => apiFetch(apiPath(IMPORT_PATHS.list, {}, { cursor }), ImportBatchListResponse) });
}

export const isActiveStatus = (s: ImportBatchStatus) => ACTIVE_IMPORT_STATUSES.includes(s);

/** Polls 2 s while QUEUED | RUNNING | UNDOING (10 s after 5 minutes), stops otherwise (§0.2, §8.7). */
export function useImportBatch(shopId: string, id: string | null) {
  const [startedAt] = useState(() => Date.now());
  return useQuery({
    queryKey: importsKeys.batch(shopId, id ?? ''),
    queryFn: () => fetchBatch(id!),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && isActiveStatus(q.state.data.status) ? (Date.now() - startedAt > 5 * 60_000 ? 10_000 : 2_000) : false),
  });
}

export function templatePath(kind: ImportKindParam) {
  return apiPath(IMPORT_PATHS.template, { kind });
}

/** "12,370" in the shop's locale. */
export function n(value: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(value);
}

/** Random per click (the commit is idempotent per key). */
export function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
