'use client';

/*
 * Product CSV import (spec sprint4 §16.1, IM1): Upload → Match columns → Check → Done. The services price-list import
 * keeps its own three-step wizard (components/settings/ImportWizard.tsx).
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { WriteButton } from '@/components/billing/BillingBanner';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { FileInput } from '@astryxdesign/core/FileInput';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { List, ListItem } from '@astryxdesign/core/List';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Step, Stepper } from '@astryxdesign/core/Stepper';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@/lib/toast';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import {
  INVENTORY_PATHS,
  PRODUCT_CSV_COLUMNS,
  PRODUCT_CSV_MAX_BYTES,
  PRODUCT_CSV_REQUIRED_COLUMNS,
  ProductImportCommitResponse,
  ProductImportPreviewResponse,
  type ProductCsvColumn,
  type ProductCsvTarget,
  type ProductImportExistingMode,
  type ProductImportOutcome,
  type ProductImportPreviewRow,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiRequestError, apiFetch, shopHeaderFor, toApiError } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useInvalidateInventory } from '@/lib/inventory-queries';
import { apiPath } from '@/lib/sprint3-queries';
import { plural } from '@/lib/stock-display';
import { DialogFooter } from './fields';
import { countLabel } from '@/lib/plural';

export const PRODUCT_FIELD_LABELS: Record<ProductCsvColumn, string> = {
  sku: 'SKU',
  name: 'Name',
  kind: 'Kind',
  category: 'Category',
  barcode: 'Barcode',
  price: 'Price',
  cost: 'Cost',
  tax_class: 'Tax class',
  track_stock: 'Track stock',
  reorder_point: 'Reorder point',
  reorder_qty: 'Reorder quantity',
  supplier: 'Supplier',
  supplier_sku: 'Supplier SKU',
  compatible_models: 'Compatible models',
  opening_stock: 'Opening stock',
  active: 'Active',
};

const OUTCOME: Record<ProductImportOutcome, { label: string; variant: 'success' | 'info' | 'neutral' | 'error' }> = {
  CREATE: { label: 'Create', variant: 'success' },
  UPDATE: { label: 'Update', variant: 'info' },
  UNCHANGED: { label: 'Unchanged', variant: 'neutral' },
  SKIP: { label: 'Skip', variant: 'neutral' },
  ERROR: { label: 'Error', variant: 'error' },
};

export interface MatchRow extends Record<string, unknown> {
  index: number;
  header: string;
  samples: string[];
  target: ProductCsvTarget;
  auto: boolean;
}

/** Choosing a field already used elsewhere moves it: the other column becomes Ignore. Returns the moved header. */
export function retarget(rows: MatchRow[], index: number, target: ProductCsvTarget): { rows: MatchRow[]; movedFrom: string | null } {
  let movedFrom: string | null = null;
  const next = rows.map((r) => {
    if (r.index === index) return { ...r, target, auto: false };
    if (target !== 'IGNORE' && target !== 'EXPORT_ONLY' && r.target === target) {
      movedFrom = r.header;
      return { ...r, target: 'IGNORE' as const, auto: false };
    }
    return r;
  });
  return { rows: next, movedFrom };
}

export function missingRequired(rows: readonly MatchRow[]): ProductCsvColumn[] {
  return PRODUCT_CSV_REQUIRED_COLUMNS.filter((c) => !rows.some((r) => r.target === c));
}

async function postPreview(file: File, mapping: MatchRow[] | null, existing: ProductImportExistingMode): Promise<ProductImportPreviewResponse> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (mapping) form.append('mapping', JSON.stringify(mapping.map((m) => ({ index: m.index, header: m.header, target: m.target }))));
  form.append('existing', existing);
  const path = INVENTORY_PATHS.importPreview;
  let res: Response;
  try {
    res = await fetch(path, { method: 'POST', credentials: 'include', headers: { Accept: 'application/json', ...shopHeaderFor(path) }, body: form });
  } catch {
    throw new ApiRequestError({ statusCode: 0, code: 'NETWORK_ERROR', message: 'Could not reach RepairOS. Check your connection and try again.' });
  }
  if (!res.ok) throw new ApiRequestError(await toApiError(res));
  const parsed = ProductImportPreviewResponse.safeParse(await res.json());
  if (!parsed.success) throw new ApiRequestError({ statusCode: res.status, code: 'INVALID_RESPONSE', message: 'The server sent a response this app does not understand.' });
  return parsed.data;
}

export function ProductImportWizard({ onClose }: { onClose: () => void }) {
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const [step, setStep] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [match, setMatch] = useState<MatchRow[]>([]);
  const [existing, setExisting] = useState<ProductImportExistingMode>('update');
  const [preview, setPreview] = useState<ProductImportPreviewResponse | null>(null);
  const [show, setShow] = useState<'all' | 'errors' | 'warnings'>('all');
  const [result, setResult] = useState<ProductImportCommitResponse | null>(null);
  const [banner, setBanner] = useState<{ status: 'error' | 'warning'; title: string } | null>(null);

  const upload = useMutation({
    mutationFn: (f: File) => postPreview(f, null, existing),
    onSuccess: (p) => {
      setMatch(p.mapping.map((m) => ({ index: m.index, header: m.header, samples: m.samples, target: m.target, auto: m.target !== 'IGNORE' })));
      setBanner(null);
      setStep(1);
    },
    onError: (e) => setBanner({ status: 'error', title: hasErrorCode(e, 'FILE_TOO_LARGE') ? 'This file is larger than 2 MB.' : errorMessage(e) }),
  });
  const check = useMutation({
    mutationFn: () => postPreview(file!, match, existing),
    onSuccess: (p) => {
      setPreview(p);
      setShow(p.counts.error > 0 ? 'errors' : 'all');
      setBanner(null);
      setStep(2);
    },
    onError: (e) => setBanner({ status: 'error', title: errorMessage(e) }),
  });
  const commit = useMutation({
    mutationFn: () => apiFetch(apiPath(INVENTORY_PATHS.importCommit, { previewId: preview!.previewId }), ProductImportCommitResponse, { method: 'POST' }),
    onSuccess: (r) => {
      setResult(r);
      setStep(3);
      void invalidate();
    },
    onError: (e) => {
      if (hasErrorCode(e, 'IMPORT_PREVIEW_EXPIRED')) {
        setBanner({ status: 'warning', title: 'This check is more than 30 minutes old. Upload the file again.' });
        setStep(0);
      } else if (hasErrorCode(e, 'STALE_RECORD')) {
        setBanner({ status: 'warning', title: 'Someone changed the catalogue while you were checking. Upload the file again.' });
        setStep(0);
      } else setBanner({ status: 'error', title: errorMessage(e) });
    },
  });

  const choose = (f: File | null) => {
    setFile(f);
    if (!f) return;
    if (f.size > PRODUCT_CSV_MAX_BYTES) return setBanner({ status: 'error', title: 'This file is larger than 2 MB.' });
    upload.mutate(f);
  };
  const missing = missingRequired(match);
  const matched = match.filter((m) => m.target !== 'IGNORE' && m.target !== 'EXPORT_ONLY').length;
  const valid = preview ? preview.counts.create + preview.counts.update : 0;
  const isCommitting = commit.isPending;
  const usedBy = (target: ProductCsvColumn) => match.find((m) => m.target === target)?.header;

  const matchColumns: TableColumn<MatchRow>[] = [
    {
      key: 'header',
      header: 'Column in your file',
      width: proportional(1, { minWidth: 200 }),
      renderCell: (m) => (
        <VStack gap={0.5}>
          <Text weight="medium">{m.header}</Text>
          <Text type="supporting" color="secondary" maxLines={1}>
            {m.samples.join(' · ') || '—'}
          </Text>
        </VStack>
      ),
    },
    {
      key: 'target',
      header: 'RepairOS field',
      width: pixel(240),
      renderCell: (m) => (
        <Selector
          label={`RepairOS field for column ${m.header}`}
          isLabelHidden
          size="sm"
          value={m.target === 'EXPORT_ONLY' ? 'IGNORE' : m.target}
          onChange={(v) => {
            const r = retarget(match, m.index, (v ?? 'IGNORE') as ProductCsvTarget);
            setMatch(r.rows);
            if (r.movedFrom) showToast({ body: `“${r.movedFrom}” is now ignored` });
          }}
          options={[
            { value: 'IGNORE', label: 'Ignore' },
            ...PRODUCT_CSV_COLUMNS.map((c) => {
              const other = usedBy(c);
              return { value: c, label: PRODUCT_FIELD_LABELS[c], description: other && other !== m.header ? `Now matched to “${other}”` : undefined };
            }),
          ]}
        />
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: pixel(176),
      renderCell: (m) =>
        m.target === 'EXPORT_ONLY' ? (
          <Badge label="Export only – ignored" />
        ) : m.target === 'IGNORE' ? (
          <Badge label="Ignored" />
        ) : m.auto ? (
          <Badge variant="info" label="Auto-matched" />
        ) : (
          <Badge variant="success" label="Matched" />
        ),
    },
  ];

  const rows = (preview?.rows ?? []).filter((r) => (show === 'errors' ? r.outcome === 'ERROR' : show === 'warnings' ? r.warnings.length > 0 : true));
  const checkColumns: TableColumn<ProductImportPreviewRow & { id: string }>[] = [
    { key: 'row', header: 'Row', width: pixel(64), renderCell: (r) => <Text hasTabularNumbers>{r.rowNumber}</Text> },
    { key: 'outcome', header: 'Outcome', width: pixel(104), renderCell: (r) => <Badge variant={OUTCOME[r.outcome].variant} label={OUTCOME[r.outcome].label} /> },
    { key: 'name', header: 'Name', width: proportional(1, { minWidth: 140 }), renderCell: (r) => <Text>{r.name ?? '—'}</Text> },
    { key: 'sku', header: 'SKU', width: pixel(104), renderCell: (r) => <Text color="secondary">{r.sku ?? '—'}</Text> },
    {
      key: 'details',
      header: 'Changes / problems',
      width: proportional(1, { minWidth: 200 }),
      renderCell: (r) =>
        r.errors.length || r.warnings.length ? (
          <List density="compact" aria-label={`Problems in row ${r.rowNumber}`}>
            {[...r.errors, ...r.warnings].map((e, i) => (
              <ListItem key={i} label={<Text type="supporting">{e.message}</Text>} />
            ))}
          </List>
        ) : (
          <Text type="supporting" color="secondary">
            {r.changedFields.length ? `Changes: ${r.changedFields.join(', ')}` : '—'}
          </Text>
        ),
    },
  ];

  return (
    <Dialog isOpen onOpenChange={(o) => !o && !isCommitting && onClose()} purpose={isCommitting ? 'required' : 'form'} width={840}>
      <DialogHeader title="Import products" onOpenChange={(o) => !o && !isCommitting && onClose()} />
      <VStack gap={5} padding={6}>
        <Stepper activeStep={step} label="Import steps" density="compact">
          <Step step={0} label="Upload" />
          <Step step={1} label="Match columns" />
          <Step step={2} label="Check" />
          <Step step={3} label="Done" />
        </Stepper>
        {banner ? <Banner status={banner.status} title={banner.title} /> : null}
        {step === 0 ? (
          <VStack gap={3}>
            <FileInput
              label="CSV file"
              mode="dropzone"
              accept=".csv,text/csv"
              value={file}
              onChange={(f) => choose(Array.isArray(f) ? (f[0] ?? null) : f)}
              description="UTF-8, comma or semicolon separated, up to 5,000 rows. The first row must contain column names."
              placeholder="Drop a CSV file here or browse"
            />
            {upload.isPending ? <ProgressBar label={`Reading ${file?.name ?? 'the file'}…`} isIndeterminate /> : null}
            <Text type="supporting" color="secondary">
              Exported from RepairDesk, RepairShopr or Square? Upload it as it is; we&apos;ll match the columns.
            </Text>
            <HStack>
              <Button
                label="Download the template (with examples)"
                variant="ghost"
                onClick={() => void downloadFile(INVENTORY_PATHS.importTemplate, 'products-template.csv').catch((e) => showToast({ body: errorMessage(e), type: 'error' }))}
              />
            </HStack>
          </VStack>
        ) : null}
        {step === 1 ? (
          <VStack gap={4}>
            <Text>{`We matched ${matched} of ${countLabel(match.length, 'column')}. Check them, then continue.`}</Text>
            <Table aria-label="Column matching" data={match} idKey={(m) => String(m.index)} columns={matchColumns} density="compact" />
            {missing.map((c) => (
              <Banner key={c} status="error" title={`Match a column to ${PRODUCT_FIELD_LABELS[c]} to continue`} />
            ))}
            <RadioList label="When the SKU already exists" value={existing} onChange={(v) => setExisting(v as ProductImportExistingMode)}>
              <RadioListItem value="update" label="Update the product" description="Changed fields are overwritten. Opening stock is ignored for products with stock history." />
              <RadioListItem value="skip" label="Skip the row" />
            </RadioList>
            <DialogFooter>
              <Button label="Choose another file" variant="ghost" onClick={() => setStep(0)} />
              <Button label="Check rows" variant="primary" isDisabled={missing.length > 0} isLoading={check.isPending} onClick={() => check.mutate()} />
            </DialogFooter>
          </VStack>
        ) : null}
        {step === 2 && preview ? (
          <VStack gap={3}>
            <HStack gap={2} wrap="wrap" aria-label="Check results">
              <Badge variant="success" label={`Create ${preview.counts.create}`} />
              <Badge variant="info" label={`Update ${preview.counts.update}`} />
              <Badge label={`Unchanged ${preview.counts.unchanged}`} />
              {preview.counts.skip ? <Badge label={`Skip ${preview.counts.skip}`} /> : null}
              <Badge variant="error" label={`Errors ${preview.counts.error}`} />
            </HStack>
            {preview.newSuppliers.length || preview.newCategories.length || preview.openingStockRows ? (
              <Text color="secondary">
                {[
                  preview.newSuppliers.length || preview.newCategories.length
                    ? `Creates ${plural(preview.newSuppliers.length, 'supplier')} and ${plural(preview.newCategories.length, 'category', 'categories')}`
                    : null,
                  preview.openingStockRows ? `Adds opening stock to ${plural(preview.openingStockRows, 'product')}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            ) : null}
            {preview.mappingProblems.map((m) => (
              <Banner key={m} status="warning" title={m} />
            ))}
            {valid === 0 && preview.counts.error === 0 ? <Text>Nothing to change: 0 created, 0 updated</Text> : null}
            <SegmentedControl label="Show" size="sm" value={show} onChange={(v) => setShow(v as typeof show)}>
              <SegmentedControlItem value="all" label="All" />
              <SegmentedControlItem value="errors" label="Errors only" />
              <SegmentedControlItem value="warnings" label="Warnings" />
            </SegmentedControl>
            {rows.length ? (
              <Table data={rows.map((r) => ({ ...r, id: String(r.rowNumber) }))} columns={checkColumns} idKey="id" density="compact" aria-label="Import check" />
            ) : (
              <Text color="secondary">No rows to show.</Text>
            )}
            {isCommitting ? <ProgressBar label={`Importing ${plural(valid, 'row')}. This can take up to 20 seconds.`} isIndeterminate /> : null}
            <DialogFooter>
              <Button label="Back to matching" variant="secondary" onClick={() => setStep(1)} isDisabled={isCommitting} />
              <WriteButton
                label={isCommitting ? 'Importing…' : valid === 0 ? 'Nothing to import' : `Import ${valid} valid ${valid === 1 ? 'row' : 'rows'}`}
                variant="primary"
                isDisabled={valid === 0}
                isLoading={isCommitting}
                onClick={() => commit.mutate()}
              />
            </DialogFooter>
          </VStack>
        ) : null}
        {step === 3 && result ? (
          <VStack gap={4} aria-live="polite">
            <HStack gap={2} vAlign="center">
              <Icon icon={CheckCircleIcon} color="success" />
              <Heading level={3}>Products imported</Heading>
            </HStack>
            <Text>{`${result.created} created · ${result.updated} updated · ${result.skipped} skipped · ${result.errors} with errors`}</Text>
            {result.movements ? <Text color="secondary">{`Opening stock added to ${plural(result.movements, 'product')}.`}</Text> : null}
            <DialogFooter>
              {result.errors > 0 && result.errorCsvUrl ? (
                <Button
                  label={`Download ${countLabel(result.errors, 'row')} with errors`}
                  onClick={() => void downloadFile(result.errorCsvUrl!, 'products-errors.csv').catch((e) => showToast({ body: errorMessage(e), type: 'error' }))}
                />
              ) : null}
              <Button label="Close" variant="primary" onClick={onClose} />
            </DialogFooter>
          </VStack>
        ) : null}
      </VStack>
    </Dialog>
  );
}
