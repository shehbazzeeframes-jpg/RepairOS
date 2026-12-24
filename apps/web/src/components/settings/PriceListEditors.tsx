'use client';

/*
 * Service and part editors (spec sprint3 §2.3). Validated with the contracts' input schemas; the
 * API's 409s (duplicate, code/SKU taken, stale) show in a banner or at the field.
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { InputGroup, InputGroupText } from '@astryxdesign/core/InputGroup';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import { VStack } from '@astryxdesign/core/VStack';
import { XMarkIcon } from '@heroicons/react/24/outline';
import {
  CreateProductInput,
  CreateServiceInput,
  DEFAULT_WARRANTY_DAYS,
  DEVICE_BRANDS_BY_TYPE,
  DEVICE_TYPES,
  DEVICE_TYPE_LABELS,
  ISSUE_CODES,
  ISSUE_LABELS,
  MAX_SERVICE_PARTS,
  PART_CHARGE_MODE_LABELS,
  PRICING_PATHS,
  Product,
  Service,
  TAX_CLASS_LABELS,
  UpdateProductInput,
  UpdateServiceInput,
  formatRate,
  parseMajorAmount,
  type DeviceTypeValue,
  type IssueCode,
  type PartChargeMode,
  type TaxClass,
} from '@repairos/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useCan } from '@/components/RequirePermission';
import { apiFetch, isApiRequestError } from '@/lib/api';
import { PickerProductList, type PickerPart } from '@/lib/picker-products';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { CURRENCY_SYMBOL, priceModeLabel } from '@/lib/quote';
import { useTaxRates } from '@/lib/queries';
import { useSession } from '@/lib/shop-context';
import { apiPath, qk3 } from '@/lib/sprint3-queries';
import { WriteButton } from '@/components/billing/BillingBanner';

const DURATIONS = [15, 30, 45, 60, 90, 120, 180, 240, 1440, 2880, 4320];
const durationLabel = (m: number) => (m >= 1440 ? `${m / 1440} day${m > 1440 ? 's' : ''}` : m >= 60 ? `${m / 60} h` : `${m} min`);
const major = (minor: number, currency: string) => (currency === 'PKR' ? String(minor / 100) : (minor / 100).toFixed(2));
const st = (m?: string) => (m ? { type: 'error' as const, message: m } : undefined);

function issuesToMap(issues: readonly { path: (string | number)[]; message: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of issues) out[i.path.join('.')] ??= i.message;
  return out;
}

interface PartRow {
  productId: string;
  name: string;
  sku: string;
  quantity: number;
  chargeMode: PartChargeMode;
}

function PartPicker({ onPick }: { onPick: (p: PickerPart) => void }) {
  const source = useMemo(
    () => ({
      bootstrap: () => [],
      search: async (q: string) =>
        (await apiFetch(apiPath(PRICING_PATHS.products, {}, { q, limit: 8 }), PickerProductList)).items.map((p) => ({
          id: p.id,
          label: p.name,
          auxiliaryData: p,
        })),
    }),
    [],
  );
  return (
    <Typeahead<{ id: string; label: string; auxiliaryData: PickerPart }>
      label="Add part"
      placeholder="Search name or SKU"
      searchSource={source}
      value={null}
      minQueryLength={1}
      onChange={(i) => i && onPick(i.auxiliaryData)}
      renderItem={(i) => <TypeaheadItem item={i} description={`SKU ${i.auxiliaryData.sku}`} />}
    />
  );
}

export function ServiceEditor({
  id,
  onClose,
  initial,
  onCreated,
}: {
  id: string | null;
  onClose: () => void;
  /** Prefill for a new service (the picker's "Add “q” to your price list"). */
  initial?: { name?: string; deviceType?: string | null; brand?: string | null; model?: string | null };
  /** Called with a newly created service (before closing). */
  onCreated?: (s: Service) => void;
}) {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const can = useCan();
  const rates = useTaxRates(false);
  const existing = useQuery({
    queryKey: qk3.service(shop.id, id ?? 'new'),
    queryFn: () => apiFetch(apiPath(PRICING_PATHS.service, { id: id! }), Service),
    enabled: !!id,
  });
  const s = existing.data;
  if (id && existing.isPending)
    return (
      <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={640}>
        <DialogHeader title="Edit service" onOpenChange={(o) => !o && onClose()} />
        <VStack padding={6} gap={3} aria-busy="true">
          <Skeleton height={36} />
          <Skeleton height={36} index={1} />
        </VStack>
      </Dialog>
    );
  return <ServiceForm key={s?.id ?? 'new'} service={s ?? null} initial={initial} rates={rates.data?.items ?? []} onClose={onClose} canSeeParts={can('inventory.view')} onSaved={(saved, isNew) => {
    void client.invalidateQueries({ queryKey: qk3.priceList(shop.id) });
    showToast({ body: isNew ? 'Service added' : 'Service saved' });
    if (isNew) onCreated?.(saved);
    onClose();
  }} />;
}

function ServiceForm({
  service,
  initial,
  rates,
  canSeeParts,
  onClose,
  onSaved,
}: {
  service: Service | null;
  initial?: { name?: string; deviceType?: string | null; brand?: string | null; model?: string | null };
  rates: { id: string; name: string; rateMilliPct: number; appliesTo: string; archivedAt: string | null; isDefaultGoods: boolean; isDefaultServices: boolean }[];
  canSeeParts: boolean;
  onClose: () => void;
  onSaved: (s: Service, isNew: boolean) => void;
}) {
  const { shop } = useSession();
  const [name, setName] = useState(service?.name ?? initial?.name ?? '');
  const [deviceType, setDeviceType] = useState<string>(service?.deviceType ?? initial?.deviceType ?? '');
  const [brand, setBrand] = useState(service?.brand ?? initial?.brand ?? '');
  const [model, setModel] = useState(service?.model ?? initial?.model ?? '');
  const [price, setPrice] = useState(service ? major(service.priceMinor, shop.currency) : '');
  const [taxClass, setTaxClass] = useState<TaxClass>(service?.taxClass ?? 'SERVICES');
  const [taxRateId, setTaxRateId] = useState(service?.taxRate?.id ?? '');
  const [duration, setDuration] = useState(service?.durationMinutes ? String(service.durationMinutes) : '');
  const [warranty, setWarranty] = useState(service?.warrantyDays ?? DEFAULT_WARRANTY_DAYS);
  const [code, setCode] = useState(service?.code ?? '');
  const [issue, setIssue] = useState<string>(service?.issueCode ?? '');
  const [parts, setParts] = useState<PartRow[]>(
    service?.parts.map((p) => ({ productId: p.productId, name: p.name, sku: p.sku, quantity: p.quantity, chargeMode: p.chargeMode })) ?? [],
  );
  const [notes, setNotes] = useState(service?.notes ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<string | null>(null);
  const priceMinor = parseMajorAmount(price, shop.currency);
  const fields = {
    code: code.trim() || null,
    name: name.trim(),
    deviceType: (deviceType || null) as DeviceTypeValue | null,
    brand: brand.trim() || null,
    model: model.trim() || null,
    price: { amountMinor: priceMinor ?? -1, currency: shop.currency },
    taxClass,
    taxRateId: taxClass === 'EXEMPT' ? null : taxRateId || null,
    durationMinutes: duration ? Number(duration) : null,
    warrantyDays: warranty,
    issueCode: (issue || null) as IssueCode | null,
    parts: parts.map((p) => ({ productId: p.productId, quantity: p.quantity, chargeMode: p.chargeMode })),
    notes: notes.trim() || null,
  };
  const save = useMutation({
    mutationFn: () =>
      service
        ? apiFetch(apiPath(PRICING_PATHS.service, { id: service.id }), Service, {
            method: 'PATCH',
            json: { ...fields, version: service.version },
          })
        : apiFetch(PRICING_PATHS.services, Service, { method: 'POST', json: fields }),
    onSuccess: (r) => onSaved(r, !service),
    onError: (e) => {
      if (isApiRequestError(e) && e.body.issues?.length) setErrors(issuesToMap(e.body.issues));
      if (hasErrorCode(e, 'SERVICE_DUPLICATE')) setBanner(errorMessage(e, { appliesTo: [brand, model].filter(Boolean).join(' ') || 'any device' }));
      else if (hasErrorCode(e, 'STALE_RECORD')) setBanner('Someone else changed this service. Close and open it again to see their changes.');
      else if (hasErrorCode(e, 'SERVICE_CODE_TAKEN')) setErrors({ code: errorMessage(e, { code }) });
      else setBanner(errorMessage(e));
    },
  });
  const submit = () => {
    const schema = service ? UpdateServiceInput : CreateServiceInput;
    const parsed = schema.safeParse(service ? { ...fields, version: service.version } : fields);
    const local: Record<string, string> = parsed.success ? {} : issuesToMap(parsed.error.issues);
    if (priceMinor === null) local['price.amountMinor'] = 'Enter a price';
    setErrors(local);
    if (Object.keys(local).length === 0) save.mutate();
  };
  const activeRates = rates.filter(
    (r) => !r.archivedAt && (r.appliesTo === 'all' || r.appliesTo === (taxClass === 'GOODS' ? 'goods' : 'services')),
  );
  const brands = deviceType ? DEVICE_BRANDS_BY_TYPE[deviceType as DeviceTypeValue] : [];
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={640}>
      <DialogHeader title={service ? 'Edit service' : 'New service'} onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label={service ? 'Edit service' : 'New service'}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          }
        }}
      >
        <VStack gap={4} padding={6}>
          {banner ? <Banner status="error" title={banner} /> : null}
          <TextInput label="Name" placeholder="e.g. Screen replacement" value={name} onChange={setName} status={st(errors.name)} hasAutoFocus />
          <HStack gap={3} wrap="wrap" vAlign="start">
            <Selector
              label="Type"
              value={deviceType}
              onChange={(v) => {
                setDeviceType(v ?? '');
                setBrand('');
                setModel('');
              }}
              options={[{ value: '', label: 'Any type' }, ...DEVICE_TYPES.map((t) => ({ value: t, label: DEVICE_TYPE_LABELS[t] }))]}
              width={180}
            />
            <Selector
              label="Brand"
              hasSearch
              value={brand}
              isDisabled={!deviceType}
              onChange={(v) => {
                setBrand(v ?? '');
                setModel('');
              }}
              options={[{ value: '', label: 'Any brand' }, ...brands.map((b) => ({ value: b, label: b }))]}
              width={180}
            />
            <TextInput
              label="Model"
              placeholder="Any model"
              value={model}
              onChange={setModel}
              isDisabled={!deviceType || !brand}
              description={!deviceType || !brand ? 'Choose a type and brand to pick a model.' : undefined}
              status={st(errors.model)}
            />
          </HStack>
          <InputGroup
            label="Price"
            description={`${priceModeLabel(shop.pricesIncludeTax, shop.country)} · Enter 0 for a free service (shown as Free)`}
            status={st(errors['price.amountMinor'] ?? errors.price)}
          >
            <InputGroupText>{CURRENCY_SYMBOL[shop.currency]}</InputGroupText>
            <TextInput label="Price" isLabelHidden inputMode="decimal" value={price} onChange={setPrice} />
          </InputGroup>
          <SegmentedControl label="Tax" value={taxClass} onChange={(v) => setTaxClass(v as TaxClass)}>
            <SegmentedControlItem value="SERVICES" label={TAX_CLASS_LABELS.SERVICES} />
            <SegmentedControlItem value="GOODS" label={TAX_CLASS_LABELS.GOODS} />
            <SegmentedControlItem value="EXEMPT" label={TAX_CLASS_LABELS.EXEMPT} />
          </SegmentedControl>
          {taxClass !== 'EXEMPT' ? (
            <Collapsible defaultIsOpen={!!taxRateId} trigger={<Text>Use a different rate</Text>}>
              <Selector
                label="Tax rate"
                value={taxRateId}
                onChange={(v) => setTaxRateId(v ?? '')}
                options={[
                  { value: '', label: 'Class default' },
                  ...activeRates.map((r) => ({ value: r.id, label: `${r.name} ${formatRate(r.rateMilliPct, shop.locale)}` })),
                ]}
                status={st(errors.taxRateId)}
              />
            </Collapsible>
          ) : null}
          <HStack gap={3} wrap="wrap" vAlign="start">
            <Selector
              label="Time"
              value={duration}
              onChange={(v) => setDuration(v ?? '')}
              options={[{ value: '', label: 'Not set' }, ...DURATIONS.map((m) => ({ value: String(m), label: durationLabel(m) }))]}
              width={160}
            />
            <NumberInput label="Warranty (days)" description="0 = no warranty" min={0} max={730} isIntegerOnly value={warranty} onChange={setWarranty} />
            <TextInput label="Code" isOptional description="Used for CSV matching" value={code} onChange={setCode} status={st(errors.code)} />
          </HStack>
          <Selector
            label="Linked issue"
            isOptional
            description="Suggested when this issue is picked at check-in"
            value={issue}
            onChange={(v) => setIssue(v ?? '')}
            options={[{ value: '', label: 'None' }, ...ISSUE_CODES.map((c) => ({ value: c, label: ISSUE_LABELS[c] }))]}
          />
          {canSeeParts ? (
            <VStack gap={2} as="section" aria-label="Linked parts">
              <Text weight="medium">Parts</Text>
              {parts.map((p, i) => (
                <HStack key={p.productId} gap={2} vAlign="end" wrap="wrap">
                  <VStack gap={0}>
                    <Text>{p.name}</Text>
                    <Text type="supporting" color="secondary">{`SKU ${p.sku}`}</Text>
                  </VStack>
                  <NumberInput
                    label={`Quantity of ${p.name}`}
                    isLabelHidden
                    size="sm"
                    min={1}
                    max={99}
                    isIntegerOnly
                    value={p.quantity}
                    onChange={(q) => setParts((ps) => ps.map((x, j) => (j === i ? { ...x, quantity: q } : x)))}
                  />
                  <SegmentedControl
                    label={`How ${p.name} is charged`}
                    size="sm"
                    value={p.chargeMode}
                    onChange={(v) => setParts((ps) => ps.map((x, j) => (j === i ? { ...x, chargeMode: v as PartChargeMode } : x)))}
                  >
                    <SegmentedControlItem value="INCLUDED" label={PART_CHARGE_MODE_LABELS.INCLUDED} />
                    <SegmentedControlItem value="SEPARATE" label={PART_CHARGE_MODE_LABELS.SEPARATE} />
                  </SegmentedControl>
                  <WriteButton
                    label={`Remove ${p.name}`}
                    isIconOnly
                    variant="ghost"
                    size="sm"
                    icon={<Icon icon={XMarkIcon} />}
                    onClick={() => setParts((ps) => ps.filter((_, j) => j !== i))}
                  />
                </HStack>
              ))}
              {parts.length < MAX_SERVICE_PARTS ? (
                <PartPicker
                  onPick={(p) =>
                    setParts((ps) =>
                      ps.some((x) => x.productId === p.id)
                        ? ps
                        : [...ps, { productId: p.id, name: p.name, sku: p.sku, quantity: 1, chargeMode: 'INCLUDED' }],
                    )
                  }
                />
              ) : (
                <Text type="supporting" color="secondary">{`Up to ${MAX_SERVICE_PARTS} parts per service`}</Text>
              )}
            </VStack>
          ) : null}
          <TextArea label="Internal notes" isOptional rows={3} maxLength={500} value={notes} onChange={setNotes} />
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <WriteButton label="Save service" variant="primary" type="submit" isLoading={save.isPending} />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}

export function PartEditor({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { shop } = useSession();
  const existing = useQuery({
    queryKey: [...qk3.priceList(shop.id), 'product', id ?? 'new'],
    queryFn: () => apiFetch(apiPath(PRICING_PATHS.product, { id: id! }), Product),
    enabled: !!id,
  });
  if (id && existing.isPending)
    return (
      <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={560}>
        <DialogHeader title="Edit part" onOpenChange={(o) => !o && onClose()} />
        <VStack padding={6}>
          <Skeleton height={36} />
        </VStack>
      </Dialog>
    );
  return <PartForm key={existing.data?.id ?? 'new'} part={existing.data ?? null} onClose={onClose} />;
}

function PartForm({ part, onClose }: { part: Product | null; onClose: () => void }) {
  const { shop } = useSession();
  const can = useCan();
  const client = useQueryClient();
  const showToast = useToast();
  const canCost = can('inventory.view_cost');
  const [name, setName] = useState(part?.name ?? '');
  const [sku, setSku] = useState(part?.sku ?? '');
  const [price, setPrice] = useState(part ? major(part.priceMinor, shop.currency) : '');
  const [cost, setCost] = useState(part?.costMinor != null ? major(part.costMinor, shop.currency) : '');
  const [taxClass, setTaxClass] = useState<TaxClass>(part?.taxClass ?? 'GOODS');
  const [deviceType, setDeviceType] = useState<string>(part?.deviceType ?? '');
  const [brand, setBrand] = useState(part?.brand ?? '');
  const [model, setModel] = useState(part?.model ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<string | null>(null);
  const priceMinor = parseMajorAmount(price, shop.currency);
  const costMinor = cost.trim() ? parseMajorAmount(cost, shop.currency) : null;
  const fields = {
    name: name.trim(),
    sku: sku.trim(),
    price: { amountMinor: priceMinor ?? -1, currency: shop.currency },
    ...(canCost ? { cost: costMinor === null ? null : { amountMinor: costMinor, currency: shop.currency } } : {}),
    taxClass,
    deviceType: (deviceType || null) as DeviceTypeValue | null,
    brand: brand.trim() || null,
    model: model.trim() || null,
  };
  const save = useMutation({
    mutationFn: () =>
      part
        ? apiFetch(apiPath(PRICING_PATHS.product, { id: part.id }), Product, { method: 'PATCH', json: { ...fields, version: part.version } })
        : apiFetch(PRICING_PATHS.products, Product, { method: 'POST', json: fields }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk3.priceList(shop.id) });
      showToast({ body: part ? 'Part saved' : 'Part added' });
      onClose();
    },
    onError: (e) => {
      if (isApiRequestError(e) && e.body.issues?.length) setErrors(issuesToMap(e.body.issues));
      if (hasErrorCode(e, 'PRODUCT_SKU_TAKEN')) setErrors({ sku: errorMessage(e, { sku }) });
      else setBanner(errorMessage(e));
    },
  });
  const submit = () => {
    const schema = part ? UpdateProductInput : CreateProductInput;
    const parsed = schema.safeParse(part ? { ...fields, version: part.version } : fields);
    const local: Record<string, string> = parsed.success ? {} : issuesToMap(parsed.error.issues);
    if (priceMinor === null) local['price.amountMinor'] = 'Enter a price';
    setErrors(local);
    if (Object.keys(local).length === 0) save.mutate();
  };
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={560}>
      <DialogHeader title={part ? 'Edit part' : 'New part'} onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label={part ? 'Edit part' : 'New part'}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <VStack gap={4} padding={6}>
          {banner ? <Banner status="error" title={banner} /> : null}
          <TextInput label="Name" value={name} onChange={setName} status={st(errors.name)} hasAutoFocus />
          <TextInput label="SKU" value={sku} onChange={setSku} status={st(errors.sku)} />
          <HStack gap={3} wrap="wrap" vAlign="start">
            <InputGroup label="Price" description={priceModeLabel(shop.pricesIncludeTax, shop.country)} status={st(errors['price.amountMinor'])}>
              <InputGroupText>{CURRENCY_SYMBOL[shop.currency]}</InputGroupText>
              <TextInput label="Price" isLabelHidden inputMode="decimal" value={price} onChange={setPrice} />
            </InputGroup>
            {canCost ? (
              <InputGroup label="Cost" isOptional status={st(errors['cost.amountMinor'])}>
                <InputGroupText>{CURRENCY_SYMBOL[shop.currency]}</InputGroupText>
                <TextInput label="Cost" isLabelHidden inputMode="decimal" value={cost} onChange={setCost} />
              </InputGroup>
            ) : null}
          </HStack>
          <SegmentedControl label="Tax" value={taxClass} onChange={(v) => setTaxClass(v as TaxClass)}>
            <SegmentedControlItem value="GOODS" label={TAX_CLASS_LABELS.GOODS} />
            <SegmentedControlItem value="SERVICES" label={TAX_CLASS_LABELS.SERVICES} />
            <SegmentedControlItem value="EXEMPT" label={TAX_CLASS_LABELS.EXEMPT} />
          </SegmentedControl>
          <HStack gap={3} wrap="wrap" vAlign="start">
            <Selector
              label="Fits type"
              value={deviceType}
              onChange={(v) => setDeviceType(v ?? '')}
              options={[{ value: '', label: 'Any type' }, ...DEVICE_TYPES.map((t) => ({ value: t, label: DEVICE_TYPE_LABELS[t] }))]}
              width={160}
            />
            <TextInput label="Brand" isOptional value={brand} onChange={setBrand} />
            <TextInput label="Model" isOptional value={model} onChange={setModel} status={st(errors.model)} />
          </HStack>
          <Text type="supporting" color="secondary">Stock tracking arrives with Inventory.</Text>
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <WriteButton label="Save part" variant="primary" type="submit" isLoading={save.isPending} />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}
