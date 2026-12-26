/**
 * Sprint 7 §3.1 IM3.4: reading an uploaded customer / ticket file. Memory-bounded (review SEC-09): the upload is
 * capped at `IMPORT_MAX_BYTES` by multer before it is read, the row count is checked before any row is evaluated,
 * and the parsed cells go to Redis in 500-row chunks.
 *
 * Encodings: UTF-8 (with or without BOM) as Sprint 3; anything that is not valid UTF-8 is read as Windows-1252 (Excel
 * "CSV" on Windows) and flagged `encodingConverted` so the wizard shows "check accents". Binary files are refused.
 */
import { IMPORT_MAX_ROWS, type ImportKindParam } from '@repairos/contracts';
import { CsvError, detectSeparator, parseCsv, unescapeCell } from '../catalog/csv';
import { apiError } from '../common/errors';

const BOM = '\uFEFF';
const MAX_COLUMNS = 200;
const MAX_CELL_CHARS = 5000;

export interface ParsedImportFile {
  header: string[];
  /** Data rows: `rowNumber` is the 1-based line number of the row in the file (the header is line 1). */
  rows: { rowNumber: number; cells: string[] }[];
  separator: ',' | ';';
  encodingConverted: boolean;
}

/** Bytes → text: UTF-8 (BOM stripped), else Windows-1252. */
export function decodeImportText(bytes: Buffer): { text: string; converted: boolean } {
  let text: string;
  let converted = false;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder('windows-1252').decode(bytes);
    converted = true;
  }
  if (text.startsWith(BOM)) text = text.slice(1);
  if (text.includes('\u0000')) throw new CsvError('the file is not a CSV file');
  return { text, converted };
}

export function csvInvalid(err: unknown) {
  return apiError('CSV_INVALID', { reason: err instanceof CsvError ? err.message : 'the file could not be read' });
}

/** Parses and checks the file (400 CSV_INVALID, 413 IMPORT_TOO_LARGE). Cells are trimmed and formula-unescaped. */
export function readImportFile(kind: ImportKindParam, bytes: Buffer): ParsedImportFile {
  let parsed: { line: number; cells: string[] }[];
  let separator: ',' | ';';
  let converted: boolean;
  try {
    const { text, converted: c } = decodeImportText(bytes);
    converted = c;
    separator = detectSeparator(text);
    parsed = parseCsv(text, separator);
  } catch (err) {
    throw csvInvalid(err);
  }
  const [headerRow, ...dataRows] = parsed;
  if (!headerRow || headerRow.cells.every((c) => !c.trim())) throw csvInvalid(new CsvError('the first row must contain column names'));
  if (headerRow.cells.length > MAX_COLUMNS) throw csvInvalid(new CsvError(`more than ${MAX_COLUMNS} columns`));
  if (dataRows.length === 0) throw csvInvalid(new CsvError('there are no rows to import'));
  const maxRows = IMPORT_MAX_ROWS[kind];
  if (dataRows.length > maxRows) {
    throw apiError(
      'IMPORT_TOO_LARGE',
      { rowCount: dataRows.length.toLocaleString('en-US'), maxRows: maxRows.toLocaleString('en-US') },
      undefined,
      { rowCount: dataRows.length, maxRows },
    );
  }
  const width = headerRow.cells.length;
  const header = headerRow.cells.map((h) => h.trim());
  const rows = dataRows.map((r) => {
    const cells: string[] = [];
    for (let i = 0; i < width; i++) {
      const v = unescapeCell((r.cells[i] ?? '').trim());
      cells.push(v.length > MAX_CELL_CHARS ? v.slice(0, MAX_CELL_CHARS) : v);
    }
    return { rowNumber: r.line, cells };
  });
  return { header, rows, separator, encodingConverted: converted };
}
