'use client';

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { FileInput } from '@astryxdesign/core/FileInput';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { List, ListItem } from '@astryxdesign/core/List';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Text } from '@astryxdesign/core/Text';
import { Thumbnail } from '@astryxdesign/core/Thumbnail';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ArrowPathIcon,
  CameraIcon,
  ExclamationCircleIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import { useEffect, useImperativeHandle, useReducer, useRef, useState, type Ref } from 'react';
import { isTypingTarget } from '@/lib/focus';
import {
  PHOTO_ACCEPT,
  PHOTO_MAX_EDGE,
  PHOTO_UPLOAD_BUDGET,
  shrinkToBudget,
  PHOTOS_PER_TICKET,
  fitWithin,
  hasUnfinishedUploads,
  runUpload,
  uploadReducer,
  uploadSummary,
  validatePhotoFiles,
  type RejectedFile,
  type UploadItem,
  type UploadStatus,
  type UploadTransport,
} from '@/lib/upload-queue';

/** Two at a time: quick on shop Wi-Fi without starving the rest of the page. */
const CONCURRENCY = 2;

/**
 * Prepares a photo in the browser (PH1.2): at most 2560 px on the long edge, re-encoded as JPEG and shrunk until it
 * is under the upload budget (contracts PHOTO_UPLOAD_TARGET_BYTES, so a request stays under 4 MB on serverless
 * hosts). A small JPEG that already fits goes up untouched. If the browser can't decode the file, the original goes
 * up and the server decides.
 */
export async function preparePhoto(file: File): Promise<Blob> {
  if (typeof createImageBitmap === 'undefined' || typeof document === 'undefined') return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
      const fits = fitWithin(bitmap.width, bitmap.height, PHOTO_MAX_EDGE);
      if (!fits.scaled && file.type === 'image/jpeg' && file.size <= PHOTO_UPLOAD_BUDGET) return file;
      const out = await shrinkToBudget((maxEdge, quality) => {
        const size = fitWithin(bitmap.width, bitmap.height, maxEdge);
        const canvas = document.createElement('canvas');
        canvas.width = size.width;
        canvas.height = size.height;
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0, size.width, size.height);
        return new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', quality));
      });
      return out ?? file;
    } finally {
      bitmap.close();
    }
  } catch {
    return file;
  }
}

const STATUS_TEXT: Record<UploadStatus, string> = {
  queued: 'Waiting…',
  uploading: 'Uploading',
  processing: 'Processing…',
  done: 'Added',
  failed: 'Failed',
};

export interface UploadDropzoneProps<R> {
  transport: UploadTransport<R>;
  /** Photos already on the ticket (the 20 limit counts them). */
  alreadyOnTicket: number;
  onUploaded?: (result: R, item: UploadItem<R>) => void;
  /** Listen for pasted images anywhere on the page outside fields (desktop). Default true. */
  isPasteEnabled?: boolean;
  /** Check-in: shows "Photos upload after you create the ticket" etc. */
  description?: string;
  isDisabled?: boolean;
  /** Injected in tests/prototypes; defaults to `preparePhoto`. */
  prepare?: (file: File) => Promise<Blob>;
  /** Called whenever unfinished work starts/stops, so the page can guard navigation. */
  onBusyChange?: (busy: boolean) => void;
  /** Check-in: hand the files that are not uploaded yet to the ticket's background queue on Create. */
  controlRef?: Ref<UploadDropzoneControl>;
  /** Text after "n of 20 left". */
  hint?: string;
}

export interface UploadDropzoneControl {
  /** Stops and removes every unfinished upload and returns its file (failed ones included). */
  takeUnfinished(): File[];
}

/**
 * Photo upload (spec sprint3 §5.2): Take photo (camera on phone/tablet), drag-drop or browse
 * (Astryx FileInput dropzone), paste; one row per file with progress, Retry and Remove.
 */
export function UploadDropzone<R>({
  transport,
  alreadyOnTicket,
  onUploaded,
  isPasteEnabled = true,
  description,
  isDisabled,
  prepare = preparePhoto,
  onBusyChange,
  controlRef,
  hint = 'JPEG, PNG or WebP up to 15 MB',
}: UploadDropzoneProps<R>) {
  const [items, dispatch] = useReducer(uploadReducer<R>, []);
  const [slots, bump] = useReducer((n: number) => n + 1, 0);
  const [rejected, setRejected] = useState<RejectedFile[]>([]);
  const files = useRef(new Map<string, File>());
  const running = useRef(new Set<string>());
  const controllers = useRef(new Map<string, AbortController>());
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  });
  useImperativeHandle(controlRef, () => ({
    takeUnfinished() {
      const out: File[] = [];
      for (const i of itemsRef.current) {
        if (i.status === 'done') continue;
        controllers.current.get(i.id)?.abort();
        const f = files.current.get(i.id);
        if (f) out.push(f);
        files.current.delete(i.id);
        dispatch({ type: 'remove', id: i.id });
      }
      return out;
    },
  }));
  const cameraRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  const inQueue = items.filter((i) => i.status !== 'failed' && i.status !== 'done').length;
  const room = PHOTOS_PER_TICKET - alreadyOnTicket - inQueue;
  const atLimit = room <= 0;

  const addFiles = (list: readonly File[]) => {
    const { accepted, rejected: bad } = validatePhotoFiles(list, {
      alreadyOnTicket: alreadyOnTicket + inQueue,
    });
    setRejected(bad);
    if (accepted.length === 0) return;
    dispatch({
      type: 'add',
      items: accepted.map((f) => {
        const id = `up_${++seq.current}`;
        files.current.set(id, f);
        return {
          id,
          name: f.name || 'Pasted photo',
          size: f.size,
          previewUrl:
            typeof URL.createObjectURL === 'function' ? URL.createObjectURL(f) : undefined,
        };
      }),
    });
  };
  const addRef = useRef(addFiles);
  useEffect(() => {
    addRef.current = addFiles;
  });

  // Start queued items, CONCURRENCY at a time.
  useEffect(() => {
    const free = CONCURRENCY - running.current.size;
    const next = items
      .filter((i) => i.status === 'queued' && !running.current.has(i.id))
      .slice(0, free);
    for (const item of next) {
      const file = files.current.get(item.id);
      if (!file) continue;
      running.current.add(item.id);
      const controller = new AbortController();
      controllers.current.set(item.id, controller);
      void (async () => {
        const body = await prepare(file);
        if (!controller.signal.aborted)
          await runUpload(
            { ...item, type: file.type },
            body,
            transport,
            (a) => {
              if (controller.signal.aborted) return;
              dispatch(a);
              if (a.type === 'done')
                onUploaded?.(a.result, { ...item, status: 'done', result: a.result });
            },
            controller.signal,
          );
        controllers.current.delete(item.id);
        running.current.delete(item.id);
        bump(); // a slot is free: look for the next queued item
      })();
    }
  }, [items, slots, prepare, transport, onUploaded]);

  const busy = hasUnfinishedUploads(items);
  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);
  // PH1.3: leaving with uploads in flight asks to stay.
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  // Paste a screenshot/photo anywhere outside a field.
  useEffect(() => {
    if (!isPasteEnabled || isDisabled) return;
    const onPaste = (e: ClipboardEvent) => {
      if (isTypingTarget(e.target)) return;
      const pasted = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
      if (pasted.length === 0) return;
      e.preventDefault();
      addRef.current(pasted);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [isPasteEnabled, isDisabled]);

  const summary = uploadSummary(items);
  const pending = items.filter((i) => i.status !== 'done');

  return (
    <VStack gap={3}>
      <HStack gap={2} wrap="wrap" vAlign="center">
        <Button
          label="Take photo"
          variant="secondary"
          icon={<Icon icon={CameraIcon} />}
          isDisabled={isDisabled || atLimit}
          tooltip={atLimit ? `${PHOTOS_PER_TICKET} photos per ticket` : undefined}
          onClick={() => cameraRef.current?.click()}
        />
        <VisuallyHidden>
          {/* The rear camera on phones/tablets (PH1.1); Astryx FileInput has no `capture`. */}
          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            multiple
            tabIndex={-1}
            aria-hidden
            onChange={(e) => {
              addFiles([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
        </VisuallyHidden>
        <Text type="supporting" color="secondary">
          {atLimit
            ? `${PHOTOS_PER_TICKET} photos per ticket`
            : `${room} of ${PHOTOS_PER_TICKET} left · ${hint}`}
        </Text>
      </HStack>
      <FileInput
        label="Add photos"
        isLabelHidden
        mode="dropzone"
        isMultiple
        accept={PHOTO_ACCEPT}
        value={null}
        isDisabled={isDisabled || atLimit}
        disabledMessage={atLimit ? `${PHOTOS_PER_TICKET} photos per ticket` : undefined}
        placeholder="Drop photos here, browse, or paste"
        description={description}
        onChange={(f) => addFiles(f === null ? [] : Array.isArray(f) ? f : [f])}
      />
      {rejected.length > 0 ? (
        <Banner
          status="warning"
          title={
            rejected.length === 1
              ? 'One file wasn’t added'
              : `${rejected.length} files weren’t added`
          }
          description={rejected.map((r) => `${r.name}: ${r.reason}`).join(' · ')}
          isDismissable
          onDismiss={() => setRejected([])}
        />
      ) : null}
      {/* Finished uploads leave the list: they are in the photo grid now (R4). */}
      {pending.length > 0 ? (
        <VStack gap={1}>
          <Text type="supporting" color="secondary" aria-live="polite">
            {[
              summary.active > 0
                ? `Uploading ${summary.active} of ${summary.active + summary.done}`
                : null,
              summary.done > 0 ? `${summary.done} added` : null,
              summary.failed > 0 ? `${summary.failed} failed` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
          <List density="compact" aria-label="Uploads">
            {pending.map((item) => (
              <UploadRow
                key={item.id}
                item={item}
                onRetry={() => dispatch({ type: 'retry', id: item.id })}
                onRemove={() => {
                  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
                  files.current.delete(item.id);
                  dispatch({ type: 'remove', id: item.id });
                }}
              />
            ))}
          </List>
        </VStack>
      ) : null}
    </VStack>
  );
}

export function UploadRow({
  item,
  onRetry,
  onRemove,
}: {
  item: UploadItem<unknown>;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const busy =
    item.status === 'uploading' || item.status === 'queued' || item.status === 'processing';
  return (
    <ListItem
      startContent={<Thumbnail src={item.previewUrl} alt="" label={item.name} isLoading={busy} />}
      label={<Text maxLines={1}>{item.name}</Text>}
      description={
        item.status === 'uploading' ? (
          <ProgressBar
            label={`Uploading ${item.name}`}
            isLabelHidden
            value={Math.round(item.progress * 100)}
            hasValueLabel
          />
        ) : item.status === 'failed' ? (
          <HStack gap={1} vAlign="center">
            <Icon icon={ExclamationCircleIcon} color="error" size="sm" />
            <Text type="supporting">{item.error ?? 'Upload failed'}</Text>
          </HStack>
        ) : (
          <Text type="supporting" color="secondary">
            {STATUS_TEXT[item.status]}
          </Text>
        )
      }
      endContent={
        <HStack gap={1}>
          {item.status === 'failed' && item.isRetryable !== false ? (
            <Button
              label={`Retry ${item.name}`}
              size="sm"
              variant="secondary"
              icon={<Icon icon={ArrowPathIcon} />}
              onClick={onRetry}
            >
              Retry
            </Button>
          ) : null}
          {item.status !== 'done' ? (
            <Button
              label={`Remove ${item.name}`}
              size="sm"
              variant="ghost"
              isIconOnly
              icon={<Icon icon={XMarkIcon} />}
              isDisabled={item.status === 'processing'}
              onClick={onRemove}
            />
          ) : null}
        </HStack>
      }
    />
  );
}
