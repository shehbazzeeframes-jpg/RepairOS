'use client';

/*
 * Photos and Signatures cards on the ticket (spec sprint3 §5, §6.2): grid + lightbox, per-photo
 * visibility / "shows a person" / caption / delete, uploads through /api/tickets/:id/attachments
 * (R3), background uploads handed over from check-in, signed URLs refreshed before they expire.
 */

import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { useLightbox } from '@astryxdesign/core/Lightbox';
import { List, ListItem } from '@astryxdesign/core/List';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Thumbnail } from '@astryxdesign/core/Thumbnail';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ATTACHMENT_PATHS,
  Attachment,
  SIGNATURE_CONTEXT_LABELS,
  type AttachmentListResponse,
  type DeleteAttachmentInput,
  type TicketDetail,
  type UpdateAttachmentInput,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo } from 'react';
import { LoadError } from '@/components/PageStates';
import { PhotoGrid, type PhotoDeleteReason } from '@/components/ui/PhotoGrid';
import { UploadDropzone, UploadRow, preparePhoto } from '@/components/ui/UploadDropzone';
import { apiFetch } from '@/lib/api';
import { photoTile, photosOf, signedUrlsExpiring, withVisibility } from '@/lib/attachments';
import {
  removeBackground,
  retryBackground,
  setBackgroundPrepare,
  useBackgroundUploads,
} from '@/lib/background-uploads';
import { errorMessage } from '@/lib/errors';
import { ticketPhotoTransport } from '@/lib/photo-transport';
import { useSession } from '@/lib/shop-context';
import { AnyBody, apiPath, qk3, useAttachments } from '@/lib/sprint3-queries';
import { formatDayTime } from '@/lib/timezone';

setBackgroundPrepare(preparePhoto);

export function PhotosCard({ ticket, canEdit }: { ticket: TicketDetail; canEdit: boolean }) {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const query = useAttachments(ticket.id);
  const key = qk3.attachments(shop.id, ticket.id);
  const background = useBackgroundUploads(ticket.id);
  const transport = useMemo(() => ticketPhotoTransport(ticket.id), [ticket.id]);
  const refresh = useCallback(() => void client.invalidateQueries({ queryKey: key }), [client, key]);
  const doneCount = background.filter((b) => b.status === 'done').length;
  useEffect(() => {
    if (doneCount > 0) refresh();
  }, [doneCount, refresh]);
  // Signed URLs last 5 minutes: when the tab comes back after that, fetch fresh ones (§5.3).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && signedUrlsExpiring(client.getQueryData(key), Date.now())) refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [client, key, refresh]);

  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateAttachmentInput }) =>
      apiFetch(apiPath(ATTACHMENT_PATHS.detail, { id: ticket.id, aid: id }), Attachment, { method: 'PATCH', json: body }),
    onSettled: refresh,
  });
  const del = useMutation({
    mutationFn: ({ id, body }: { id: string; body: DeleteAttachmentInput }) =>
      apiFetch(apiPath(ATTACHMENT_PATHS.detail, { id: ticket.id, aid: id }), AnyBody, { method: 'DELETE', json: body }),
    onSuccess: () => showToast({ body: 'Photo deleted' }),
    onError: (err) => showToast({ body: errorMessage(err), type: 'error' }),
    onSettled: () => {
      refresh();
      void client.invalidateQueries({ queryKey: ['shop', shop.id, 'tickets', 'timeline', ticket.id] });
    },
  });

  const photos = photosOf(query.data);
  const tiles = photos.map((a, i) => photoTile(a, i, ticket.numberLabel, (iso) => formatDayTime(iso, shop)));
  const pendingBackground = background.filter((b) => b.status !== 'done');
  const count = query.data?.photoCount ?? photos.length;

  return (
    <Card padding={5}>
      <VStack
        gap={4}
        as="section"
        aria-labelledby="photos-heading"
        onClickCapture={() => {
          if (signedUrlsExpiring(query.data, Date.now())) refresh();
        }}
      >
        <Heading level={2} id="photos-heading">
          {query.isSuccess ? `Photos (${count})` : 'Photos'}
        </Heading>
        {query.isPending ? (
          <HStack gap={3} aria-busy="true" aria-label="Loading photos">
            <Skeleton width={132} height={132} />
            <Skeleton width={132} height={132} index={1} />
          </HStack>
        ) : query.isError ? (
          <LoadError error={query.error} onRetry={refresh} title="Couldn't load the photos." />
        ) : (
          <PhotoGrid
            photos={tiles}
            canEdit={canEdit}
            onVisibilityChange={(id, visibility) => {
              const before = client.getQueryData<AttachmentListResponse>(key);
              if (before) client.setQueryData(key, withVisibility(before, id, visibility));
              patch.mutate(
                { id, body: { visibility } },
                {
                  onSuccess: () => showToast({ body: visibility === 'CUSTOMER' ? 'Shown on the status page' : 'Hidden from the customer' }),
                  onError: (err) => {
                    if (before) client.setQueryData(key, before);
                    showToast({ body: errorMessage(err), type: 'error' });
                  },
                },
              );
            }}
            onPersonalDataChange={(id, containsPersonalData) =>
              patch.mutate(
                { id, body: { containsPersonalData } },
                { onError: (err) => showToast({ body: errorMessage(err), type: 'error' }) },
              )
            }
            onCaptionChange={(id, caption) =>
              patch.mutate(
                { id, body: { caption } },
                {
                  onSuccess: () => showToast({ body: 'Caption saved' }),
                  onError: (err) => showToast({ body: errorMessage(err), type: 'error' }),
                },
              )
            }
            onDelete={(id, reason: PhotoDeleteReason | null, note) =>
              del.mutate({ id, body: reason ? { reason, note: note ?? null } : {} })
            }
          />
        )}
        {pendingBackground.length > 0 ? (
          <VStack gap={1}>
            <Text type="supporting" color="secondary" aria-live="polite">
              Photos from check-in. Keep this tab open until they finish.
            </Text>
            <List density="compact" aria-label="Uploads from check-in">
              {pendingBackground.map((item) => (
                <UploadRow key={item.id} item={item} onRetry={() => retryBackground(item.id)} onRemove={() => removeBackground(item.id)} />
              ))}
            </List>
          </VStack>
        ) : null}
        {canEdit && query.isSuccess ? (
          <UploadDropzone<Attachment>
            transport={transport}
            alreadyOnTicket={count + pendingBackground.length}
            onUploaded={refresh}
          />
        ) : null}
      </VStack>
    </Card>
  );
}

/** Signatures card (§6.2): intake / pickup / quote signatures; no delete (PH3.4). */
export function SignaturesCard({
  ticket,
  canCapture,
  onGetSignature,
}: {
  ticket: TicketDetail;
  canCapture: boolean;
  onGetSignature: () => void;
}) {
  const { shop } = useSession();
  const query = useAttachments(ticket.id);
  const sigs = (query.data?.items ?? []).filter((a) => a.kind === 'SIGNATURE');
  const media = useMemo(
    () => sigs.map((s) => ({ src: s.full.url, alt: `Signature: ${s.signature?.signerName ?? 'customer'}` })),
    [sigs],
  );
  const lightbox = useLightbox({ media, hasZoom: true });
  const hasIntake = sigs.some((s) => s.signature?.context === 'INTAKE');
  if (query.isPending || query.isError) return null;
  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby="signatures-heading">
        <HStack gap={3} hAlign="between" vAlign="center">
          <Heading level={2} id="signatures-heading">
            Signatures
          </Heading>
          {canCapture && !hasIntake ? <Button label="Get signature" size="sm" onClick={onGetSignature} /> : null}
        </HStack>
        {sigs.length === 0 ? (
          <Text color="secondary">No intake signature</Text>
        ) : (
          <List hasDividers aria-label="Signatures">
            {sigs.map((s, i) => (
              <ListItem
                key={s.id}
                startContent={
                  <Thumbnail
                    src={(s.thumb ?? s.full).url}
                    alt={`Signature of ${s.signature?.signerName ?? 'the customer'}`}
                    {...lightbox.getTriggerProps(i)}
                  />
                }
                label={s.signature ? SIGNATURE_CONTEXT_LABELS[s.signature.context] : 'Signature'}
                description={[
                  s.signature?.signerName ? `Signed by ${s.signature.signerName}` : null,
                  formatDayTime(s.createdAt, shop),
                  s.signature?.termsVersion ? `Terms v${s.signature.termsVersion.number}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              />
            ))}
          </List>
        )}
        {lightbox.element}
      </VStack>
    </Card>
  );
}
