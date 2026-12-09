'use client';

/**
 * Check-in never waits for photos (spec sprint3 §4.2, R18). Photos still uploading when "Create
 * ticket" is pressed are handed here and posted to the new ticket (`POST /api/tickets/:id/attachments`)
 * after the page has moved on; the ticket's Photos card shows their progress and offers Retry. The
 * files live in this tab's memory only ("Keep this tab open until photos finish").
 */
import type { Attachment } from '@repairos/contracts';
import { useSyncExternalStore } from 'react';
import { ticketPhotoTransport } from './photo-transport';
import { runUpload, uploadReducer, type UploadAction, type UploadItem } from './upload-queue';

interface Entry {
  ticketId: string;
  item: UploadItem<Attachment>;
  file: File;
}

let entries: Entry[] = [];
const listeners = new Set<() => void>();
let seq = 0;
const CONCURRENCY = 2;
const active = new Set<string>();
const EMPTY: Entry[] = [];

function emit() {
  for (const l of listeners) l();
}

function apply(ticketId: string, action: UploadAction<Attachment>) {
  entries = entries.map((e) => {
    if (e.ticketId !== ticketId || !('id' in action) || e.item.id !== action.id) return e;
    const [next] = uploadReducer([e.item], action);
    return next ? { ...e, item: next } : e;
  });
  emit();
}

let prepare: (f: File) => Promise<Blob> = async (f) => f;
/** The dropzone's downsizer is injected by the UI (keeps this module free of DOM imports). */
export function setBackgroundPrepare(fn: (f: File) => Promise<Blob>) {
  prepare = fn;
}

function pump() {
  while (active.size < CONCURRENCY) {
    const next = entries.find((e) => e.item.status === 'queued' && !active.has(e.item.id));
    if (!next) return;
    active.add(next.item.id);
    void (async () => {
      const body = await prepare(next.file);
      await runUpload(
        { id: next.item.id, name: next.item.name, size: next.item.size, type: next.file.type },
        body,
        ticketPhotoTransport(next.ticketId),
        (a) => apply(next.ticketId, a),
      );
      active.delete(next.item.id);
      pump();
    })();
  }
}

export function enqueueTicketPhotos(ticketId: string, files: readonly File[]): number {
  for (const file of files) {
    const id = `bg_${++seq}`;
    entries = [
      ...entries,
      {
        ticketId,
        file,
        item: { id, name: file.name || 'Photo', size: file.size, status: 'queued', progress: 0, attempts: 0 },
      },
    ];
  }
  emit();
  pump();
  return files.length;
}

export function retryBackground(id: string) {
  const e = entries.find((x) => x.item.id === id);
  if (!e) return;
  apply(e.ticketId, { type: 'retry', id });
  pump();
}

export function removeBackground(id: string) {
  entries = entries.filter((e) => e.item.id !== id);
  emit();
}

const snapshots = new Map<string, { source: Entry[]; items: UploadItem<Attachment>[] }>();

export function backgroundItems(ticketId: string): UploadItem<Attachment>[] {
  const cached = snapshots.get(ticketId);
  if (cached && cached.source === entries) return cached.items;
  const items = entries.filter((e) => e.ticketId === ticketId).map((e) => e.item);
  snapshots.set(ticketId, { source: entries, items });
  return items;
}

export function useBackgroundUploads(ticketId: string): UploadItem<Attachment>[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => backgroundItems(ticketId),
    () => EMPTY as unknown as UploadItem<Attachment>[],
  );
}

/** Tests only. */
export function resetBackgroundUploads() {
  entries = [];
  active.clear();
  snapshots.clear();
  emit();
}
