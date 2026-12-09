'use client';

/*
 * Customer signature view (spec sprint3 §6.1): a full-screen dialog the staff hand to the customer.
 * Can't be dismissed by tapping outside; "Back to staff" leaves. The terms version shown is the one
 * sent with the signature (edge case: terms changed while it was open).
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { useRef, useState } from 'react';
import { SignaturePad, type SignaturePadHandle } from '@/components/ui/SignaturePad';
import { errorMessage } from '@/lib/errors';

export interface SignatureResult {
  png: Blob;
  signerName: string;
  termsVersionId: string;
}

export function CustomerSignatureView({
  shopName,
  heading,
  facts,
  terms,
  defaultSigner,
  onDone,
  onClose,
}: {
  shopName: string;
  /** "Apple iPhone 13 · Ticket T-1042" */
  heading: string;
  /** Issues, quote total or "Quote to follow". */
  facts: string[];
  terms: { id: string; number: number; body: string } | null;
  defaultSigner: string;
  /** Uploads the signature; the view shows "Thank you" after it resolves. */
  onDone: (r: SignatureResult) => Promise<void>;
  onClose: () => void;
}) {
  const pad = useRef<SignaturePadHandle>(null);
  const isPhone = useMediaQuery('(max-width: 600px)');
  const [signer, setSigner] = useState(defaultSigner);
  const [tooShort, setTooShort] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const finish = async () => {
    if (!terms) return;
    if (!pad.current?.isLongEnough()) {
      setTooShort(true);
      return;
    }
    const png = await pad.current.toPng();
    if (!png) {
      setTooShort(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onDone({ png, signerName: signer.trim() || defaultSigner, termsVersionId: terms.id });
      setDone(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog isOpen onOpenChange={() => undefined} purpose="required" width="100%" aria-label="Customer signature">
      <VStack gap={5} padding={6}>
        <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
          <VStack gap={0.5}>
            <Text type="large" weight="semibold">
              {shopName}
            </Text>
            <Heading level={1}>{done ? 'Thank you' : 'Please check and sign'}</Heading>
          </VStack>
          <Button label="Back to staff" variant="ghost" onClick={onClose} />
        </HStack>
        {done ? (
          <VStack gap={4}>
            <Text type="large">Thank you. Please hand the device back to staff.</Text>
            <HStack>
              <Button label="Continue" variant="primary" size="lg" onClick={onClose} />
            </HStack>
          </VStack>
        ) : (
          <>
            <VStack gap={1}>
              <Text type="large" weight="medium">
                {heading}
              </Text>
              {facts.map((f) => (
                <Text key={f} type="large">
                  {f}
                </Text>
              ))}
            </VStack>
            {terms ? (
              <Card variant="muted" padding={4} style={{ maxHeight: 'calc(var(--spacing-10) * 6)', overflowY: 'auto' }}>
                <VStack gap={2} as="section" aria-label={`Repair terms, version ${terms.number}`}>
                  <Text weight="semibold">{`Repair terms · version ${terms.number}`}</Text>
                  {terms.body.split('\n').map((line, i) => (
                    <Text key={i}>{line}</Text>
                  ))}
                </VStack>
              </Card>
            ) : (
              <Banner status="warning" title="No repair terms are set up for this shop." description="Ask staff to add them in Settings → Receipts & printing." />
            )}
            <TextInput label="Your name" value={signer} onChange={setSigner} size="lg" />
            {error ? <Banner status="error" title="Couldn't save the signature." description={error} /> : null}
            <SignaturePad
              label="Signature"
              description={terms ? `By signing you accept the repair terms (version ${terms.number}).` : undefined}
              height={isPhone ? 160 : 200}
              handleRef={pad}
              hasError={tooShort}
              onChange={() => setTooShort(false)}
            />
            <HStack hAlign="end">
              <Button label="Done" variant="primary" size="lg" isLoading={busy} isDisabled={!terms} onClick={() => void finish()} />
            </HStack>
          </>
        )}
      </VStack>
    </Dialog>
  );
}
