'use client';

/*
 * One table for every report (spec sprint6 §3.5): caption, unit headers, end-aligned tabular numbers, the totals row
 * in TableFooter with a "Total" row header, cost columns only when the API sent cost, and a Columns menu (Summary set
 * by default, choice kept per report in local storage; the CSV always has every column).
 */

import { DropdownMenu, DropdownMenuCheckboxItem } from '@astryxdesign/core/DropdownMenu';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Table, TableBody, TableCell, TableFooter, TableHeader, TableHeaderCell, TableRow } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { VStack } from '@astryxdesign/core/VStack';
import { ViewColumnsIcon } from '@heroicons/react/24/outline';
import { useEffect, useSyncExternalStore, type ReactNode } from 'react';

export interface ReportColumn<R> {
  key: string;
  header: string;
  /** Money / count / percent: end-aligned, tabular, never wraps. */
  numeric?: boolean;
  /** Needs `inventory.view_cost`: shown only when the response has cost. */
  cost?: boolean;
  /** Not in the Summary set: shown from the Columns menu. */
  optional?: boolean;
  render: (row: R) => ReactNode;
  /** The totals-row cell (omit for an empty cell). */
  total?: ReactNode;
}

/** Number cell content: end-aligned tabular figures. */
export function Num({ children, strong }: { children: ReactNode; strong?: boolean }) {
  return (
    <HStack hAlign="end">
      <Text hasTabularNumbers weight={strong ? 'semibold' : undefined} data-report-num="">
        {children}
      </Text>
    </HStack>
  );
}

const STORE_PREFIX = 'repairos.reportColumns';
const listeners = new Set<() => void>();

function readColumns(id: string): string[] | null {
  try {
    const raw = window.localStorage.getItem(`${STORE_PREFIX}:${id}`);
    return raw ? (JSON.parse(raw) as string[]) : null;
  } catch {
    return null;
  }
}

function useStoredColumns(id: string | undefined): [string[] | null, (cols: string[]) => void] {
  const raw = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => (id ? window.localStorage.getItem(`${STORE_PREFIX}:${id}`) : null),
    () => null,
  );
  const value = id && raw ? readColumns(id) : null;
  return [
    value,
    (cols) => {
      if (!id) return;
      try {
        window.localStorage.setItem(`${STORE_PREFIX}:${id}`, JSON.stringify(cols));
      } catch {
        // ignore
      }
      listeners.forEach((l) => l());
    },
  ];
}

/** Columns shown: cost ones only with cost, optional ones only when picked. */
export function visibleColumns<R>(columns: readonly ReportColumn<R>[], hasCost: boolean, picked: readonly string[] | null): ReportColumn<R>[] {
  return columns.filter((c) => (hasCost || !c.cost) && (picked ? picked.includes(c.key) || (!c.optional && !picked.includes(`-${c.key}`)) : !c.optional));
}

export function ReportTable<R>({
  caption,
  columns,
  rows,
  rowKey,
  hasCost,
  showTotals = true,
  totalsLabel = 'Total',
  settingsId,
  extraRows,
  onVisibleCountChange,
}: {
  caption: string;
  columns: readonly ReportColumn<R>[];
  rows: readonly R[];
  rowKey: (row: R, index: number) => string;
  hasCost: boolean;
  showTotals?: boolean;
  totalsLabel?: string;
  /** Local-storage id of the column choice; also turns on the Columns menu when any column is optional. */
  settingsId?: string;
  /** Rows rendered after the body rows (PK group subtotals, …). */
  extraRows?: ReactNode;
  onVisibleCountChange?: (n: number) => void;
}) {
  const [picked, setPicked] = useStoredColumns(settingsId);
  const shown = visibleColumns(columns, hasCost, picked);
  const pickable = columns.filter((c) => hasCost || !c.cost);
  const hasMenu = !!settingsId && pickable.some((c) => c.optional);
  const count = shown.length;
  useEffect(() => {
    onVisibleCountChange?.(count);
  }, [count, onVisibleCountChange]);
  const toggle = (key: string, on: boolean) => {
    const current = shown.map((c) => c.key);
    const next = on ? [...current, key] : current.filter((k) => k !== key);
    // Keep the Summary columns' "off" choice explicit so they stay hidden.
    const off = pickable.filter((c) => !c.optional && !next.includes(c.key)).map((c) => `-${c.key}`);
    setPicked([...next, ...off]);
  };
  return (
    <>
      {hasMenu ? (
        <HStack hAlign="end" data-print-hide="">
          <DropdownMenu
            button={{ label: 'Columns', variant: 'secondary', size: 'sm', icon: <Icon icon={ViewColumnsIcon} size="sm" /> }}
            alignment="end"
            menuWidth={280}
          >
            {pickable.map((c, i) => (
              <DropdownMenuCheckboxItem
                key={c.key}
                label={c.header}
                value={shown.some((s) => s.key === c.key)}
                isDisabled={i === 0}
                hasCloseOnSelect={false}
                onChange={(v) => toggle(c.key, v)}
              />
            ))}
          </DropdownMenu>
        </HStack>
      ) : null}
      {/* data-report-table: row rules stop at the content edge, full-width Total rule (globals.css, BUG-S6-06). */}
      <VStack data-report-table="">
        <Table aria-label={caption} density="compact">
          <caption>
            <VisuallyHidden>{caption}</VisuallyHidden>
          </caption>
          <TableHeader>
            <TableRow>
              {shown.map((c) => (
                <TableHeaderCell key={c.key} scope="col">
                  {c.numeric ? <HStack hAlign="end">{c.header}</HStack> : c.header}
                </TableHeaderCell>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r, i) => (
              <TableRow key={rowKey(r, i)}>
                {shown.map((c, ci) =>
                  ci === 0 ? (
                    <TableHeaderCell key={c.key} scope="row">
                      <Text weight="normal">{c.render(r)}</Text>
                    </TableHeaderCell>
                  ) : (
                    <TableCell key={c.key}>{c.numeric ? <Num>{c.render(r)}</Num> : c.render(r)}</TableCell>
                  ),
                )}
              </TableRow>
            ))}
            {extraRows}
          </TableBody>
          {showTotals ? (
            <TableFooter>
              <TableRow>
                {shown.map((c, ci) =>
                  ci === 0 ? (
                    <TableHeaderCell key={c.key} scope="row">
                      <Text weight="semibold">{totalsLabel}</Text>
                    </TableHeaderCell>
                  ) : (
                    <TableCell key={c.key}>{c.total === undefined ? null : c.numeric ? <Num strong>{c.total}</Num> : <Text weight="semibold">{c.total}</Text>}</TableCell>
                  ),
                )}
              </TableRow>
            </TableFooter>
          ) : null}
        </Table>
      </VStack>
    </>
  );
}

