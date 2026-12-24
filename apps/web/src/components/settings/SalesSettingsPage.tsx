'use client';

/* Settings → Sales & registers (spec sprint5 §2). One Save for the form sections; registers save per action. */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { List, ListItem } from '@astryxdesign/core/List';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Table, pixel, proportional } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { TrashIcon } from '@heroicons/react/24/outline';
import {
  CASH_ROUNDING_UNITS,
  MAX_ACTIVE_REGISTERS,
  MAX_OTHER_PAYMENT_METHODS,
  formatDocumentNumber,
  type AfterCheckoutPrint,
  type Register,
  type SalesSettings,
  type UpdateSalesSettingsInput,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { DialogFooter } from '@/components/inventory/fields';
import { LoadError, PageIntro, RowsSkeleton } from '@/components/PageStates';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { MoneyInput, minorToText, parseMoneyText } from '@/components/ui/MoneyInput';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { archiveRegister, createRegister, renameRegister, restoreRegister, updateSalesSettings } from '@/lib/sales-api';
import { sessionStatusText } from '@/lib/sales-display';
import { qk5, useRegisters, useSalesSettings } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { formatShortDate, formatTime } from '@/lib/timezone';
import { WriteButton } from '@/components/billing/BillingBanner';

const PREFIX = /^[A-Z0-9-]{0,6}$/;
type Method = { id?: string; label: string; active: boolean; usedCount: number };

function Editor({ settings }: { settings: SalesSettings }) {
  const { shop } = useSession();
  const money = useMoney();
  const client = useQueryClient();
  const toast = useToast();
  const isReadOnly = !useCan()('settings.manage');
  const [invoicePrefix, setInvoicePrefix] = useState(settings.invoicePrefix);
  const [nextInvoice, setNextInvoice] = useState(settings.nextInvoiceNumber);
  const [cnPrefix, setCnPrefix] = useState(settings.creditNotePrefix);
  const [nextCn, setNextCn] = useState(settings.nextCreditNoteNumber);
  const [methods, setMethods] = useState<Method[]>(settings.otherPaymentMethods.map((m) => ({ ...m })));
  const [rounding, setRounding] = useState<string>(settings.cashRoundingUnitMinor ? String(settings.cashRoundingUnitMinor) : 'none');
  const [float, setFloat] = useState(minorToText(settings.defaultOpeningFloatMinor, shop.currency));
  const [threshold, setThreshold] = useState(minorToText(settings.cashVarianceNoteThresholdMinor, shop.currency));
  const [emailDefault, setEmailDefault] = useState(settings.emailReceiptByDefault);
  const [print, setPrint] = useState<AfterCheckoutPrint>(settings.afterCheckoutPrint);
  const [policy, setPolicy] = useState(settings.refundPolicyText ?? '');
  const [warranty, setWarranty] = useState(settings.defaultProductWarrantyDays);
  const [banner, setBanner] = useState<string | null>(null);
  const floatMinor = parseMoneyText(float, shop.currency);
  const thresholdMinor = parseMoneyText(threshold, shop.currency);
  const errors = {
    invoicePrefix: PREFIX.test(invoicePrefix) && invoicePrefix ? null : 'Use up to 6 letters, numbers or dashes',
    cnPrefix: PREFIX.test(cnPrefix) && cnPrefix ? null : 'Use up to 6 letters, numbers or dashes',
    nextInvoice: nextInvoice < settings.nextInvoiceNumber ? `The next number can't be lower than ${settings.nextInvoiceNumber}` : null,
    nextCn: nextCn < settings.nextCreditNoteNumber ? `The next number can't be lower than ${settings.nextCreditNoteNumber}` : null,
    methods: methods.some((m) => !m.label.trim()) ? 'Enter a name' : new Set(methods.map((m) => m.label.trim().toLowerCase())).size !== methods.length ? 'You already have a method with that name' : null,
  };
  const hasErrors = Object.values(errors).some(Boolean) || floatMinor == null || thresholdMinor == null;
  const body: UpdateSalesSettingsInput = {
    version: settings.version,
    invoicePrefix,
    nextInvoiceNumber: nextInvoice,
    creditNotePrefix: cnPrefix,
    nextCreditNoteNumber: nextCn,
    otherPaymentMethods: methods.map((m) => ({ ...(m.id ? { id: m.id } : {}), label: m.label.trim(), active: m.active })),
    cashRoundingUnitMinor: rounding === 'none' ? null : Number(rounding),
    defaultOpeningFloatMinor: floatMinor ?? 0,
    cashVarianceNoteThresholdMinor: thresholdMinor ?? 0,
    emailReceiptByDefault: emailDefault,
    afterCheckoutPrint: print,
    refundPolicyText: policy.trim() || null,
    defaultProductWarrantyDays: warranty,
  };
  const isDirty =
    JSON.stringify({ ...body, version: 0 }) !==
    JSON.stringify({
      ...body,
      version: 0,
      invoicePrefix: settings.invoicePrefix,
      nextInvoiceNumber: settings.nextInvoiceNumber,
      creditNotePrefix: settings.creditNotePrefix,
      nextCreditNoteNumber: settings.nextCreditNoteNumber,
      otherPaymentMethods: settings.otherPaymentMethods.map((m) => ({ id: m.id, label: m.label, active: m.active })),
      cashRoundingUnitMinor: settings.cashRoundingUnitMinor,
      defaultOpeningFloatMinor: settings.defaultOpeningFloatMinor,
      cashVarianceNoteThresholdMinor: settings.cashVarianceNoteThresholdMinor,
      emailReceiptByDefault: settings.emailReceiptByDefault,
      afterCheckoutPrint: settings.afterCheckoutPrint,
      refundPolicyText: settings.refundPolicyText,
      defaultProductWarrantyDays: settings.defaultProductWarrantyDays,
    });
  const save = useMutation({
    mutationFn: () => updateSalesSettings(body),
    onSuccess: (s) => {
      client.setQueryData(qk5.salesSettings(shop.id), s);
      setBanner(null);
      toast({ body: 'Sales settings saved' });
    },
    onError: (e) =>
      setBanner(
        hasErrorCode(e, 'STALE_RECORD')
          ? 'Someone else changed these settings. Reload to see their changes; your input is kept.'
          : hasErrorCode(e, 'PAYMENT_METHOD_DUPLICATE')
            ? 'You already have a method with that name'
            : errorMessage(e),
      ),
  });
  const units = CASH_ROUNDING_UNITS[shop.currency];
  const st = (m: string | null) => (m ? { type: 'error' as const, message: m } : undefined);
  const upper = (set: (v: string) => void) => (v: string) => set(v.toUpperCase());

  return (
    <VStack gap={5}>
      {isReadOnly ? <Banner status="info" title="Only owners and managers can change these settings." /> : null}
      {banner ? <Banner status="error" title={banner} /> : null}
      <Card padding={5}>
        <VStack gap={4} as="section" aria-labelledby="sales-numbers">
          <Heading level={2} id="sales-numbers">
            Invoice numbers
          </Heading>
          <HStack gap={3} wrap="wrap" vAlign="start">
            <TextInput label="Invoice prefix" width={140} value={invoicePrefix} onChange={upper(setInvoicePrefix)} status={st(errors.invoicePrefix)} isReadOnly={isReadOnly} />
            <NumberInput
              label="Next invoice number"
              isIntegerOnly
              min={settings.nextInvoiceNumber}
              value={nextInvoice}
              onChange={(v) => setNextInvoice(v ?? settings.nextInvoiceNumber)}
              description={errors.nextInvoice ? undefined : `Next invoice: ${formatDocumentNumber(invoicePrefix, nextInvoice)}`}
              status={st(errors.nextInvoice)}
              isReadOnly={isReadOnly}
            />
          </HStack>
          <HStack gap={3} wrap="wrap" vAlign="start">
            <TextInput label="Credit note prefix" width={140} value={cnPrefix} onChange={upper(setCnPrefix)} status={st(errors.cnPrefix)} isReadOnly={isReadOnly} />
            <NumberInput
              label="Next credit note number"
              isIntegerOnly
              min={settings.nextCreditNoteNumber}
              value={nextCn}
              onChange={(v) => setNextCn(v ?? settings.nextCreditNoteNumber)}
              description={errors.nextCn ? undefined : `Next credit note: ${formatDocumentNumber(cnPrefix, nextCn)}`}
              status={st(errors.nextCn)}
              isReadOnly={isReadOnly}
            />
          </HStack>
          <Text type="supporting" color="secondary">
            You can raise the next number if you&apos;re moving from another system. It can&apos;t be lowered. Old invoices keep their prefix.
          </Text>
        </VStack>
      </Card>

      <Card padding={5}>
        <VStack gap={4} as="section" aria-labelledby="sales-methods">
          <Heading level={2} id="sales-methods">
            Payment methods
          </Heading>
          <Text color="secondary">Card payments are taken on your own terminal. RepairOS records them.</Text>
          <List hasDividers aria-label="Built-in methods">
            <ListItem label="Cash" endContent={<Badge label="Built in" />} />
            <ListItem label="Card" endContent={<Badge label="Built in" />} />
          </List>
          {methods.length ? (
            <List hasDividers aria-label="Other payment methods">
              {methods.map((m, i) => (
                <ListItem
                  key={m.id ?? `new-${i}`}
                  label={
                    <TextInput
                      label={`Name of payment method ${i + 1}`}
                      isLabelHidden
                      size="sm"
                      value={m.label}
                      onChange={(v) => setMethods((x) => x.map((y, j) => (j === i ? { ...y, label: v } : y)))}
                      isReadOnly={isReadOnly}
                    />
                  }
                  description={m.active ? undefined : 'Hidden at checkout. Past payments keep their label.'}
                  endContent={
                    <HStack gap={2} vAlign="center">
                      <Switch label={`Show ${m.label || 'method'} at checkout`} isLabelHidden value={m.active} onChange={(v) => setMethods((x) => x.map((y, j) => (j === i ? { ...y, active: v } : y)))} isDisabled={isReadOnly} />
                      {m.usedCount === 0 && !isReadOnly ? (
                        <IconButton label={`Remove ${m.label || 'method'}`} icon={<Icon icon={TrashIcon} />} size="sm" variant="ghost" onClick={() => setMethods((x) => x.filter((_, j) => j !== i))} />
                      ) : null}
                    </HStack>
                  }
                />
              ))}
            </List>
          ) : null}
          {errors.methods ? <Text color="secondary">{errors.methods}</Text> : null}
          {!isReadOnly ? (
            <HStack>
              <WriteButton
                label="Add method"
                variant="ghost"
                isDisabled={methods.length >= MAX_OTHER_PAYMENT_METHODS}
                tooltip={methods.length >= MAX_OTHER_PAYMENT_METHODS ? `Up to ${MAX_OTHER_PAYMENT_METHODS} other methods` : undefined}
                onClick={() => setMethods((x) => [...x, { label: '', active: true, usedCount: 0 }])}
              />
            </HStack>
          ) : null}
        </VStack>
      </Card>

      <Card padding={5}>
        <VStack gap={4} as="section" aria-labelledby="sales-cash">
          <Heading level={2} id="sales-cash">
            Cash
          </Heading>
          <Selector
            label="Cash rounding"
            value={rounding}
            onChange={(v) => setRounding(v ?? 'none')}
            isDisabled={isReadOnly}
            description="Only when cash pays the whole rest of a sale. The invoice total doesn't change."
            options={[{ value: 'none', label: 'None' }, ...units.map((u) => ({ value: String(u), label: `Nearest ${money(u)}` }))]}
          />
          <MoneyInput label="Default opening float" value={float} onChange={setFloat} currency={shop.currency} isReadOnly={isReadOnly} description="Suggested when a register is opened and no amount was left in the drawer." />
          <MoneyInput label="Variance that needs a note" value={threshold} onChange={setThreshold} currency={shop.currency} isReadOnly={isReadOnly} description="Closing a register over or short by more than this needs a note." />
        </VStack>
      </Card>

      <Card padding={5}>
        <VStack gap={4} as="section" aria-labelledby="sales-receipts">
          <Heading level={2} id="sales-receipts">
            Receipts
          </Heading>
          <Switch label="Email the receipt by default" description="Ticked at checkout when the customer has an email address." value={emailDefault} onChange={setEmailDefault} isDisabled={isReadOnly} />
          <RadioList label="After checkout, print" value={print} onChange={(v) => setPrint(v as AfterCheckoutPrint)} isDisabled={isReadOnly}>
            <RadioListItem value="NONE" label="Nothing" />
            <RadioListItem value="THERMAL_80" label="Receipt (80 mm)" />
            <RadioListItem value="FULL_PAGE" label={shop.country === 'US' ? 'Invoice (Letter)' : 'Invoice (A4)'} />
          </RadioList>
          <TextArea
            label="Refund policy"
            isOptional
            value={policy}
            onChange={setPolicy}
            maxLength={500}
            isReadOnly={isReadOnly}
            description="Printed at the bottom of receipts and invoices."
            placeholder={shop.country === 'GB' ? 'This does not affect your statutory rights.' : undefined}
          />
        </VStack>
      </Card>

      <Card padding={5}>
        <VStack gap={4} as="section" aria-labelledby="sales-warranty">
          <Heading level={2} id="sales-warranty">
            Warranty
          </Heading>
          <NumberInput
            label="Default warranty for parts and accessories (days)"
            isIntegerOnly
            min={0}
            max={730}
            value={warranty}
            onChange={(v) => setWarranty(v ?? 0)}
            isReadOnly={isReadOnly}
            description="Used when a product has no warranty of its own. 0 = no warranty printed. Services have their own warranty in the price list."
          />
        </VStack>
      </Card>

      {isReadOnly ? null : (
        <HStack gap={2}>
          <WriteButton label={save.isPending ? 'Saving…' : 'Save changes'} variant="primary" isDisabled={!isDirty || hasErrors} isLoading={save.isPending} onClick={() => save.mutate()} />
        </HStack>
      )}
    </VStack>
  );
}

function RegistersSection() {
  const { shop } = useSession();
  const toast = useToast();
  const client = useQueryClient();
  const isReadOnly = !useCan()('settings.manage');
  const q = useRegisters();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [rename, setRename] = useState<Register | null>(null);
  const [archive, setArchive] = useState<Register | null>(null);
  const refresh = () => void client.invalidateQueries({ queryKey: qk5.registers(shop.id) });
  const add = useMutation({
    mutationFn: () => createRegister(name.trim()),
    onSuccess: () => (refresh(), setName(''), setAdding(false), toast({ body: 'Register added' })),
  });
  const doArchive = useMutation({
    mutationFn: (r: Register) => archiveRegister(r.id),
    onSuccess: (r) => (refresh(), setArchive(null), toast({ body: `${r.name} archived` })),
    onError: (e) => toast({ body: errorMessage(e) }),
  });
  const doRestore = useMutation({
    mutationFn: (r: Register) => restoreRegister(r.id),
    onSuccess: (r) => (refresh(), toast({ body: `${r.name} restored` })),
    onError: (e) => toast({ body: errorMessage(e) }),
  });
  const items = q.data?.items ?? [];
  const active = items.filter((r) => !r.archivedAt);
  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby="registers">
        <Heading level={2} id="registers">
          Registers
        </Heading>
        {q.isPending ? (
          <RowsSkeleton rows={2} />
        ) : q.isError ? (
          <LoadError error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <Table
            aria-label="Registers"
            density="compact"
            idKey="id"
            data={items}
            columns={[
              {
                key: 'name',
                header: 'Name',
                width: proportional(1),
                renderCell: (r) => (
                  <HStack gap={2} vAlign="center">
                    <Text weight="medium">{r.name}</Text>
                    {r.archivedAt ? <Badge label="Archived" /> : null}
                  </HStack>
                ),
              },
              { key: 'status', header: 'Status', width: proportional(1), renderCell: (r) => <Text>{sessionStatusText(r.openSession, shop)}</Text> },
              {
                key: 'last',
                header: 'Last session',
                width: proportional(1),
                renderCell: (r) => (
                  <Text>{r.lastClosedSession ? `Closed ${formatShortDate(r.lastClosedSession.closedAt, shop)} ${formatTime(r.lastClosedSession.closedAt, shop)} · #${r.lastClosedSession.number}` : '—'}</Text>
                ),
              },
              {
                key: 'menu',
                header: '',
                width: pixel(56),
                renderCell: (r) =>
                  isReadOnly ? null : (
                    <MoreMenu
                      label={`Actions for ${r.name}`}
                      alignment="end"
                      items={[
                        { label: 'Rename…', onClick: () => setRename(r) },
                        r.archivedAt
                          ? { label: 'Restore', onClick: () => doRestore.mutate(r), isDisabled: active.length >= MAX_ACTIVE_REGISTERS }
                          : {
                              label: 'Archive',
                              onClick: () => setArchive(r),
                              isDisabled: !!r.openSession || active.length <= 1,
                              description: r.openSession ? 'Close its session first' : active.length <= 1 ? 'A shop needs one register' : undefined,
                            },
                      ]}
                    />
                  ),
              },
            ]}
          />
        )}
        {!isReadOnly ? (
          adding ? (
            <HStack gap={2} vAlign="end">
              <TextInput label="Register name" hasAutoFocus value={name} onChange={setName} status={add.isError ? { type: 'error', message: errorMessage(add.error) } : undefined} />
              <WriteButton label="Add" variant="primary" isDisabled={!name.trim() || name.trim().length > 40} isLoading={add.isPending} onClick={() => add.mutate()} />
              <Button label="Cancel" variant="ghost" onClick={() => setAdding(false)} />
            </HStack>
          ) : (
            <HStack>
              <WriteButton
                label="Add register"
                variant="ghost"
                isDisabled={active.length >= MAX_ACTIVE_REGISTERS}
                tooltip={active.length >= MAX_ACTIVE_REGISTERS ? `Up to ${MAX_ACTIVE_REGISTERS} registers per shop` : undefined}
                onClick={() => setAdding(true)}
              />
            </HStack>
          )
        ) : null}
      </VStack>
      {rename ? <RenameRegisterDialog register={rename} onClose={() => setRename(null)} onDone={refresh} /> : null}
      <AlertDialog
        isOpen={!!archive}
        onOpenChange={(o) => !o && setArchive(null)}
        title={`Archive ${archive?.name ?? ''}?`}
        description="It can't be opened any more. Its sessions and Z-reports are kept."
        actionLabel="Archive"
        isActionLoading={doArchive.isPending}
        onAction={() => archive && doArchive.mutate(archive)}
      />
    </Card>
  );
}

function RenameRegisterDialog({ register, onClose, onDone }: { register: Register; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(register.name);
  const save = useMutation({
    mutationFn: () => renameRegister(register.id, name.trim()),
    onSuccess: () => (onDone(), toast({ body: 'Register renamed' }), onClose()),
  });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={400}>
      <DialogHeader title={`Rename ${register.name}`} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <TextInput label="Register name" hasAutoFocus value={name} onChange={setName} status={save.isError ? { type: 'error', message: errorMessage(save.error) } : undefined} />
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton label="Save" variant="primary" isDisabled={!name.trim()} isLoading={save.isPending} onClick={() => save.mutate()} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

export function SalesSettingsPage() {
  const q = useSalesSettings();
  return (
    <VStack gap={5}>
      <title>Sales & registers · Settings · RepairOS</title>
      <PageIntro title="Sales & registers" description="Invoice numbers, payment methods, cash, receipts, warranty and registers." />
      {q.isPending ? (
        <RowsSkeleton rows={5} label="Loading sales settings" />
      ) : q.isError ? (
        <LoadError error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <Editor key={q.data.version} settings={q.data} />
      )}
      <RegistersSection />
    </VStack>
  );
}
