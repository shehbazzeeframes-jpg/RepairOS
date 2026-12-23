/**
 * Label print jobs (spec sprint4 §11.1, LB1.4): the dialog saves ids + copies + size + showPrice in sessionStorage
 * under a random key and opens `/print/products/labels?job={key}`. Prices and names never go in the URL.
 */
import { LabelSize, MAX_LABEL_COPIES, MAX_LABELS_PER_JOB } from '@repairos/contracts';
import { z } from 'zod';

export const LabelJob = z.object({
  items: z.array(z.object({ productId: z.string().min(1), quantity: z.number().int().min(1).max(MAX_LABEL_COPIES) })).min(1).max(MAX_LABELS_PER_JOB),
  labelSize: LabelSize,
  showPrice: z.boolean(),
  createdAt: z.string(),
});
export type LabelJob = z.infer<typeof LabelJob>;

const PREFIX = 'repairos.labelJob.';
/** Jobs older than this are treated as expired ("This print job isn't available"). */
export const LABEL_JOB_TTL_MS = 6 * 60 * 60 * 1000;

function store(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function saveLabelJob(job: Omit<LabelJob, 'createdAt'>, s: Storage | null = store(), now = new Date()): string {
  const key = Math.random().toString(36).slice(2, 10) + now.getTime().toString(36);
  try {
    // A new tab opened with window.open shares a copy of this tab's sessionStorage, so the job is readable there.
    s?.setItem(PREFIX + key, JSON.stringify({ ...job, createdAt: now.toISOString() }));
  } catch {
    /* storage blocked: the print tab shows "not available" */
  }
  return key;
}

export function readLabelJob(key: string | null, s: Storage | null = store(), now = Date.now()): LabelJob | null {
  if (!key) return null;
  try {
    const raw = s?.getItem(PREFIX + key);
    if (!raw) return null;
    const parsed = LabelJob.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if (now - Date.parse(parsed.data.createdAt) > LABEL_JOB_TTL_MS) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/** Σ copies. */
export function labelCount(items: readonly { quantity: number }[]): number {
  return items.reduce((n, i) => n + i.quantity, 0);
}
