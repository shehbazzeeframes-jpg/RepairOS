'use client';

/*
 * Shared import pieces (spec sprint7 §0.1, §8.7, §8.8, §8.11): status badge, progress card, done view, undo dialog.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@/lib/toast';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline';
import {
  ImportUndoBlocker,
  importErrorsFilename,
  type ImportBatchDetail,
  type ImportBatchStatus,
  type ImportBatchSummary,
  type ImportUndoState,
} from '@repairos/contracts';
import { z } from 'zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type Ref } from 'react';
import { WriteButton } from '@/components/billing/BillingBanner';
import { isApiRequestError } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { errorMessage } from '@/lib/errors';
import { cancelBatch, errorsCsvPath, fetchBatch, importsKeys, n, resumeBatch, retryBatch, undoBatch } from '@/lib/imports-api';
import { countLabel, pluralNoun } from '@/lib/plural';
import { useSession } from '@/lib/shop-context';
import { openSupport } from '@/lib/support';

type BadgeVariant = 'info' | 'success' | 'warning' | 'error' | 'neutral';

export const BATCH_STATUS: Record<ImportBatchStatus, { label: string; variant: BadgeVariant }> = {
  QUEUED: { label: 'Waiting', variant: 'neutral' },
  RUNNING: { label: 'Importing', variant: 'info' },
  COMPLETED: { label: 'Imported', variant: 'success' },
  COMPLETED_WITH_ERRORS: { label: 'Imported with errors', variant: 'warning' },
  FAILED: { label: 'Stopped', variant: 'error' },
  UNDOING: { label: 'Undoing…', variant: 'info' },
  UNDONE: { label: 'Undone', variant: 'neutral' },
};

/** `details` of 409 IMPORT_UNDO_BLOCKED / IMPORT_UNDO_EXPIRED (sprint7-import-api-notes). */
const UndoBlockedDetails = z.object({ blockers: z.array(ImportUndoBlocker).optional(), until: z.string().nullable().optional() });

export function ImportBatchStatusBadge({ batch }: { batch: Pick<ImportBatchSummary, 'status' | 'undoneAt'> }) {
  if (batch.undoneAt) return <Badge variant="neutral" label="Undone" />;
  const s = BATCH_STATUS[batch.status];
  return <Badge variant={s.variant} label={s.label} />;
}

export const kindNoun = (b: Pick<ImportBatchSummary, 'kind'>, count = 2) =>
  pluralNoun(count, b.kind === 'customers' ? 'customer' : 'open repair');

/** "2 Jan 2027" in the shop's zone. */
export function shopDate(iso: string, locale: string, timeZone: string, withYear = true): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone }).format(new Date(iso));
}

export function ImportProgressCard({ batch }: { batch: ImportBatchSummary }) {
  const { shop } = useSession();
  const loc = shop.locale;
  // Screen readers hear at most one update every 10 s.
  const [spoken, setSpoken] = useState(batch.progressRows);
  const last = useRef(0);
  useEffect(() => {
    if (Date.now() - last.current >= 10_000) {
      last.current = Date.now();
      setSpoken(batch.progressRows);
    }
  }, [batch.progressRows]);
  const undoing = batch.status === 'UNDOING';
  return (
    <VStack gap={4}>
      <HStack gap={2} vAlign="center">
        <Heading level={2}>{undoing ? 'Undoing the import' : `Importing ${kindNoun(batch)}`}</Heading>
        <ImportBatchStatusBadge batch={batch} />
      </HStack>
      {batch.status === 'QUEUED' || undoing ? (
        <ProgressBar label={undoing ? 'Undoing…' : 'Waiting to start…'} isIndeterminate />
      ) : (
        <ProgressBar
          label="Import progress"
          value={batch.progressRows}
          max={Math.max(batch.rowCount, 1)}
          hasValueLabel
          formatValueLabel={(v, m) => `${n(v, loc)} of ${countLabel(m, 'row', loc)}`}
        />
      )}
      {undoing ? null : (
        <Text aria-live="polite">{`${n(spoken, loc)} of ${countLabel(batch.rowCount, 'row', loc)} imported.`}</Text>
      )}
      <Text type="supporting" color="secondary">
        You can leave this page. The import keeps running, and we&apos;ll email you when it&apos;s done. <Link href="/settings/imports">Imports history</Link>
      </Text>
    </VStack>
  );
}

function useResume(batch: ImportBatchSummary) {
  const { shop } = useSession();
  const qc = useQueryClient();
  const showToast = useToast();
  return useMutation({
    mutationFn: () => resumeBatch(batch.id),
    onSuccess: () => qc.invalidateQueries({ queryKey: importsKeys.all(shop.id) }),
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
}

export function ResumeButton({ batch }: { batch: ImportBatchSummary }) {
  const resume = useResume(batch);
  return <WriteButton label="Resume" variant="primary" isLoading={resume.isPending} onClick={() => resume.mutate()} />;
}

export function DownloadErrorsButton({ batch, label }: { batch: ImportBatchSummary; label?: string }) {
  const { shop } = useSession();
  const qc = useQueryClient();
  const showToast = useToast();
  const [busy, setBusy] = useState(false);
  // Review S5 / N7: the error rows are deleted 7 days after the import; the CSV is then 410 IMPORT_ERRORS_PURGED.
  if (batch.errorsPurged) return null;
  return (
    <Button
      label={busy ? 'Preparing CSV…' : (label ?? 'Download errors')}
      variant="secondary"
      isLoading={busy}
      onClick={() => {
        setBusy(true);
        void downloadFile(batch.errorCsvUrl ?? errorsCsvPath(batch.id), importErrorsFilename(batch.kind, new Date().toISOString().slice(0, 10)))
          .then((name) => showToast({ body: `Downloaded ${name}` }))
          .catch((e) => {
            showToast({ body: errorMessage(e), type: 'error' });
            // Purged since the page loaded: re-read so the button gives way to `errorsNote`.
            if (isApiRequestError(e) && e.body.code === 'IMPORT_ERRORS_PURGED') void qc.invalidateQueries({ queryKey: importsKeys.all(shop.id) });
          })
          .finally(() => setBusy(false));
      }}
    />
  );
}

export function undoUntilText(batch: ImportBatchDetail, locale: string, timeZone: string): string | null {
  return batch.undo.allowed && batch.undo.until ? `You can undo this import until ${shopDate(batch.undo.until, locale, timeZone)} in Settings → Imports.` : null;
}

export function ImportDone({ batch, headingRef, onImportAnother }: { batch: ImportBatchDetail; headingRef?: Ref<HTMLHeadingElement>; onImportAnother?: () => void }) {
  const { shop } = useSession();
  const loc = shop.locale;
  const isTickets = batch.kind === 'tickets';
  const undo = undoUntilText(batch, loc, shop.timezone);
  if (batch.status === 'FAILED') {
    const at = batch.progressRows;
    return (
      <VStack gap={4}>
        <Heading level={2} ref={headingRef} tabIndex={-1}>
          The import stopped
        </Heading>
        <Banner
          status="error"
          title={`The import stopped at row ${n(at, loc)}`}
          description={`${at === 1 ? 'The first row is' : `The first ${n(at, loc)} rows are`} imported. Resume to continue from there.`}
          endContent={
            <HStack gap={2}>
              {batch.canResume ? <ResumeButton batch={batch} /> : null}
              <Button label="Contact support" variant="ghost" onClick={() => openSupport({ topic: 'IMPORT_HELP' })} />
            </HStack>
          }
        />
      </VStack>
    );
  }
  const withErrors = batch.status === 'COMPLETED_WITH_ERRORS' && batch.errorCount > 0;
  const imported = batch.createdCount;
  const title = isTickets
    ? `${countLabel(imported, 'open repair', loc)} imported${withErrors ? `, ${countLabel(batch.errorCount, 'row', loc)} left out` : ''}`
    : `${countLabel(imported + batch.updatedCount, 'customer', loc)} imported${withErrors ? `, ${countLabel(batch.errorCount, 'row', loc)} left out` : ''}`;
  return (
    <VStack gap={4} hAlign="start">
      <HStack gap={2} vAlign="center">
        <Icon icon={withErrors ? ExclamationTriangleIcon : CheckCircleIcon} size="lg" color={withErrors ? 'warning' : 'success'} />
        <Heading level={2} ref={headingRef} tabIndex={-1}>
          {title}
        </Heading>
      </HStack>
      <BatchCounts batch={batch} />
      {withErrors ? (
        <Text type="supporting" color="secondary">
          Fix them in the file and import it again. Rows already imported are skipped.
        </Text>
      ) : null}
      {isTickets ? (
        <Text type="supporting" color="secondary">
          Deposits paid before RepairOS show on each ticket. Record them at checkout as “Paid before RepairOS”.
        </Text>
      ) : null}
      <HStack gap={2} wrap="wrap">
        <Button
          label={isTickets ? 'View imported repairs' : 'View customers'}
          variant="primary"
          href={`${isTickets ? '/tickets' : '/customers'}?importBatchId=${encodeURIComponent(batch.id)}`}
        />
        {withErrors && !batch.errorsPurged ? <DownloadErrorsButton batch={batch} label={`Download ${countLabel(batch.errorCount, 'row', loc)} with errors`} /> : null}
        {onImportAnother ? <Button label="Import another file" variant="secondary" onClick={onImportAnother} /> : null}
        <Button label="Imports history" variant="ghost" href="/settings/imports" />
      </HStack>
      {withErrors && batch.errorsNote ? (
        <Text type="supporting" color="secondary">
          {batch.errorsNote}
        </Text>
      ) : null}
      {undo ? (
        <Text type="supporting" color="secondary">
          {undo}
        </Text>
      ) : null}
    </VStack>
  );
}

export function BatchCounts({ batch }: { batch: ImportBatchSummary }) {
  const { shop } = useSession();
  const loc = shop.locale;
  if (batch.kind === 'tickets') {
    return (
      <MetadataList label={{ position: 'start', width: 200 }}>
        {batch.ticketNumbers ? <MetadataListItem label="Tickets">{`${batch.ticketNumbers.fromLabel} to ${batch.ticketNumbers.toLabel}`}</MetadataListItem> : null}
        <MetadataListItem label="New customers">{n(batch.customersCreatedCount, loc)}</MetadataListItem>
        <MetadataListItem label="Skipped">{n(batch.skippedCount, loc)}</MetadataListItem>
        <MetadataListItem label="Errors">{n(batch.errorCount, loc)}</MetadataListItem>
      </MetadataList>
    );
  }
  return (
    <MetadataList label={{ position: 'start', width: 200 }}>
      <MetadataListItem label="Customers created">{n(batch.createdCount, loc)}</MetadataListItem>
      <MetadataListItem label="Devices added">{n(batch.devicesCreatedCount, loc)}</MetadataListItem>
      <MetadataListItem label="Filled in">{n(batch.updatedCount, loc)}</MetadataListItem>
      <MetadataListItem label="Skipped (already in RepairOS)">{n(batch.skippedCount, loc)}</MetadataListItem>
      {batch.mergedCount > 0 ? <MetadataListItem label="Merged rows">{n(batch.mergedCount, loc)}</MetadataListItem> : null}
      <MetadataListItem label="Errors">{n(batch.errorCount, loc)}</MetadataListItem>
    </MetadataList>
  );
}

// ---------- Undo (§8.11) ----------

/** The undo dialog's description (exported for the copy tests). */
export function undoDescription(b: Pick<ImportBatchDetail, 'kind' | 'undo' | 'ticketNumbers'>, loc: string): string {
  const d = b.undo.deletes;
  if (b.kind === 'tickets') {
    const range = b.ticketNumbers ? ` (${b.ticketNumbers.fromLabel} to ${b.ticketNumbers.toLabel})` : '';
    return `This permanently deletes the ${countLabel(d.tickets, 'ticket', loc)}${range} and the ${countLabel(d.customers, 'customer', loc)} this import created.${b.ticketNumbers ? ` The next new ticket will be ${b.ticketNumbers.fromLabel} again.` : ''} Nothing else in your shop changes. This can't be reversed.`;
  }
  return `This permanently deletes the ${countLabel(d.customers, 'customer', loc)} and ${countLabel(d.devices, 'device', loc)} this import created. Details it filled in on existing customers stay as they are. Nothing else in your shop changes. This can't be reversed.`;
}

/**
 * Opens on a fresh `GET /api/imports/:id` (the undo block can change any minute). Allowed → AlertDialog; blocked →
 * info Dialog with the reasons; a race (`IMPORT_UNDO_BLOCKED`) switches to the blocked view.
 */
export function UndoImportDialog({ batchId, onClose }: { batchId: string; onClose: () => void }) {
  const { shop } = useSession();
  const qc = useQueryClient();
  const showToast = useToast();
  const check = useQuery({
    queryKey: [...importsKeys.all(shop.id), 'undo-check', batchId],
    queryFn: () => fetchBatch(batchId),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const batch = check.data ?? null;
  const [raceBlocked, setRaceBlocked] = useState<ImportUndoState | null>(null);
  const [stale, setStale] = useState(false);
  const loadError = check.error;
  const load = () => {
    setStale(false);
    setRaceBlocked(null);
    void check.refetch();
  };
  const blocked = raceBlocked ?? (batch && !batch.undo.allowed ? batch.undo : null);
  const undo = useMutation({
    mutationFn: (b: ImportBatchDetail) => undoBatch(b.id, b.version),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: importsKeys.all(shop.id) });
      onClose();
    },
    onError: (e) => {
      if (isApiRequestError(e) && (e.body.code === 'IMPORT_UNDO_BLOCKED' || e.body.code === 'IMPORT_UNDO_EXPIRED')) {
        const d = UndoBlockedDetails.safeParse(e.body.details);
        const until = (d.success ? d.data.until : null) ?? batch?.undo.until ?? null;
        const blockers =
          d.success && d.data.blockers?.length ? d.data.blockers : [{ code: 'EXPIRED' as const, count: 1, text: e.body.message, examples: [] }];
        setRaceBlocked({ allowed: false, until, blockers, deletes: batch?.undo.deletes ?? { customers: 0, devices: 0, tickets: 0 } });
      } else if (isApiRequestError(e) && e.body.code === 'STALE_RECORD') setStale(true);
      else showToast({ body: errorMessage(e), type: 'error' });
    },
  });

  if (loadError) {
    return (
      <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="info" width={520}>
        <DialogHeader title="Couldn't check this import" onOpenChange={(o) => !o && onClose()} />
        <VStack gap={4} padding={6}>
          <Text>{errorMessage(loadError)}</Text>
          <HStack gap={2} hAlign="end">
            <Button label="Close" variant="ghost" onClick={onClose} />
            <Button label="Try again" variant="primary" onClick={load} />
          </HStack>
        </VStack>
      </Dialog>
    );
  }
  if (!batch) return null;
  if (blocked) {
    const expired = blocked.blockers.some((b) => b.code === 'EXPIRED');
    return (
      <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="info" width={520}>
        <DialogHeader title="This import can't be undone" onOpenChange={(o) => !o && onClose()} />
        <VStack gap={4} padding={6}>
          <Text>
            {expired
              ? `Undo was available until ${blocked.until ? shopDate(blocked.until, shop.locale, shop.timezone) : 'seven days after the import'}.`
              : 'Some of what it created has been used since, so undoing it would delete real work.'}
          </Text>
          <List hasDividers aria-label="Reasons">
            {blocked.blockers.map((r) => (
              <ListItem
                key={r.code}
                label={r.text}
                description={
                  r.examples.length ? (
                    <HStack gap={2} wrap="wrap">
                      {r.examples.map((x) => (
                        <Link key={x.id} href={x.href} target="_blank">
                          {x.label}
                        </Link>
                      ))}
                    </HStack>
                  ) : undefined
                }
              />
            ))}
          </List>
          <Text type="supporting" color="secondary">
            You can still archive or erase customers one by one on their pages.
          </Text>
          <HStack hAlign="end">
            <Button label="Close" variant="primary" onClick={onClose} />
          </HStack>
        </VStack>
      </Dialog>
    );
  }
  if (stale && !check.isFetching) {
    return (
      <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="info" width={520}>
        <DialogHeader title="This import changed" onOpenChange={(o) => !o && onClose()} />
        <VStack gap={4} padding={6}>
          <Text>This import changed. Check it again.</Text>
          <HStack gap={2} hAlign="end">
            <Button label="Close" variant="ghost" onClick={onClose} />
            <Button label="Reload" variant="primary" onClick={load} />
          </HStack>
        </VStack>
      </Dialog>
    );
  }
  return (
    <AlertDialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title="Undo this import?"
      description={undoDescription(batch, shop.locale)}
      actionLabel={undo.isPending ? 'Starting…' : 'Undo import'}
      actionVariant="destructive"
      isActionLoading={undo.isPending}
      onAction={() => undo.mutate(batch)}
    />
  );
}

/** Toasts once when a batch goes UNDOING → undone (§8.11). */
export function useUndoneToast(batch: ImportBatchSummary | undefined) {
  const showToast = useToast();
  const { shop } = useSession();
  const prev = useRef<ImportBatchSummary | undefined>(undefined);
  useEffect(() => {
    const p = prev.current;
    prev.current = batch;
    if (p && batch && p.status === 'UNDOING' && batch.status === 'UNDONE') {
      showToast({ body: `Import undone: ${countLabel(batch.createdCount, kindNoun(batch, 1), shop.locale)} removed` });
    }
  }, [batch, shop.locale, showToast]);
}

// ---------- Stuck batches (review S5) ----------

/** `details` of 409 IMPORT_NOT_STUCK. */
const NotStuckDetails = z.object({ stuckAfterMinutes: z.number().int().optional() });

/** What "Cancel" does, by where the batch was (sprint7-import-api-notes "Stuck batches"). */
export function cancelOutcome(batch: Pick<ImportBatchDetail, 'status' | 'kind'>): { title: string; description: string; actionLabel: string } {
  if (batch.status === 'UNDOING') {
    return {
      title: 'Cancel the undo?',
      description:
        "The undo stops. If nothing was deleted yet, the import stays as it was and you can try the undo again. If deleting had started, what was already deleted stays deleted and the rest is kept. This can't be reversed.",
      actionLabel: 'Cancel undo',
    };
  }
  return {
    title: 'Cancel this import?',
    description: `The import stops and your shop is free for other imports. ${batch.kind === 'customers' ? 'Customers' : 'Repairs'} already imported stay. You can resume it later from this page to import the rest.`,
    actionLabel: 'Cancel import',
  };
}

/**
 * Review S5: a batch that hasn't moved for 10 minutes (undo: 15) is `stuck`. Owner and Manager (the page needs
 * `data.import`) can send it again (**Try again**) or stop it (**Cancel**, behind a confirm that explains the outcome).
 * `canRetry` / `canCancel` are false in a read-only shop; the WriteButtons explain that too.
 */
export function StuckImportBanner({ batch }: { batch: ImportBatchDetail }) {
  const { shop } = useSession();
  const qc = useQueryClient();
  const showToast = useToast();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const onDone = (d: ImportBatchDetail) => {
    qc.setQueryData(importsKeys.batch(shop.id, d.id), d);
    void qc.invalidateQueries({ queryKey: importsKeys.all(shop.id) });
  };
  const onError = (e: unknown) => {
    const d = isApiRequestError(e) && e.body.code === 'IMPORT_NOT_STUCK' ? NotStuckDetails.safeParse(e.body.details) : null;
    const minutes = d?.success && d.data.stuckAfterMinutes !== undefined ? String(d.data.stuckAfterMinutes) : undefined;
    showToast({ body: errorMessage(e, { minutes }), type: 'error' });
    // Moving again, or already stopped: show where it is now.
    void qc.invalidateQueries({ queryKey: importsKeys.all(shop.id) });
  };
  const retry = useMutation({
    mutationFn: () => retryBatch(batch.id),
    onSuccess: (d) => {
      onDone(d);
      showToast({ body: d.status === 'UNDOING' ? 'Undo started again' : 'Import started again' });
    },
    onError,
  });
  const cancel = useMutation({
    mutationFn: () => cancelBatch(batch.id),
    onSuccess: (d) => {
      setConfirmCancel(false);
      onDone(d);
      showToast({ body: batch.status === 'UNDOING' ? 'Undo cancelled' : 'Import cancelled' });
    },
    onError: (e) => {
      setConfirmCancel(false);
      onError(e);
    },
  });
  const undoing = batch.status === 'UNDOING';
  const outcome = cancelOutcome(batch);
  const busy = retry.isPending || cancel.isPending;
  return (
    <>
      <Banner
        status="warning"
        title={undoing ? "This undo hasn't moved for a while." : "This import hasn't moved for a while."}
        description={
          batch.canRetry || batch.canCancel
            ? `Try again to send it on its way. Nothing is done twice. Or cancel it to free your shop for other imports.`
            : 'It may have stopped. Contact support if it stays like this.'
        }
        endContent={
          <HStack gap={2} wrap="wrap">
            {batch.canRetry ? <WriteButton label="Try again" variant="primary" size="sm" isLoading={retry.isPending} isDisabled={busy} onClick={() => retry.mutate()} /> : null}
            {batch.canCancel ? <WriteButton label="Cancel" variant="secondary" size="sm" isDisabled={busy} onClick={() => setConfirmCancel(true)} /> : null}
          </HStack>
        }
      />
      <AlertDialog
        isOpen={confirmCancel}
        onOpenChange={(o) => !cancel.isPending && setConfirmCancel(o)}
        title={outcome.title}
        description={outcome.description}
        actionLabel={cancel.isPending ? 'Cancelling…' : outcome.actionLabel}
        cancelLabel="Keep it"
        actionVariant="destructive"
        isActionLoading={cancel.isPending}
        width={480}
        onAction={() => cancel.mutate()}
      />
    </>
  );
}
