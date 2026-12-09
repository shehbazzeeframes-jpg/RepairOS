import type { Attachment, AttachmentListResponse } from '@repairos/contracts';
import type { PhotoTile } from '@/components/ui/PhotoGrid';

/** API attachment → grid tile. `deletion` follows the API's own `canDelete` / `deleteNeedsReason` (B36). */
export function photoTile(a: Attachment, index: number, ticketLabel: string, when: (iso: string) => string): PhotoTile {
  return {
    id: a.id,
    thumbUrl: (a.thumb ?? a.full).url,
    fullUrl: a.full.url,
    alt: `Photo ${index + 1} of ${ticketLabel}`,
    caption: a.caption,
    uploadedBy: a.uploadedBy?.name ?? 'Staff',
    uploadedAtText: when(a.createdAt),
    visibility: a.visibility,
    containsPersonalData: a.containsPersonalData,
    deletion: !a.canDelete ? 'none' : a.deleteNeedsReason ? 'with-reason' : 'own',
  };
}

/** Photos only, newest last (the grid reads left to right in upload order). */
export function photosOf(list: AttachmentListResponse | undefined): Attachment[] {
  return (list?.items ?? []).filter((a) => a.kind === 'PHOTO').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** True when any signed URL in the list expires within `withinMs` (refetch for fresh URLs). */
export function signedUrlsExpiring(list: AttachmentListResponse | undefined, now: number, withinMs = 30_000): boolean {
  return (list?.items ?? []).some((a) => Date.parse(a.full.expiresAt) - now < withinMs);
}

/** Optimistic visibility toggle (§5.2): the list with one photo changed. */
export function withVisibility(list: AttachmentListResponse, id: string, visibility: Attachment['visibility']): AttachmentListResponse {
  return { ...list, items: list.items.map((a) => (a.id === id ? { ...a, visibility } : a)) };
}
