'use client';

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { useLightbox } from '@astryxdesign/core/Lightbox';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { EyeIcon, LockClosedIcon, PhotoIcon, UserIcon } from '@heroicons/react/24/outline';
import { useMemo, useState } from 'react';

export type PhotoVisibility = 'INTERNAL' | 'CUSTOMER';

export interface PhotoTile {
  id: string;
  thumbUrl: string;
  fullUrl: string;
  /** e.g. "Photo 3 of T-1042" (never a file name). */
  alt: string;
  caption?: string | null;
  uploadedBy: string;
  /** Already formatted in the shop's timezone. */
  uploadedAtText: string;
  visibility: PhotoVisibility;
  containsPersonalData: boolean;
  /** Own photo within 10 minutes (no reason), or O/M with `customers.export_delete` (reason). */
  deletion: 'none' | 'own' | 'with-reason';
}

/** PH3.2 reasons. */
export const PHOTO_DELETE_REASONS = [
  { value: 'WRONG_TICKET', label: 'Wrong ticket' },
  { value: 'PERSONAL_DATA', label: 'Shows personal data' },
  { value: 'CUSTOMER_REQUEST', label: 'Customer request' },
  { value: 'OTHER', label: 'Other' },
] as const;
export type PhotoDeleteReason = (typeof PHOTO_DELETE_REASONS)[number]['value'];

export interface PhotoGridProps {
  photos: readonly PhotoTile[];
  canEdit: boolean;
  onVisibilityChange?: (id: string, v: PhotoVisibility) => void;
  onPersonalDataChange?: (id: string, value: boolean) => void;
  onDelete?: (id: string, reason: PhotoDeleteReason | null, note?: string | null) => void;
  /** "Edit caption…" (≤ 120 characters). */
  onCaptionChange?: (id: string, caption: string | null) => void;
  /** Public status page: no filter, no menus, no badges. */
  isPublic?: boolean;
  emptyText?: string;
}

export function photoCaption(p: PhotoTile, isPublic = false): string {
  const parts = [p.caption ?? null];
  if (!isPublic) parts.push(`${p.uploadedBy}, ${p.uploadedAtText}`);
  return parts.filter(Boolean).join(' · ');
}

/** Thumbnails grid + Astryx Lightbox (spec sprint3 §5.3). Arrow keys/swipe page; Esc closes. */
export function PhotoGrid({
  photos,
  canEdit,
  onVisibilityChange,
  onPersonalDataChange,
  onDelete,
  onCaptionChange,
  isPublic = false,
  emptyText = 'No photos yet',
}: PhotoGridProps) {
  const [filter, setFilter] = useState<'all' | 'customer'>('all');
  const [deleting, setDeleting] = useState<PhotoTile | null>(null);
  const [reason, setReason] = useState<PhotoDeleteReason | ''>('');
  const [reasonMissing, setReasonMissing] = useState(false);
  const [note, setNote] = useState('');
  const [captioning, setCaptioning] = useState<PhotoTile | null>(null);
  const [captionText, setCaptionText] = useState('');
  const close = () => {
    setDeleting(null);
    setReason('');
    setNote('');
    setReasonMissing(false);
  };
  const shown = useMemo(
    () => (filter === 'customer' ? photos.filter((p) => p.visibility === 'CUSTOMER') : photos),
    [photos, filter],
  );
  const media = useMemo(
    () => shown.map((p) => ({ src: p.fullUrl, alt: p.alt, caption: photoCaption(p, isPublic) })),
    [shown, isPublic],
  );
  const lightbox = useLightbox({ media, hasZoom: true });
  const customerCount = photos.filter((p) => p.visibility === 'CUSTOMER').length;

  if (photos.length === 0) {
    return (
      <EmptyState
        icon={<Icon icon={PhotoIcon} />}
        title={emptyText}
        description={
          isPublic ? undefined : 'Photos are internal until you choose “Show to customer”.'
        }
      />
    );
  }

  const menu = (p: PhotoTile): DropdownMenuOption[] => [
    {
      label: p.visibility === 'CUSTOMER' ? 'Hide from customer' : 'Show to customer',
      description:
        p.visibility === 'CUSTOMER' ? 'Only staff will see it' : 'Shown on their status page',
      onClick: () =>
        onVisibilityChange?.(p.id, p.visibility === 'CUSTOMER' ? 'INTERNAL' : 'CUSTOMER'),
    },
    {
      label: p.containsPersonalData ? 'Doesn’t show a person' : 'Shows a person or personal data',
      description: 'Deleted if the customer asks to be erased',
      onClick: () => onPersonalDataChange?.(p.id, !p.containsPersonalData),
    },
    ...(onCaptionChange
      ? [
          {
            label: 'Edit caption…',
            onClick: () => {
              setCaptionText(p.caption ?? '');
              setCaptioning(p);
            },
          },
        ]
      : []),
    ...(p.deletion !== 'none'
      ? ([
          { type: 'divider' },
          { label: 'Delete photo…', variant: 'destructive', onClick: () => setDeleting(p) },
        ] as DropdownMenuOption[])
      : []),
  ];

  return (
    <VStack gap={3}>
      {!isPublic ? (
        <SegmentedControl
          label="Show photos"
          size="sm"
          value={filter}
          onChange={(v) => setFilter(v as 'all' | 'customer')}
        >
          <SegmentedControlItem value="all" label={`All (${photos.length})`} />
          <SegmentedControlItem value="customer" label={`Customer-visible (${customerCount})`} />
        </SegmentedControl>
      ) : null}
      {shown.length === 0 ? (
        <Text color="secondary">No photos are shown to the customer yet.</Text>
      ) : (
        <Grid columns={{ minWidth: isPublic ? 96 : 132, repeat: 'fill' }} gap={3}>
          {shown.map((p, i) => (
            <VStack key={p.id} gap={1}>
              <AspectRatio ratio={1} fit="cover">
                {/* The lightbox trigger: role=button, Enter/Space open (Astryx useLightbox). Signed
                    5-minute URLs must not go through next/image's optimiser cache. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={p.thumbUrl}
                  alt={p.alt}
                  loading="lazy"
                  style={{ borderRadius: 'var(--radius-container)', objectFit: 'cover' }}
                  {...lightbox.getTriggerProps(i)}
                />
              </AspectRatio>
              {!isPublic ? (
                <HStack gap={1} hAlign="between" vAlign="center">
                  <HStack gap={1} vAlign="center" wrap="wrap">
                    {p.visibility === 'CUSTOMER' ? (
                      <Badge variant="info" icon={<Icon icon={EyeIcon} />} label="Customer" />
                    ) : (
                      <Badge icon={<Icon icon={LockClosedIcon} />} label="Internal" />
                    )}
                    {p.containsPersonalData ? (
                      <Icon
                        icon={UserIcon}
                        color="warning"
                        size="sm"
                        label="Shows a person or personal data"
                      />
                    ) : null}
                  </HStack>
                  {canEdit ? (
                    <MoreMenu
                      label={`Actions for ${p.alt}`}
                      size="sm"
                      items={menu(p)}
                      alignment="end"
                    />
                  ) : null}
                </HStack>
              ) : null}
              {p.caption ? (
                <Text type="supporting" color="secondary" maxLines={2}>
                  {p.caption}
                </Text>
              ) : null}
            </VStack>
          ))}
        </Grid>
      )}
      {lightbox.element}
      <AlertDialog
        isOpen={deleting?.deletion === 'own'}
        onOpenChange={(o) => !o && close()}
        title="Delete this photo?"
        description="It’s removed for everyone. You can delete your own photos for 10 minutes after adding them."
        actionLabel="Delete photo"
        onAction={() => {
          if (deleting) onDelete?.(deleting.id, null);
          close();
        }}
      />
      <Dialog
        isOpen={deleting?.deletion === 'with-reason'}
        onOpenChange={(o) => !o && close()}
        purpose="form"
        width={440}
      >
        <DialogHeader title="Delete this photo?" onOpenChange={(o) => !o && close()} />
        <VStack gap={4} padding={6}>
          <Text>
            It’s removed for everyone and can’t be brought back. The timeline keeps a record that it
            was deleted, by whom and why.
          </Text>
          <Selector
            label="Reason"
            value={reason}
            onChange={(v) => setReason((v ?? '') as PhotoDeleteReason | '')}
            options={PHOTO_DELETE_REASONS.map((r) => ({ value: r.value, label: r.label }))}
            status={
              reasonMissing && !reason ? { type: 'error', message: 'Choose a reason' } : undefined
            }
          />
          {reason === 'OTHER' ? (
            <TextInput
              label="Why?"
              value={note}
              onChange={setNote}
              status={
                reasonMissing && !note.trim() ? { type: 'error', message: 'Say why' } : undefined
              }
            />
          ) : null}
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={close} />
            <Button
              label="Delete photo"
              variant="destructive"
              onClick={() => {
                if (!reason || (reason === 'OTHER' && !note.trim())) return setReasonMissing(true);
                if (deleting) onDelete?.(deleting.id, reason, note.trim() || null);
                close();
              }}
            />
          </HStack>
        </VStack>
      </Dialog>
      <Dialog
        isOpen={captioning !== null}
        onOpenChange={(o) => !o && setCaptioning(null)}
        purpose="form"
        width={440}
      >
        <DialogHeader title="Edit caption" onOpenChange={(o) => !o && setCaptioning(null)} />
        <form
          noValidate
          aria-label="Edit caption"
          onSubmit={(e) => {
            e.preventDefault();
            if (captioning) onCaptionChange?.(captioning.id, captionText.trim() || null);
            setCaptioning(null);
          }}
        >
          <VStack gap={4} padding={6}>
            <TextInput
              label="Caption"
              isOptional
              value={captionText}
              onChange={setCaptionText}
            />
            <HStack gap={2} hAlign="end">
              <Button label="Cancel" variant="secondary" onClick={() => setCaptioning(null)} />
              <Button label="Save caption" variant="primary" type="submit" />
            </HStack>
          </VStack>
        </form>
      </Dialog>
    </VStack>
  );
}
