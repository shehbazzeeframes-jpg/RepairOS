'use client';

/*
 * Collect ("Hand the device back", spec sprint3 §6.3): the Sprint 2 confirmation plus, when the shop's
 * `pickupSignature` is OPTIONAL or REQUIRED, a "Customer signature on pickup" section. The signature is
 * uploaded as a staged upload and claimed by the status change (`ChangeTicketStatusInput.pickupSignature`) or, in
 * the payment dialog's collect step, by the checkout (`CheckoutInput.collect.pickupSignature`).
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import type { SignatureCaptureInput, SignatureMode } from '@repairos/contracts';
import { useRef, useState } from 'react';
import { SignaturePad, type SignaturePadHandle } from '@/components/ui/SignaturePad';
import { errorMessage } from '@/lib/errors';
import { uploadStagedSignature } from '@/lib/photo-transport';
import { useCurrentTerms } from '@/lib/sprint3-queries';

/** What the Collect dialog shows and allows for a pickup-signature mode (pure, unit-tested). */
export function collectSignatureState(
  mode: SignatureMode,
  signed: boolean,
): { showPad: boolean; canCollect: boolean; blockedMessage: string | null } {
  if (mode === 'OFF') return { showPad: false, canCollect: true, blockedMessage: null };
  if (mode === 'REQUIRED' && !signed) return { showPad: true, canCollect: false, blockedMessage: "Get the customer's signature first" };
  return { showPad: true, canCollect: true, blockedMessage: null };
}

export function CollectDialog({
  isOpen,
  description,
  mode,
  defaultSigner,
  isSaving,
  error,
  onClose,
  onCollect,
  actionLabel = 'Mark collected',
}: {
  isOpen: boolean;
  description: string;
  mode: SignatureMode;
  defaultSigner: string;
  isSaving: boolean;
  /** An error that keeps the dialog open (e.g. SIGNATURE_REQUIRED). */
  error: unknown;
  onClose: () => void;
  onCollect: (pickupSignature?: SignatureCaptureInput) => void;
  /** The confirm button (checkout's collect step says what else it does). */
  actionLabel?: string;
}) {
  const terms = useCurrentTerms(isOpen && mode !== 'OFF');
  const pad = useRef<SignaturePadHandle>(null);
  const [signed, setSigned] = useState(false);
  const [tooShort, setTooShort] = useState(false);
  const [signer, setSigner] = useState(defaultSigner);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const state = collectSignatureState(mode, signed);

  if (!state.showPad) {
    return (
      <AlertDialog
        isOpen={isOpen}
        onOpenChange={(open) => !open && onClose()}
        title="Hand the device back"
        description={description}
        actionLabel={actionLabel}
        actionVariant="primary"
        isActionLoading={isSaving}
        onAction={() => onCollect()}
      />
    );
  }

  const submit = async () => {
    setUploadError(null);
    if (!signed) {
      if (mode === 'REQUIRED') setTooShort(!pad.current?.isLongEnough());
      if (mode === 'OPTIONAL') onCollect();
      return;
    }
    const termsVersionId = terms.data?.id;
    if (!termsVersionId) {
      setUploadError("Couldn't load the repair terms. Try again.");
      return;
    }
    setUploading(true);
    try {
      const png = await pad.current?.toPng();
      if (!png) {
        setTooShort(true);
        return;
      }
      const staged = await uploadStagedSignature(png);
      onCollect({ stagedId: staged.stagedId, termsVersionId, signerName: signer.trim() || defaultSigner });
    } catch (e) {
      setUploadError(errorMessage(e));
    } finally {
      setUploading(false);
    }
  };

  return (
    <Dialog isOpen={isOpen} onOpenChange={(open) => !open && onClose()} purpose="form" width={560}>
      <DialogHeader title="Hand the device back" onOpenChange={(open) => !open && onClose()} />
      <form
        noValidate
        aria-label="Hand the device back"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <VStack gap={4} padding={6}>
          {mode === 'REQUIRED' ? (
            <Banner status="info" title="Customer signature required" description="Hand the screen to the customer before marking it collected." />
          ) : null}
          <Text>{description}</Text>
          {error || uploadError ? <Banner status="error" title="Couldn't mark it collected" description={uploadError ?? errorMessage(error)} /> : null}
          <VStack gap={3} as="section" aria-label="Customer signature on pickup">
            <Text weight="semibold">{mode === 'REQUIRED' ? 'Customer signature on pickup' : 'Customer signature on pickup (optional)'}</Text>
            <TextInput label="Signer name" value={signer} onChange={setSigner} />
            <SignaturePad
              label="Customer signature"
              description={terms.data ? `By signing the customer confirms they collected the device (repair terms version ${terms.data.number}).` : 'By signing the customer confirms they collected the device.'}
              height={160}
              handleRef={pad}
              hasError={tooShort}
              onChange={(s) => {
                setSigned(!s.isEmpty && s.isLongEnough);
                if (s.isLongEnough) setTooShort(false);
              }}
            />
          </VStack>
          {state.blockedMessage ? (
            <Text type="supporting" color="secondary">
              {state.blockedMessage}
            </Text>
          ) : null}
          <HStack gap={2} hAlign="end" wrap="wrap">
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <Button
              label={actionLabel}
              variant="primary"
              type="submit"
              isDisabled={!state.canCollect}
              tooltip={state.blockedMessage ?? undefined}
              isLoading={isSaving || uploading}
            />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}
