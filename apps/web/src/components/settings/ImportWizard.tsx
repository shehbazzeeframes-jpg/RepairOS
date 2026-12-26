'use client';

/*
 * CSV import wizard (spec sprint3 §2.4): Upload → Check → Done. The API parses and checks the file
 * (nothing written), then commits the valid rows in one transaction; error rows can be downloaded.
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { WriteButton } from '@/components/billing/BillingBanner';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { FileInput } from '@astryxdesign/core/FileInput';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { List, ListItem } from '@astryxdesign/core/List';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Step, Stepper } from '@astryxdesign/core/Stepper';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { useToast } from '@/lib/toast';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import {
  ImportCommitResponse,
  ImportPreviewResponse,
  PRICING_PATHS,
  SERVICE_CSV_MAX_BYTES,
  type ImportPreviewRow,
  type ImportRowOutcome,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiRequestError, shopHeaderFor, toApiError } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import { useSession } from '@/lib/shop-context';
import { apiPath, qk3 } from '@/lib/sprint3-queries';
import { apiFetch } from '@/lib/api';
import { countLabel } from '@/lib/plural';

const OUTCOME: Record<ImportRowOutcome, { label: string; variant: 'success' | 'info' | 'neutral' | 'error' }> = {
  CREATE: { label: 'Create', variant: 'success' },
  UPDATE: { label: 'Update', variant: 'info' },
  UNCHANGED: { label: 'Unchanged', variant: 'neutral' },
  ERROR: { label: 'Error', variant: 'error' },
};

/** POST the file as multipart (field `file`) and parse the preview. */
async function postPreview(file: File): Promise<ImportPreviewResponse> {
  const form = new FormData();
  form.append('file', file, file.name);
  let res: Response;
  try {
    res = await fetch(PRICING_PATHS.importPreview, {
      method: 'POST',
      credentials: 'include',
      headers: { Accept: 'application/json', ...shopHeaderFor(PRICING_PATHS.importPreview) },
      body: form,
    });
  } catch {
    throw new ApiRequestError({ statusCode: 0, code: 'NETWORK_ERROR', message: 'Could not reach RepairOS. Check your connection and try again.' });
  }
  if (!res.ok) throw new ApiRequestError(await toApiError(res));
  const parsed = ImportPreviewResponse.safeParse(await res.json());
  if (!parsed.success) throw new ApiRequestError({ statusCode: res.status, code: 'INVALID_RESPONSE', message: 'The server sent a response this app does not understand.' });
  return parsed.data;
}

export function ImportWizard({ onClose }: { onClose: () => void }) {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const [step, setStep] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreviewResponse | null>(null);
  const [show, setShow] = useState<'all' | 'errors'>('errors');
  const [result, setResult] = useState<ImportCommitResponse | null>(null);
  const [banner, setBanner] = useState<{ status: 'error' | 'warning'; title: string } | null>(null);
  const money = (m: number) => formatMoney(m, { currency: shop.currency, locale: shop.locale });

  const check = useMutation({
    mutationFn: postPreview,
    onSuccess: (p) => {
      setPreview(p);
      setShow(p.counts.error > 0 ? 'errors' : 'all');
      setStep(1);
      setBanner(null);
    },
    onError: (e) => setBanner({ status: 'error', title: hasErrorCode(e, 'FILE_TOO_LARGE') ? 'This file is larger than 2 MB.' : errorMessage(e) }),
  });
  const commit = useMutation({
    mutationFn: () => apiFetch(apiPath(PRICING_PATHS.importCommit, { previewId: preview!.previewId }), ImportCommitResponse, { method: 'POST' }),
    onSuccess: (r) => {
      setResult(r);
      setStep(2);
      void client.invalidateQueries({ queryKey: qk3.priceList(shop.id) });
    },
    onError: (e) => {
      if (hasErrorCode(e, 'IMPORT_PREVIEW_EXPIRED')) {
        setBanner({ status: 'warning', title: 'This check is more than 30 minutes old. Upload the file again.' });
        setStep(0);
      } else if (hasErrorCode(e, 'STALE_RECORD')) {
        setBanner({ status: 'warning', title: 'Someone changed the price list while you were checking. Upload the file again to see the changes.' });
        setStep(0);
      } else setBanner({ status: 'error', title: errorMessage(e) });
    },
  });

  const choose = (f: File | null) => {
    setFile(f);
    if (!f) return;
    if (f.size > SERVICE_CSV_MAX_BYTES) return setBanner({ status: 'error', title: 'This file is larger than 2 MB.' });
    check.mutate(f);
  };
  const valid = preview ? preview.counts.create + preview.counts.update : 0;
  const rows = (preview?.rows ?? []).filter((r) => show === 'all' || r.outcome === 'ERROR');
  const columns: TableColumn<ImportPreviewRow & { id: string }>[] = [
    { key: 'rowNumber', header: 'Row', width: pixel(64), renderCell: (r) => <Text hasTabularNumbers>{r.rowNumber}</Text> },
    { key: 'outcome', header: 'Outcome', width: pixel(110), renderCell: (r) => <Badge variant={OUTCOME[r.outcome].variant} label={OUTCOME[r.outcome].label} /> },
    { key: 'name', header: 'Name', width: proportional(160, { minWidth: 140 }), renderCell: (r) => <Text>{r.name ?? '—'}</Text> },
    { key: 'appliesTo', header: 'Applies to', width: proportional(140, { minWidth: 120 }), renderCell: (r) => <Text>{r.appliesToLabel ?? '—'}</Text> },
    { key: 'price', header: 'Price', width: pixel(100), align: 'end', renderCell: (r) => <Text hasTabularNumbers>{r.priceMinor === null ? '—' : money(r.priceMinor)}</Text> },
    {
      key: 'details',
      header: show === 'errors' ? 'Problems' : 'Changes / problems',
      width: proportional(220, { minWidth: 180 }),
      renderCell: (r) =>
        r.errors.length ? (
          <List density="compact" aria-label={`Problems in row ${r.rowNumber}`}>
            {r.errors.map((e, i) => (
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

  const isCommitting = commit.isPending;
  return (
    <Dialog isOpen onOpenChange={(o) => !o && !isCommitting && onClose()} purpose={isCommitting ? 'required' : 'form'} width={840}>
      <DialogHeader title="Import services" onOpenChange={(o) => !o && !isCommitting && onClose()} />
      <VStack gap={5} padding={6}>
        <Stepper activeStep={step} label="Import steps" density="compact" onStepClick={(i) => (step === 1 && i === 0 ? setStep(0) : undefined)}>
          <Step step={0} label="Upload" />
          <Step step={1} label="Check" />
          <Step step={2} label="Done" />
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
              description="UTF-8, comma or semicolon separated, up to 5,000 rows."
              placeholder="Drop a CSV file here or browse"
            />
            {check.isPending ? <ProgressBar label={`Checking ${file?.name ?? 'the file'}…`} isIndeterminate /> : null}
            <HStack>
              <Button
                label="Download the template (with examples)"
                variant="ghost"
                onClick={() =>
                  void downloadFile(PRICING_PATHS.importTemplate, 'price-list-template.csv').catch((e) =>
                    showToast({ body: errorMessage(e), type: 'error' }),
                  )
                }
              />
            </HStack>
          </VStack>
        ) : null}
        {step === 1 && preview ? (
          <VStack gap={3}>
            <HStack gap={2} wrap="wrap" aria-label="Check results">
              <Badge variant="success" label={`Create ${preview.counts.create}`} />
              <Badge variant="info" label={`Update ${preview.counts.update}`} />
              <Badge label={`Unchanged ${preview.counts.unchanged}`} />
              <Badge variant="error" label={`Errors ${preview.counts.error}`} />
            </HStack>
            {preview.unknownColumns.length ? (
              <Banner status="info" title={`Unknown columns ignored: ${preview.unknownColumns.join(', ')}`} />
            ) : null}
            {valid === 0 && preview.counts.error === 0 ? <Text>{`Nothing to change: 0 created, 0 updated`}</Text> : null}
            <SegmentedControl label="Show" size="sm" value={show} onChange={(v) => setShow(v as 'all' | 'errors')}>
              <SegmentedControlItem value="all" label="All" />
              <SegmentedControlItem value="errors" label="Errors only" />
            </SegmentedControl>
            {rows.length ? (
              <Table data={rows.map((r) => ({ ...r, id: String(r.rowNumber) }))} columns={columns} idKey="id" density="compact" aria-label="Import check" />
            ) : (
              <Text color="secondary">{show === 'errors' ? 'No rows with errors.' : 'No rows.'}</Text>
            )}
            <Text type="supporting" color="secondary">
              Rows with errors are skipped. You can download them after importing.
            </Text>
            <HStack gap={2} hAlign="end" wrap="wrap">
              <Button label="Choose another file" variant="secondary" onClick={() => setStep(0)} isDisabled={isCommitting} />
              <WriteButton
                label={isCommitting ? 'Importing…' : valid === 0 ? 'Nothing to import' : `Import ${valid} valid ${valid === 1 ? 'row' : 'rows'}`}
                variant="primary"
                isDisabled={valid === 0}
                isLoading={isCommitting}
                onClick={() => commit.mutate()}
              />
            </HStack>
          </VStack>
        ) : null}
        {step === 2 && result ? (
          <VStack gap={4}>
            <EmptyState
              icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />}
              title="Price list updated"
              description={`${result.created} created · ${result.updated} updated · ${result.skipped} skipped`}
            />
            <HStack gap={2} hAlign="end" wrap="wrap">
              {result.skipped > 0 && result.errorCsvUrl ? (
                <Button
                  label={`Download ${countLabel(result.skipped, 'row')} with errors`}
                  onClick={() =>
                    void downloadFile(result.errorCsvUrl!, 'price-list-errors.csv').catch((e) =>
                      showToast({ body: errorMessage(e), type: 'error' }),
                    )
                  }
                />
              ) : null}
              <Button label="Close" variant="primary" onClick={onClose} />
            </HStack>
          </VStack>
        ) : null}
      </VStack>
    </Dialog>
  );
}
