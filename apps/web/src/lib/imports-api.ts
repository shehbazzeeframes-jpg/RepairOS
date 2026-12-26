'use client';

/* Sprint 7 customer / open-ticket imports (spec sprint7 §8): API calls, query keys and display helpers. */

import {
  DataImportCommitResponse,
  DataImportPreviewResponse,
  DataImportPreviewRowsResponse,
  IMPORT_ACTIVE_STATUSES,
  IMPORT_PATHS,
  ImportBatch,
  ImportBatchList,
  type ImportBatchStatus,
  type ImportExistingMode,
  type ImportKind,
  type ImportRowsFilter,
} from '@repairos/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { ApiRequestError, apiFetch, responseError, shopHeaderFor } from './api';
import { SHOP_SCOPE } from './queries';
import { apiPath } from './sprint3-queries';

export const importsKeys = {
  all: (shopId: string) => [SHOP_SCOPE, shopId, 'imports'] as const,
  list: (shopId: string, cursor: string | null) => [SHOP_SCOPE, shopId, 'imports', 'list', cursor] as const,
  batch: (shopId: string, id: string) => [SHOP_SCOPE, shopId, 'imports', 'batch', id] as const,
  rows: (shopId: string, previewId: string, show: ImportRowsFilter, q: string, cursor: string | null) =>
    [SHOP_SCOPE, shopId, 'imports', 'preview', previewId, show, q, cursor] as const,
};

export interface PreviewRequest {
  kind: ImportKind;
  file: File;
  mapping?: { index: number; target: string }[];
  existingMode?: ImportExistingMode;
  statusMapping?: Record<string, string>;
}

/** POST /api/imports/:kind/preview (multipart). The File stays in the browser for "Check again" (§0.2). */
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

export function fetchPreviewRows(previewId: string, show: ImportRowsFilter, q: string, cursor: string | null) {
  return apiFetch(apiPath(IMPORT_PATHS.previewRows, { previewId }, { show, q, cursor }), DataImportPreviewRowsResponse);
}

export function commitImport(previewId: string, idempotencyKey: string) {
  return apiFetch(apiPath(IMPORT_PATHS.commit, { previewId }), DataImportCommitResponse, { method: 'POST', headers: { 'Idempotency-Key': idempotencyKey } });
}

export const fetchBatch = (id: string) => apiFetch(apiPath(IMPORT_PATHS.batch, { batchId: id }), ImportBatch);
export const resumeBatch = (id: string) => apiFetch(apiPath(IMPORT_PATHS.resume, { batchId: id }), z.unknown(), { method: 'POST' });
export const undoBatch = (id: string, version: number) => apiFetch(apiPath(IMPORT_PATHS.undo, { batchId: id }), z.unknown(), { method: 'POST', json: { version } });

export function useImportBatches(shopId: string, cursor: string | null) {
  return useQuery({ queryKey: importsKeys.list(shopId, cursor), queryFn: () => apiFetch(apiPath(IMPORT_PATHS.list, {}, { cursor }), ImportBatchList) });
}

export const isActiveStatus = (s: ImportBatchStatus) => IMPORT_ACTIVE_STATUSES.includes(s);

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

export function templatePath(kind: ImportKind) {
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
