/**
 * Public status page helpers (spec sprint3 §12). Pure: wording from the API's DTO only; the page
 * shows first name, device, status, due, visible notes/photos and the quote, never more (PS1.3).
 */
import type { PublicProgressStep, PublicStatusPage } from '@repairos/contracts';

/** "FIX-2207" never wraps at its hyphen on a phone (R9): non-breaking hyphen for display only. */
export function nbTicket(label: string): string {
  return label.replace(/-/g, '‑');
}

export const PROGRESS_LABELS = ['Received', 'In repair', 'Ready', 'Collected'] as const;

export function stepLabel(step: PublicProgressStep): string {
  return step === 'CANCELLED' ? 'Cancelled' : PROGRESS_LABELS[['RECEIVED', 'IN_PROGRESS', 'READY', 'COLLECTED'].indexOf(step)]!;
}

/** One plain sentence under the status badge. */
export function statusSentence(p: Pick<PublicStatusPage, 'ticket' | 'quote' | 'estimate'>): string {
  const step = p.ticket.status.step;
  const q = p.quote;
  if (step === 'CANCELLED') return 'This repair was cancelled.';
  if (step === 'COLLECTED') return 'You collected your device. Thank you.';
  if (step === 'READY') return 'Your device is ready. Bring your receipt or this page when you collect it.';
  if (q?.state === 'PENDING') return "We've checked your device. Please look at the quote below.";
  if (q?.state === 'APPROVED') return "You approved the quote. We're working on your device.";
  if (q?.state === 'DECLINED') return 'You declined the quote. We’ll be in touch about what happens next.';
  if (!q && p.estimate) return "We're checking your device. We'll send an itemised quote to approve.";
  if (!q) return "We're checking your device. We'll send you a price before we start.";
  return "We're working on your device.";
}

export type PublicTone = 'info' | 'success' | 'neutral' | 'warning';

export function statusTone(step: PublicProgressStep, quoteState: string | null): PublicTone {
  if (quoteState === 'PENDING' && step !== 'READY') return 'warning';
  if (step === 'READY') return 'success';
  if (step === 'COLLECTED' || step === 'CANCELLED') return 'neutral';
  return 'info';
}

/** The earliest signed-URL expiry on the page (photos, logo): refetch shortly before it. */
export function nextUrlExpiry(p: Pick<PublicStatusPage, 'photos' | 'shop'>): number | null {
  const times = [...p.photos.flatMap((x) => [x.thumb.expiresAt, x.full.expiresAt]), ...(p.shop.logo ? [p.shop.logo.expiresAt] : [])].map((t) =>
    Date.parse(t),
  );
  return times.length ? Math.min(...times) : null;
}

/** `?v=` and `?q=` from the link, passed through to the API (bad values are ignored there). */
export function publicQuery(search: { v?: string | null; q?: string | null }): string {
  const p = new URLSearchParams();
  if (search.v) p.set('v', search.v);
  if (search.q) p.set('q', search.q);
  const s = p.toString();
  return s ? `?${s}` : '';
}
