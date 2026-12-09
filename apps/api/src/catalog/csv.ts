/**
 * RFC 4180 CSV for the price list (PL3): UTF-8 with or without BOM, `,` or `;` separator detected from the header
 * line, quoted fields with `""` escapes and embedded newlines, CRLF or LF, trailing empty rows ignored.
 */
import { csvCell } from '@repairos/contracts';

export class CsvError extends Error {
  override name = 'CsvError';
}

const BOM = '﻿';

/** Bytes → text; refuses invalid UTF-8 and binary files. */
export function decodeCsv(bytes: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new CsvError('the file is not UTF-8 text');
  }
  if (text.startsWith(BOM)) text = text.slice(1);
  if (text.includes('\u0000')) throw new CsvError('the file is not a CSV file');
  return text;
}

/** `,` or `;`: whichever occurs more often outside quotes in the first line. */
export function detectSeparator(text: string): ',' | ';' {
  let commas = 0;
  let semis = 0;
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && ch === ',') commas++;
    else if (!quoted && ch === ';') semis++;
  }
  return semis > commas ? ';' : ',';
}

/** Parses the whole text into rows of cells, each row with its 1-based starting line number. */
export function parseCsv(text: string, sep: ',' | ';'): { line: number; cells: string[] }[] {
  const rows: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let i = 0;
  const endRow = () => {
    cells.push(cell);
    rows.push({ line: rowLine, cells });
    cells = [];
    cell = '';
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      if (ch === '\n') line++;
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell === '') {
      quoted = true;
      i++;
      continue;
    }
    if (ch === sep) {
      cells.push(cell);
      cell = '';
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      endRow();
      if (ch === '\r' && text[i + 1] === '\n') i++;
      i++;
      line++;
      rowLine = line;
      continue;
    }
    cell += ch;
    i++;
  }
  if (quoted) throw new CsvError('a quoted value is not closed');
  if (cell !== '' || cells.length) endRow();
  return rows.filter((r) => r.cells.some((c) => c.trim() !== ''));
}

/** Undoes the export's formula-injection guard (`'=…` → `=…`), so an export re-imports unchanged. */
export function unescapeCell(v: string): string {
  return /^'[=+\-@\t\r]/.test(v) ? v.slice(1) : v;
}

/** One CSV line (cells escaped with `csvCell`), CRLF-terminated. */
export function csvLine(cells: readonly (string | number | null | undefined)[]): string {
  return `${cells.map((c) => csvCell(c)).join(',')}\r\n`;
}

/** A whole CSV document, UTF-8 with BOM (Excel opens it correctly). */
export function csvDocument(header: readonly string[], rows: readonly (readonly (string | number | null | undefined)[])[]): string {
  return BOM + csvLine(header) + rows.map(csvLine).join('');
}
