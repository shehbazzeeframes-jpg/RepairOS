'use client';

/* Product form in a Drawer (spec sprint4 §5, D1). Create and edit. */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { DialogHeader } from '@astryxdesign/core/Dialog';
import { Drawer } from '@astryxdesign/core/Drawer';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Link } from '@astryxdesign/core/Link';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { XMarkIcon } from '@heroicons/react/24/outline';
import {
  DEVICE_TYPE_LABELS,
  INVENTORY_PATHS,
  InventoryProductDetail,
  MAX_COMPATIBLE_MODELS,
  ProductCategory,
  TAX_CLASS_LABELS,
  type CompatibleModelInput,
  type CreateInventoryProductInput,
  type DeviceTypeValue,
  type ProductKind,
  type TaxClass,
  type UpdateInventoryProductInput,
} from '@repairos/contracts';
import { z } from 'zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useCan } from '@/components/RequirePermission';
import { apiFetch, isApiRequestError } from '@/lib/api';
import { errorDetails, errorMessage, hasErrorCode } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import { qk4, useCategories, useIdempotencyKey, useInvalidateInventory, useProduct, useSkuSuggestion, useSupplierNames } from '@/lib/inventory-queries';
import { priceModeLabel } from '@/lib/quote';
import { useSession } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { DialogFooter, MoneyField, minorToInput, parseMoneyField } from './fields';
import { WriteButton } from '@/components/billing/BillingBanner';

const NEW_CATEGORY = '__new__';
const st = (m: string | undefined) => (m ? { type: 'error' as const, message: m } : undefined);

export function ProductDrawer({
  productId,
  initialBarcode,
  onClose,
  onSaved,
  onEditCost,
}: {
  /** null = new product. */
  productId: string | null;
  initialBarcode?: string;
  onClose: () => void;
  onSaved?: (p: InventoryProductDetail, isNew: boolean) => void;
  onEditCost?: () => void;
}) {
  const existing = useProduct(productId);
  const isNew = productId === null;
  return (
    <Drawer isOpen onOpenChange={(o) => !o && onClose()} label={isNew ? 'New product' : `Edit ${existing.data?.name ?? 'product'}`} width={560} purpose="form" padding={0}>
      {!isNew && existing.isPending ? (
        <VStack padding={6}>
          <Spinner aria-label="Loading product" />
        </VStack>
      ) : !isNew && existing.isError ? (
        <VStack padding={6}>
          <Banner status="error" title={errorMessage(existing.error)} />
        </VStack>
      ) : (
        <ProductForm
          key={existing.data?.version ?? 'new'}
          product={existing.data ?? null}
          initialBarcode={initialBarcode}
          onClose={onClose}
          onSaved={onSaved}
          onEditCost={onEditCost}
          onReload={() => void existing.refetch()}
        />
      )}
    </Drawer>
  );
}

interface FormState {
  name: string;
  kind: ProductKind;
  sku: string;
  skuEdited: boolean;
  barcode: string;
  categoryId: string;
  newCategory: string;
  price: string;
  taxClass: TaxClass;
  /** Sprint 5 (WA1): null = shop default. */
  warrantyDays: number | null;
  cost: string;
  trackStock: boolean;
  openingStock: number | null;
  reorderPoint: number | null;
  reorderQty: number | null;
  supplierId: string;
  supplierSku: string;
  models: CompatibleModelInput[];
  notes: string;
}

function initial(p: InventoryProductDetail | null, barcode: string | undefined, currency: 'GBP' | 'USD' | 'PKR'): FormState {
  return {
    name: p?.name ?? '',
    kind: p?.kind ?? 'PART',
    sku: p?.sku ?? '',
    skuEdited: !!p,
    barcode: p?.barcode ?? barcode ?? '',
    categoryId: p?.category?.id ?? '',
    newCategory: '',
    price: p ? minorToInput(p.priceMinor, currency) : '',
    taxClass: p?.taxClass ?? 'GOODS',
    warrantyDays: p?.warrantyDays ?? null,
    cost: '',
    trackStock: p?.stock.trackStock ?? true,
    openingStock: null,
    reorderPoint: p?.stock.reorderPoint ?? null,
    reorderQty: p?.stock.reorderQty ?? null,
    supplierId: p?.preferredSupplier?.id ?? '',
    supplierSku: p?.supplierSku ?? '',
    models: (p?.compatibleModels ?? []).map((m) => ({ deviceType: m.deviceType, brand: m.brand, model: m.model })),
    notes: p?.notes ?? '',
  };
}

function ProductForm({
  product,
  initialBarcode,
  onClose,
  onSaved,
  onEditCost,
  onReload,
}: {
  product: InventoryProductDetail | null;
  initialBarcode?: string;
  onClose: () => void;
  onSaved?: (p: InventoryProductDetail, isNew: boolean) => void;
  onEditCost?: () => void;
  onReload: () => void;
}) {
  const { shop } = useSession();
  const can = useCan();
  const showToast = useToast();
  const client = useQueryClient();
  const invalidate = useInvalidateInventory();
  const idem = useIdempotencyKey();
  const isNew = product === null;
  const currency = product?.currency ?? shop.currency;
  const [f, setF] = useState<FormState>(() => initial(product, initialBarcode, currency));
  const [submitted, setSubmitted] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const categories = useCategories();
  const suppliers = useSupplierNames(can('purchasing.manage'));
  const sku = useSkuSuggestion(f.kind, isNew);
  const canCost = can('inventory.view_cost');
  const canSupplier = can('purchasing.manage');

  // The suggested SKU fills the field until the user edits it (derived state, not an effect).
  if (isNew && !f.skuEdited && sku.data?.sku && f.sku !== sku.data.sku) setF((s) => ({ ...s, sku: sku.data!.sku }));

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setDirty(true);
    setFieldErrors((e) => ({ ...e, [k]: '' }));
    setF((s) => ({ ...s, [k]: v }));
  };

  const priceMinor = parseMoneyField(f.price, currency);
  const costMinor = parseMoneyField(f.cost, currency);
  const errors: Record<string, string | undefined> = {
    name: !f.name.trim() ? 'Enter a name' : f.name.trim().length > 120 ? 'Use 120 characters or fewer' : undefined,
    sku: !isNew && !f.sku.trim() ? 'Enter a SKU' : undefined,
    price: priceMinor === null || priceMinor === undefined ? 'Enter a price' : undefined,
    cost: costMinor === undefined ? 'Enter an amount' : undefined,
    newCategory: f.categoryId === NEW_CATEGORY && !f.newCategory.trim() ? 'Enter a category name' : undefined,
    reorderQty: f.reorderQty !== null && f.reorderQty < 1 ? 'Enter at least 1' : undefined,
    models: f.models.some((m) => !m.brand.trim()) ? 'Enter a brand for each model' : undefined,
  };
  const err = (k: string) => fieldErrors[k] || (submitted ? errors[k] : undefined);

  const save = useMutation({
    mutationFn: async (andAnother: boolean) => {
      let categoryId: string | null = f.categoryId || null;
      if (f.categoryId === NEW_CATEGORY) {
        const c = await apiFetch(INVENTORY_PATHS.categories, ProductCategory, { method: 'POST', json: { name: f.newCategory.trim() } });
        categoryId = c.id;
        void client.invalidateQueries({ queryKey: qk4.categories(shop.id) });
      }
      const models = f.models.map((m) => ({ deviceType: m.deviceType, brand: m.brand.trim(), model: m.model?.trim() || null }));
      const price = { amountMinor: priceMinor!, currency };
      if (isNew) {
        const body: CreateInventoryProductInput = {
          name: f.name.trim(),
          kind: f.kind,
          ...(f.sku.trim() ? { sku: f.sku.trim() } : {}),
          barcode: f.barcode.trim() || null,
          categoryId,
          price,
          taxClass: f.taxClass,
          ...(f.warrantyDays !== null ? { warrantyDays: f.warrantyDays } : {}),
          trackStock: f.trackStock,
          reorderPoint: f.reorderPoint,
          reorderQty: f.reorderQty,
          ...(canSupplier ? { preferredSupplierId: f.supplierId || null } : {}),
          supplierSku: f.supplierSku.trim() || null,
          compatibleModels: models,
          notes: f.notes.trim() || null,
          ...(canCost && costMinor !== null && costMinor !== undefined ? { cost: { amountMinor: costMinor, currency } } : {}),
          ...(f.trackStock && f.openingStock ? { openingStock: f.openingStock } : {}),
        };
        const p = await apiFetch(INVENTORY_PATHS.products, InventoryProductDetail, { method: 'POST', json: body, headers: { 'Idempotency-Key': idem.key } });
        return { p, andAnother };
      }
      const body: UpdateInventoryProductInput = {
        version: product.version,
        name: f.name.trim(),
        kind: f.kind,
        sku: f.sku.trim(),
        barcode: f.barcode.trim() || null,
        categoryId,
        price,
        taxClass: f.taxClass,
        ...(f.warrantyDays !== (product.warrantyDays ?? null) ? { warrantyDays: f.warrantyDays } : {}),
        ...(f.trackStock !== product.stock.trackStock ? { trackStock: f.trackStock } : {}),
        reorderPoint: f.reorderPoint,
        reorderQty: f.reorderQty,
        ...(canSupplier ? { preferredSupplierId: f.supplierId || null } : {}),
        supplierSku: f.supplierSku.trim() || null,
        compatibleModels: models,
        notes: f.notes.trim() || null,
      };
      const p = await apiFetch(apiPath(INVENTORY_PATHS.product, { id: product.id }), InventoryProductDetail, { method: 'PATCH', json: body });
      return { p, andAnother };
    },
    onSuccess: ({ p, andAnother }) => {
      idem.renew();
      void invalidate();
      showToast({ body: isNew ? `Product added · ${p.sku}` : 'Product saved' });
      if (!isNew && f.trackStock && !product.stock.trackStock) showToast({ body: `Stock tracking turned on for ${p.name}` });
      onSaved?.(p, isNew);
      if (andAnother) {
        setF(initial(null, undefined, currency));
        setSubmitted(false);
        setDirty(false);
        void client.invalidateQueries({ queryKey: qk4.skuSuggestion(shop.id, f.kind) });
      } else onClose();
    },
    onError: (e) => {
      if (hasErrorCode(e, 'PRODUCT_BARCODE_TAKEN')) setFieldErrors((x) => ({ ...x, barcode: errorMessage(e) }));
      else if (hasErrorCode(e, 'PRODUCT_SKU_TAKEN')) setFieldErrors((x) => ({ ...x, sku: errorMessage(e, { sku: f.sku }) }));
      else if (hasErrorCode(e, 'CATEGORY_DUPLICATE')) setFieldErrors((x) => ({ ...x, newCategory: errorMessage(e) }));
      else if (isApiRequestError(e) && e.body.issues?.length) {
        const out: Record<string, string> = {};
        for (const i of e.body.issues) out[String(i.path[0] ?? '')] = i.message;
        setFieldErrors(out);
      }
    },
  });

  const submit = (andAnother = false) => {
    setSubmitted(true);
    if (Object.values(errors).some(Boolean)) return;
    save.mutate(andAnother);
  };
  const close = () => (dirty ? setConfirmDiscard(true) : onClose());
  const isStale = hasErrorCode(save.error, 'STALE_RECORD');
  const generalError = save.isError && !isStale && !hasErrorCode(save.error, 'PRODUCT_BARCODE_TAKEN', 'PRODUCT_SKU_TAKEN', 'CATEGORY_DUPLICATE') ? errorMessage(save.error) : null;

  return (
    <VStack gap={0}>
      <DialogHeader title={isNew ? 'New product' : `Edit ${product.name}`} onOpenChange={(o) => !o && close()} />
      <VStack
        gap={4}
        padding={6}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          }
        }}
      >
        {isStale ? (
          <Banner
            status="error"
            title="Someone else changed this product."
            description="Reload to see their changes; your edits are kept below."
            endContent={<Button label="Reload" size="sm" onClick={onReload} />}
          />
        ) : null}
        {generalError ? <Banner status="error" title={generalError} /> : null}
        <TextInput label="Name" isRequired hasAutoFocus placeholder="e.g. iPhone 13 screen (OLED)" value={f.name} onChange={(v) => set('name', v)} status={st(err('name'))} />
        <SegmentedControl label="Kind" value={f.kind} onChange={(v) => set('kind', v as ProductKind)}>
          <SegmentedControlItem value="PART" label="Part" />
          <SegmentedControlItem value="ACCESSORY" label="Accessory" />
        </SegmentedControl>
        <TextInput
          label="SKU"
          description="Suggested. Change it if you have your own codes."
          value={f.sku}
          onChange={(v) => {
            set('sku', v);
            setF((s) => ({ ...s, skuEdited: true }));
          }}
          status={
            st(err('sku')) ??
            (!isNew && f.sku !== product.sku && !f.barcode ? { type: 'warning' as const, message: "Labels printed with the old SKU won't scan." } : undefined)
          }
        />
        <VStack gap={1}>
          <TextInput
            label="Barcode"
            isOptional
            description="Scan the code on the packaging, or leave empty to print our own label with the SKU."
            value={f.barcode}
            onChange={(v) => set('barcode', v)}
            onKeyDown={(e: React.KeyboardEvent) => {
              // A scan ends in Enter or Tab: never submit from here (§10.4).
              if (e.key === 'Enter') e.preventDefault();
            }}
           
            status={st(err('barcode'))}
          />
          {fieldErrors.barcode && isApiRequestError(save.error) ? <BarcodeOwnerLink error={save.error} /> : null}
        </VStack>
        <Selector
          label="Category"
          isOptional
          hasSearch
          placeholder="No category"
          value={f.categoryId}
          onChange={(v) => set('categoryId', v ?? '')}
          options={[
            { value: '', label: 'No category' },
            ...(categories.data?.items ?? []).map((c) => ({ value: c.id, label: c.name })),
            ...(can('inventory.manage') ? [{ value: NEW_CATEGORY, label: 'New category…' }] : []),
          ]}
        />
        {f.categoryId === NEW_CATEGORY ? (
          <TextInput label="New category name" value={f.newCategory} onChange={(v) => set('newCategory', v)} status={st(err('newCategory'))} />
        ) : null}
        <MoneyField
          label="Price"
          isRequired
          currency={currency}
          value={f.price}
          onChange={(v) => set('price', v)}
          description={`${priceModeLabel(shop.pricesIncludeTax, shop.country)} · Enter 0 for a free accessory (shown as Free)`}
          error={err('price')}
        />
        <SegmentedControl label="Tax" value={f.taxClass} onChange={(v) => set('taxClass', v as TaxClass)}>
          <SegmentedControlItem value="GOODS" label={TAX_CLASS_LABELS.GOODS} />
          <SegmentedControlItem value="SERVICES" label={TAX_CLASS_LABELS.SERVICES} />
          <SegmentedControlItem value="EXEMPT" label={TAX_CLASS_LABELS.EXEMPT} />
        </SegmentedControl>
        <NumberInput
          label="Warranty (days)"
          isOptional
          isIntegerOnly
          min={0}
          max={730}
          hasClear
          value={f.warrantyDays}
          onChange={(v) => set('warrantyDays', v ?? null)}
          description="Leave empty to use your shop default."
          status={err('warrantyDays') ? { type: 'error', message: err('warrantyDays')! } : undefined}
        />
        {canCost ? (
          isNew ? (
            <MoneyField
              label="Cost"
              isOptional
              currency={currency}
              value={f.cost}
              onChange={(v) => set('cost', v)}
              description="What you pay per item, excl. tax. Leave empty if you don't know."
              error={err('cost')}
            />
          ) : (
            <HStack gap={2} vAlign="center">
              <Text color="secondary">
                Average cost{' '}
                {product.costMinor === null || product.costMinor === undefined ? 'Unknown' : formatMoney(product.costMinor, { currency, locale: shop.locale })}
              </Text>
              {onEditCost ? <WriteButton label="Change…" variant="ghost" size="sm" onClick={onEditCost} /> : null}
            </HStack>
          )
        ) : null}
        <Switch
          label="Track stock"
          description="Take it out of stock when it's used on a ticket, and warn when it runs low."
          value={f.trackStock}
          onChange={(v) => set('trackStock', v)}
        />
        {isNew && f.trackStock ? (
          <NumberInput
            label="Opening stock"
            isOptional
            isIntegerOnly
            min={0}
            max={99_999}
            description="How many you have now. Saved as opening stock at the cost above."
            value={f.openingStock ?? undefined}
            onChange={(v) => set('openingStock', v ?? null)}
          />
        ) : null}
        <HStack gap={3} wrap="wrap" vAlign="start">
          <NumberInput
            label="Reorder point"
            isOptional
            isIntegerOnly
            min={0}
            max={99_999}
            description="Low stock when on hand is at or below this. Leave empty to never mark it low."
            value={f.reorderPoint ?? undefined}
            onChange={(v) => set('reorderPoint', v ?? null)}
          />
          <NumberInput
            label="Reorder quantity"
            isOptional
            isIntegerOnly
            min={1}
            max={99_999}
            description="How many to order when it's low."
            value={f.reorderQty ?? undefined}
            onChange={(v) => set('reorderQty', v ?? null)}
            status={st(err('reorderQty'))}
          />
        </HStack>
        {canSupplier ? (
          <Selector
            label="Preferred supplier"
            isOptional
            hasSearch
            placeholder="No supplier"
            value={f.supplierId}
            onChange={(v) => set('supplierId', v ?? '')}
            options={[{ value: '', label: 'No supplier' }, ...(suppliers.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))]}
          />
        ) : product?.preferredSupplierName ? (
          <Text color="secondary">Preferred supplier: {product.preferredSupplierName}</Text>
        ) : null}
        <TextInput label="Supplier SKU" isOptional value={f.supplierSku} onChange={(v) => set('supplierSku', v)} />
        <ModelsEditor models={f.models} onChange={(m) => set('models', m)} error={err('models')} />
        <TextArea label="Notes" isOptional description="Only staff see this." value={f.notes} onChange={(v) => set('notes', v)} />
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={close} />
          {isNew ? <WriteButton label="Save and add another" variant="ghost" isDisabled={save.isPending} onClick={() => submit(true)} /> : null}
          <WriteButton label="Save product" variant="primary" isLoading={save.isPending} onClick={() => submit()} />
        </DialogFooter>
      </VStack>
      <AlertDialog
        isOpen={confirmDiscard}
        onOpenChange={(o) => !o && setConfirmDiscard(false)}
        title="Discard changes?"
        description="Your changes to this product won't be saved."
        actionLabel="Discard"
        onAction={onClose}
      />
    </VStack>
  );
}

function BarcodeOwnerLink({ error }: { error: unknown }) {
  const id = errorDetails(error, z.object({ productId: z.string() }))?.productId;
  return id ? <Link href={`/inventory/products/${id}`}>Open it</Link> : null;
}

function ModelsEditor({ models, onChange, error }: { models: CompatibleModelInput[]; onChange: (m: CompatibleModelInput[]) => void; error?: string }) {
  const types = Object.keys(DEVICE_TYPE_LABELS) as DeviceTypeValue[];
  const patch = (i: number, p: Partial<CompatibleModelInput>) => onChange(models.map((m, j) => (j === i ? { ...m, ...p } : m)));
  return (
    <VStack gap={2}>
      <Text weight="semibold">Fits these models</Text>
      {models.length === 0 ? (
        <Text type="supporting" color="secondary">
          Leave empty if it fits any device.
        </Text>
      ) : null}
      {models.map((m, i) => (
        <HStack key={i} gap={2} vAlign="end" wrap="wrap">
          <Selector
            label="Type"
            size="sm"
            value={m.deviceType}
            onChange={(v) => v && patch(i, { deviceType: v as DeviceTypeValue })}
            options={types.map((t) => ({ value: t, label: DEVICE_TYPE_LABELS[t] }))}
            width={120}
          />
          <TextInput label="Brand" size="sm" value={m.brand} onChange={(v) => patch(i, { brand: v })} width={120} />
          <TextInput label="Model" size="sm" isOptional value={m.model ?? ''} onChange={(v) => patch(i, { model: v })} width={160} />
          <IconButton label={`Remove ${m.model || m.brand || 'model'}`} icon={<Icon icon={XMarkIcon} />} variant="ghost" size="sm" onClick={() => onChange(models.filter((_, j) => j !== i))} />
        </HStack>
      ))}
      {error ? <Banner status="error" title={error} /> : null}
      <HStack>
        <WriteButton
          label="Add model"
          variant="ghost"
          size="sm"
          isDisabled={models.length >= MAX_COMPATIBLE_MODELS}
          onClick={() => onChange([...models, { deviceType: types.includes('PHONE' as DeviceTypeValue) ? ('PHONE' as DeviceTypeValue) : types[0]!, brand: '', model: null }])}
        />
      </HStack>
    </VStack>
  );
}
