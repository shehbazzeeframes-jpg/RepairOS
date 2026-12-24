'use client';

/*
 * Reports API client (spec sprint6 §3, §6; contracts `REPORTS_PATHS`, `REPORT_RESPONSE_SCHEMAS`):
 *   GET /api/reports/:key?{query}             → REPORT_RESPONSE_SCHEMAS[key] (reports.view)
 *   GET /api/reports/:key/export.csv?{query}  → text/csv, ends with the "Total" row or CSV_TRUNCATION_MARKER
 *   GET /api/reports/sales/invoice-lines.csv  → the Sales summary detail export
 * Reconciled with apps/api/src/reports (reports.service.ts): 422 EXPORT_TOO_LARGE (> 100,000 rows, checked before
 * streaming), 429 RATE_LIMITED with Retry-After (30 exports per user per hour), 503 REPORT_TIMEOUT, 403 without
 * reports.export / reports.view. The file starts with a UTF-8 BOM and ends with the Total row, or with
 * CSV_TRUNCATION_MARKER when the stream broke after the headers were sent.
 * The query is the report's URL query as-is (`lib/report-query`), so screen, request and CSV use the same filters.
 */

import {
  CSV_TOTAL_LABEL,
  CSV_TRUNCATION_MARKER,
  REPORTS_PATHS,
  REPORT_RESPONSE_SCHEMAS,
  type ReportKey,
} from '@repairos/contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { z } from 'zod';
import { ApiRequestError, apiFetch, responseError, shopHeaderFor } from './api';
import { filenameFromDisposition } from './download';
import { SHOP_SCOPE } from './queries';
import { useShopId } from './shop-context';

export type ReportResponse<K extends ReportKey> = z.infer<(typeof REPORT_RESPONSE_SCHEMAS)[K]>;

export const reportKeys = {
  all: (shopId: string) => [SHOP_SCOPE, shopId, 'reports'] as const,
  report: (shopId: string, key: ReportKey, search: string) => [SHOP_SCOPE, shopId, 'reports', key, search] as const,
};

export function fetchReport<K extends ReportKey>(key: K, search: string): Promise<ReportResponse<K>> {
  const schema = REPORT_RESPONSE_SCHEMAS[key] as unknown as z.ZodType<ReportResponse<K>, z.ZodTypeDef, unknown>;
  return apiFetch(`${REPORTS_PATHS.report(key)}${search ? `?${search}` : ''}`, schema);
}

/** Keeps the previous result on screen while a filter change loads (D7). `search` null = don't fetch. */
export function useReport<K extends ReportKey>(key: K, search: string | null) {
  const shopId = useShopId();
  return useQuery({
    queryKey: reportKeys.report(shopId, key, search ?? ''),
    queryFn: () => fetchReport(key, search ?? ''),
    enabled: search !== null,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/** The CSV stopped before its Total row (G4): the file is not saved. */
export class CsvTruncatedError extends Error {
  constructor() {
    super('The export stopped before the end');
    this.name = 'CsvTruncatedError';
  }
}

/** Last non-empty line of a CSV, without the line end. */
export function lastCsvLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]!.trim() !== '') return lines[i]!;
  return '';
}

/** Complete = the last line is the totals row ("Total,…") and not the truncation marker. */
export function isCompleteCsv(text: string): boolean {
  const last = lastCsvLine(text).replace(/^\uFEFF/, '');
  if (last.startsWith(CSV_TRUNCATION_MARKER) || last.startsWith(`"${CSV_TRUNCATION_MARKER}`)) return false;
  const first = last.split(',')[0]!.replace(/^"|"$/g, '');
  return first === CSV_TOTAL_LABEL;
}

export function exportPath(key: ReportKey, search: string, detail = false): string {
  const base = detail ? REPORTS_PATHS.invoiceLinesExport : REPORTS_PATHS.export(key);
  return `${base}${search ? `?${search}` : ''}`;
}

/**
 * Downloads a report CSV: fetch, check the last line, then hand the blob to an anchor. Throws ApiRequestError
 * (422 EXPORT_TOO_LARGE, 429 RATE_LIMITED with `retryAfterSeconds`, 503 REPORT_TIMEOUT, network = status 0) or
 * CsvTruncatedError. Returns the saved file name.
 */
export async function downloadReportCsv(path: string, fallbackName: string, opts: { requireTotal?: boolean } = {}): Promise<string> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'include', headers: { Accept: 'text/csv, application/json', ...shopHeaderFor(path) } });
  } catch {
    throw new ApiRequestError({ statusCode: 0, code: 'NETWORK_ERROR', message: 'Export failed. Check your connection and try again.' });
  }
  if (!res.ok) throw await responseError(res);
  // Bytes, not res.text(): text() drops the UTF-8 BOM the API sends for Excel, and the saved file must keep it.
  let bytes: ArrayBuffer;
  try {
    bytes = await res.arrayBuffer();
  } catch {
    throw new CsvTruncatedError();
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  if ((opts.requireTotal ?? true) ? !isCompleteCsv(text) : lastCsvLine(text).startsWith(CSV_TRUNCATION_MARKER)) throw new CsvTruncatedError();
  const name = filenameFromDisposition(res.headers.get('Content-Disposition'), fallbackName);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return name;
}

/** "15:42" from Retry-After seconds, in the shop's clock. */
export function retryAtText(seconds: number | null, locale: string, timeZone: string, now = Date.now()): string | null {
  if (seconds === null) return null;
  return new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit', hour12: locale === 'en-US' }).format(new Date(now + seconds * 1000));
}
