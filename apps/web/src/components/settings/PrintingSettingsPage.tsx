'use client';

/*
 * Settings → Receipts & printing (spec sprint3 §7.3): logo, repair terms (immutable versions),
 * receipt footer, paper / receipt format / label size, after check-in, tax numbers, QR code,
 * previews with the sample ticket. Read-only without settings.manage.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { WriteButton } from '@/components/billing/BillingBanner';
import { Card } from '@astryxdesign/core/Card';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { FileInput } from '@astryxdesign/core/FileInput';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Switch } from '@astryxdesign/core/Switch';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import {
  LOGO_MAX_INPUT_BYTES,
  LOGO_UPLOAD_PATH,
  MAX_TERMS_LENGTH,
  PRINT_PATHS,
  PrintSettings,
  TermsVersion,
  printSettingsSchema,
  type AfterCheckInPrint,
  type LabelSize,
  type PaperSize,
  type ReceiptFormat,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { LoadError } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { printViewHref, useOpenPrint } from '@/components/print/PrintMenu';
import { apiFetch, isApiRequestError } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { postMultipart } from '@/lib/photo-transport';
import { useSession } from '@/lib/shop-context';
import { AnyBody, qk3, useCurrentTerms, usePrintSettings, useTermsVersions } from '@/lib/sprint3-queries';
import { formatShortDate } from '@/lib/timezone';
import { UploadError } from '@/lib/upload-queue';

const LOGO_STYLE = { objectFit: 'contain' as const, borderRadius: 'var(--radius-container)' };

export function PrintingSettingsPage() {
  const settings = usePrintSettings();
  const terms = useCurrentTerms();
  if (settings.isPending || terms.isPending)
    return (
      <VStack gap={4} aria-busy="true" aria-label="Loading printing settings">
        <Skeleton width={320} height={36} />
        <Skeleton height={200} index={1} />
      </VStack>
    );
  if (settings.isError)
    return <LoadError error={settings.error} onRetry={() => void settings.refetch()} title="Couldn't load printing settings." />;
  return <PrintingForm key={settings.data.version} s={settings.data} terms={terms.data ?? null} />;
}

function PrintingForm({ s, terms }: { s: PrintSettings; terms: TermsVersion | null }) {
  const { shop } = useSession();
  const can = useCan();
  const client = useQueryClient();
  const showToast = useToast();
  const openPrint = useOpenPrint();
  const isReadOnly = !can('settings.manage');
  const versions = useTermsVersions(!isReadOnly);
  const [footer, setFooter] = useState(s.receiptFooter ?? '');
  const [paperSize, setPaperSize] = useState<PaperSize>(s.paperSize);
  const [format, setFormat] = useState<ReceiptFormat>(s.defaultReceiptFormat);
  const [labelSize, setLabelSize] = useState<LabelSize>(s.labelSize);
  const [after, setAfter] = useState<AfterCheckInPrint>(s.afterCheckIn);
  const [qr, setQr] = useState(s.showQrCode);
  const [vat, setVat] = useState(s.vatNumber ?? '');
  const [ntn, setNtn] = useState(s.ntn ?? '');
  const [strn, setStrn] = useState(s.strn ?? '');
  const [termsBody, setTermsBody] = useState(terms?.body ?? '');
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<string | null>(null);
  const [logoError, setLogoError] = useState<string | null>(null);
  const refresh = () => void client.invalidateQueries({ queryKey: qk3.printSettings(shop.id) });

  const body = {
    version: s.version,
    receiptFooter: footer.trim() || null,
    paperSize,
    defaultReceiptFormat: format,
    labelSize,
    afterCheckIn: after,
    showQrCode: qr,
    ...(shop.country === 'GB' ? { vatNumber: vat.trim() || null } : {}),
    ...(shop.country === 'PK' ? { ntn: ntn.trim() || null, strn: strn.trim() || null } : {}),
  };
  const save = useMutation({
    mutationFn: (json: unknown) => apiFetch(PRINT_PATHS.printSettings, PrintSettings, { method: 'PATCH', json }),
    onSuccess: (r) => {
      client.setQueryData(qk3.printSettings(shop.id), r);
      showToast({ body: 'Printing settings saved' });
    },
    onError: (e) => {
      if (hasErrorCode(e, 'STALE_RECORD')) setBanner('Someone else changed these settings. Reload to see their changes; your input is kept.');
      else if (isApiRequestError(e) && e.body.issues?.length)
        setErrors(Object.fromEntries(e.body.issues.map((i) => [i.path.join('.'), i.message])));
      else setBanner(errorMessage(e));
    },
  });
  const submit = () => {
    const parsed = printSettingsSchema(shop.country).safeParse(body);
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [i.path.join('.'), i.message])));
      return;
    }
    setErrors({});
    setBanner(null);
    save.mutate(parsed.data);
  };
  const publish = useMutation({
    mutationFn: () => apiFetch(PRINT_PATHS.terms, TermsVersion, { method: 'POST', json: { body: termsBody.trim() } }),
    onSuccess: (t) => {
      showToast({ body: `Terms version ${t.number} published` });
      void client.invalidateQueries({ queryKey: qk3.terms(shop.id) });
      refresh();
    },
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
  const logo = useMutation({
    mutationFn: (file: File) => postMultipart(LOGO_UPLOAD_PATH, file, file.name, {}, PrintSettings, () => undefined),
    onSuccess: (r) => {
      client.setQueryData(qk3.printSettings(shop.id), r);
      setLogoError(null);
      showToast({ body: 'Logo saved' });
    },
    onError: (e) => setLogoError(e instanceof UploadError ? e.message : errorMessage(e)),
  });
  const removeLogo = useMutation({
    mutationFn: () => apiFetch(LOGO_UPLOAD_PATH, AnyBody, { method: 'DELETE' }),
    onSuccess: () => {
      refresh();
      showToast({ body: 'Logo removed' });
    },
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
  const chooseLogo = (f: File | null) => {
    if (!f) return;
    if (f.type === 'image/svg+xml' || /\.svg$/i.test(f.name)) return setLogoError("SVG isn't accepted. Use PNG or JPEG.");
    if (f.size > LOGO_MAX_INPUT_BYTES) return setLogoError('This file is larger than 2 MB.');
    logo.mutate(f);
  };
  const st = (k: string) => (errors[k] ? { type: 'error' as const, message: errors[k]! } : undefined);
  const termsChanged = termsBody.trim() !== (terms?.body ?? '').trim() && termsBody.trim().length > 0;
  const nextNumber = (terms?.number ?? 0) + 1;

  return (
    <VStack gap={6} maxWidth={640}>
      <title>Receipts & printing · RepairOS</title>
      <VStack gap={1}>
        <Heading level={1}>Receipts & printing</Heading>
        <Text color="secondary">What your intake receipts and device labels show.</Text>
      </VStack>
      {isReadOnly ? <Banner status="info" title="Only owners and managers can change these settings." /> : null}
      {banner ? <Banner status="warning" title={banner} /> : null}

      <VStack gap={3} as="section" aria-labelledby="logo-heading">
        <Heading level={2} id="logo-heading">
          Logo
        </Heading>
        {s.logo ? (
          <HStack gap={4} vAlign="center">
            <VStack width={96}>
              <AspectRatio ratio={1}>
                {/* Signed 5-minute URL of the stored logo. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={s.logo.url} alt="Shop logo" style={LOGO_STYLE} />
              </AspectRatio>
            </VStack>
            {!isReadOnly ? (
              <HStack gap={2}>
                <FileInput label="Replace logo" mode="input" accept="image/png,image/jpeg,image/webp" value={null} onChange={(f) => chooseLogo(Array.isArray(f) ? (f[0] ?? null) : f)} />
                <WriteButton label="Remove" variant="ghost" isLoading={removeLogo.isPending} onClick={() => removeLogo.mutate()} />
              </HStack>
            ) : null}
          </HStack>
        ) : !isReadOnly ? (
          <FileInput
            label="Logo"
            isLabelHidden
            mode="dropzone"
            accept="image/png,image/jpeg,image/webp"
            value={null}
            placeholder="Drop your logo here or browse"
            description="Square or wide, at least 300 px. Shown in grey on thermal receipts."
            onChange={(f) => chooseLogo(Array.isArray(f) ? (f[0] ?? null) : f)}
          />
        ) : (
          <Text color="secondary">No logo: receipts show the shop name.</Text>
        )}
        {logo.isPending ? <Text color="secondary">Uploading…</Text> : null}
        {logoError ? <Banner status="error" title={logoError} /> : null}
      </VStack>

      <VStack gap={3} as="section" aria-labelledby="terms-heading">
        <Heading level={2} id="terms-heading">
          Repair terms
        </Heading>
        {terms?.isSample ? <Banner status="info" title="These are sample terms. Review them with your adviser." /> : null}
        <TextArea
          label="Repair terms & conditions"
          description={terms ? `Current: version ${terms.number}` : 'No terms published yet'}
          rows={12}
          maxLength={MAX_TERMS_LENGTH}
          value={termsBody}
          onChange={setTermsBody}
          isReadOnly={isReadOnly}
        />
        {!isReadOnly ? (
          <HStack>
            <Button label="Publish new version" variant="primary" isDisabled={!termsChanged} isLoading={publish.isPending} onClick={() => setConfirmPublish(true)} />
          </HStack>
        ) : null}
        {versions.data?.items.length ? (
          <Collapsible defaultIsOpen={false} trigger={<Text>Version history</Text>}>
            <List hasDividers aria-label="Terms versions">
              {versions.data.items.map((v) => (
                <ListItem
                  key={v.id}
                  label={`Version ${v.number}`}
                  description={[v.createdBy?.name ?? (v.isSample ? 'Sample' : null), formatShortDate(v.createdAt, shop)].filter(Boolean).join(' · ')}
                />
              ))}
            </List>
          </Collapsible>
        ) : null}
      </VStack>

      <Card padding={5}>
        <VStack
          gap={4}
          as="form"
          aria-label="Receipt settings"
          onSubmit={(e: React.FormEvent) => {
            e.preventDefault();
            submit();
          }}
        >
          <TextArea label="Receipt footer" isOptional rows={3} maxLength={300} value={footer} onChange={setFooter} isReadOnly={isReadOnly} />
          <SegmentedControl label="Full-page paper" value={paperSize} onChange={(v) => setPaperSize(v as PaperSize)} isDisabled={isReadOnly}>
            <SegmentedControlItem value="A4" label="A4" />
            <SegmentedControlItem value="LETTER" label="Letter" />
          </SegmentedControl>
          <SegmentedControl label="Default receipt" value={format} onChange={(v) => setFormat(v as ReceiptFormat)} isDisabled={isReadOnly}>
            <SegmentedControlItem value="THERMAL_80" label="Thermal 80 mm" />
            <SegmentedControlItem value="FULL_PAGE" label="Full page" />
          </SegmentedControl>
          <SegmentedControl label="Label size" value={labelSize} onChange={(v) => setLabelSize(v as LabelSize)} isDisabled={isReadOnly}>
            <SegmentedControlItem value="57x32" label="57 × 32 mm" />
            <SegmentedControlItem value="51x25" label="2 × 1 in" />
          </SegmentedControl>
          <Selector
            label="After check-in, open"
            description="Nothing keeps check-in fastest. The buttons are always on the success message."
            value={after}
            onChange={(v) => setAfter((v ?? 'NONE') as AfterCheckInPrint)}
            isDisabled={isReadOnly}
            options={[
              { value: 'NONE', label: 'Nothing' },
              { value: 'RECEIPT', label: 'Intake receipt' },
              { value: 'LABEL', label: 'Device label' },
            ]}
          />
          {shop.country === 'GB' ? (
            <TextInput label="VAT number" isOptional value={vat} onChange={setVat} status={st('vatNumber')} isReadOnly={isReadOnly} placeholder="GB123456789" />
          ) : null}
          {shop.country === 'PK' ? (
            <HStack gap={3} wrap="wrap">
              <TextInput label="NTN" isOptional value={ntn} onChange={setNtn} status={st('ntn')} isReadOnly={isReadOnly} />
              <TextInput label="STRN" isOptional value={strn} onChange={setStrn} status={st('strn')} isReadOnly={isReadOnly} />
            </HStack>
          ) : null}
          <Switch label="Show a QR code to the status page on receipts" value={qr} onChange={setQr} isDisabled={isReadOnly} />
          <HStack gap={2} wrap="wrap" hAlign="between">
            <HStack gap={2}>
              <Button label="Preview receipt" variant="secondary" isDisabled={isReadOnly} onClick={() => openPrint(printViewHref('sample', 'intake_receipt', { sample: 1 }))} />
              <Button label="Preview label" variant="secondary" isDisabled={isReadOnly} onClick={() => openPrint(printViewHref('sample', 'device_label', { sample: 1 }))} />
            </HStack>
            {!isReadOnly ? <WriteButton label="Save changes" variant="primary" type="submit" isLoading={save.isPending} /> : null}
          </HStack>
        </VStack>
      </Card>

      <AlertDialog
        isOpen={confirmPublish}
        onOpenChange={setConfirmPublish}
        title={`Publish version ${nextNumber}?`}
        description={`New signatures and quotes will use version ${nextNumber}. Earlier signatures keep the version they were shown.`}
        actionLabel="Publish"
        onAction={() => {
          setConfirmPublish(false);
          publish.mutate();
        }}
      />
    </VStack>
  );
}
