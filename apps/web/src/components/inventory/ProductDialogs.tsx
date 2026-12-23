'use client';

/* One host for every product dialog a page can open (list, product page, movements). */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import {
  INVENTORY_PATHS,
  InventoryProductDetail,
  InventoryProductListResponse,
  ProductCategory,
  type InventoryProduct,
} from '@repairos/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { z } from 'zod';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { qk4, useCategories, useInvalidateInventory } from '@/lib/inventory-queries';
import { useShopId } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { onHandText, plural } from '@/lib/stock-display';
import { FromLowStockDialog } from './FromLowStockDialog';
import { LabelPrintDialog, type LabelRow } from './LabelPrintDialog';
import { ProductDrawer } from './ProductDrawer';
import { ProductImportWizard } from './ProductImportWizard';
import { AdjustStockDialog, EditCostDialog, ReceiveStockDialog, StartTrackingDialog, StopTrackingDialog } from './StockDialogs';

export type ProductDialog =
  | { kind: 'new'; barcode?: string }
  | { kind: 'edit'; productId: string }
  | { kind: 'adjust'; product: InventoryProduct }
  | { kind: 'receive'; product: InventoryProduct }
  | { kind: 'start-tracking'; product: InventoryProduct }
  | { kind: 'stop-tracking'; product: InventoryProduct }
  | { kind: 'cost'; product: InventoryProduct }
  | { kind: 'archive'; products: InventoryProduct[] }
  | { kind: 'restore'; product: InventoryProduct }
  | { kind: 'labels'; items: LabelRow[]; canAdd?: boolean }
  | { kind: 'labels-low' }
  | { kind: 'categories' }
  | { kind: 'import' }
  | { kind: 'from-low-stock'; productIds?: string[] };

export function ProductDialogs({
  dialog,
  onClose,
  onOpen,
  onDone,
}: {
  dialog: ProductDialog | null;
  onClose: () => void;
  onOpen: (d: ProductDialog) => void;
  onDone?: () => void;
}) {
  if (!dialog) return null;
  switch (dialog.kind) {
    case 'new':
    case 'edit':
      return (
        <ProductDrawer
          productId={dialog.kind === 'edit' ? dialog.productId : null}
          initialBarcode={dialog.kind === 'new' ? dialog.barcode : undefined}
          onClose={onClose}
        />
      );
    case 'adjust':
      return <AdjustStockDialog product={dialog.product} onClose={onClose} />;
    case 'receive':
      return (
        <ReceiveStockDialog
          product={dialog.product}
          onClose={onClose}
          onPrintLabels={(quantity) => onOpen({ kind: 'labels', items: [{ product: dialog.product, quantity }] })}
        />
      );
    case 'start-tracking':
      return <StartTrackingDialog product={dialog.product} onClose={onClose} />;
    case 'stop-tracking':
      return <StopTrackingDialog product={dialog.product} onClose={onClose} />;
    case 'cost':
      return <EditCostDialog product={dialog.product} onClose={onClose} />;
    case 'archive':
      return (
        <ArchiveDialog
          products={dialog.products}
          onClose={() => {
            onDone?.();
            onClose();
          }}
        />
      );
    case 'restore':
      return <RestoreDialog product={dialog.product} onClose={onClose} />;
    case 'labels':
      return <LabelPrintDialog initial={dialog.items} canAdd={dialog.canAdd ?? true} onClose={onClose} />;
    case 'labels-low':
      return <LowLabels onClose={onClose} />;
    case 'categories':
      return <CategoriesDialog onClose={onClose} />;
    case 'import':
      return <ProductImportWizard onClose={onClose} />;
    case 'from-low-stock':
      return <FromLowStockDialog productIds={dialog.productIds} onClose={onClose} />;
  }
}

function LowLabels({ onClose }: { onClose: () => void }) {
  const shopId = useShopId();
  const q = useQuery({
    queryKey: qk4.products(shopId, 'labels-low'),
    queryFn: () => apiFetch(apiPath(INVENTORY_PATHS.products, {}, { stock: 'low', limit: 100 }), InventoryProductListResponse),
  });
  if (q.isPending)
    return (
      <Dialog isOpen onOpenChange={(o) => !o && onClose()} width={600}>
        <DialogHeader title="Print labels" onOpenChange={(o) => !o && onClose()} />
        <VStack padding={6}>
          <Spinner aria-label="Preparing labels…" />
        </VStack>
      </Dialog>
    );
  return <LabelPrintDialog initial={(q.data?.items ?? []).map((p) => ({ product: p, quantity: 1 }))} canAdd onClose={onClose} />;
}

function ArchiveDialog({ products, onClose }: { products: InventoryProduct[]; onClose: () => void }) {
  const showToast = useToast();
  const router = useRouter();
  const invalidate = useInvalidateInventory();
  const archive = useMutation({
    mutationFn: async () => {
      for (const p of products) {
        await apiFetch(apiPath(INVENTORY_PATHS.productArchive, { id: p.id }), InventoryProductDetail, { method: 'POST', json: { version: p.version } });
      }
    },
    onSuccess: () => {
      void invalidate();
      showToast({ body: products.length === 1 ? `${products[0]!.name} archived` : `${plural(products.length, 'product')} archived` });
      onClose();
    },
    onError: (e) => {
      void invalidate();
      if (hasErrorCode(e, 'PRODUCT_ON_OPEN_PO')) {
        const body = (e as { body?: { details?: { purchaseOrderId?: string; numberLabel?: string } } }).body;
        const po = body?.details;
        showToast({
          body: errorMessage(e, { numberLabel: po?.numberLabel }),
          type: 'error',
          ...(po?.purchaseOrderId
            ? { endContent: <Button label={`Open ${po.numberLabel ?? 'PO'}`} size="sm" variant="secondary" onClick={() => router.push(`/inventory/purchase-orders/${po.purchaseOrderId}`)} /> }
            : {}),
        });
        onClose();
      }
    },
  });
  const one = products[0]!;
  const withStock = products.filter((p) => (p.stock.onHand ?? 0) > 0);
  const title = products.length === 1 ? `Archive ${one.name}?` : `Archive ${plural(products.length, 'product')}?`;
  const description =
    products.length === 1
      ? `${withStock.length ? `${onHandText(one.stock.onHand)} in stock will stay on your books. ` : ''}It's hidden from pickers, search and low stock. You can restore it.`
      : `${withStock.length ? `${withStock.length} of them still have stock. ` : ''}They're hidden from pickers, search and low stock. You can restore them.`;
  return (
    <AlertDialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description={archive.isError && !hasErrorCode(archive.error, 'PRODUCT_ON_OPEN_PO') ? errorMessage(archive.error) : description}
      actionLabel="Archive"
      actionVariant="primary"
      isActionLoading={archive.isPending}
      onAction={() => archive.mutate()}
    />
  );
}

function RestoreDialog({ product, onClose }: { product: InventoryProduct; onClose: () => void }) {
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const restore = useMutation({
    mutationFn: () => apiFetch(apiPath(INVENTORY_PATHS.productRestore, { id: product.id }), InventoryProductDetail, { method: 'POST', json: { version: product.version } }),
    onSuccess: () => {
      void invalidate();
      showToast({ body: `${product.name} restored` });
      onClose();
    },
  });
  return (
    <AlertDialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={`Restore ${product.name}?`}
      description={restore.isError ? errorMessage(restore.error) : 'It shows in pickers, search and low stock again.'}
      actionLabel="Restore"
      actionVariant="primary"
      isActionLoading={restore.isPending}
      onAction={() => restore.mutate()}
    />
  );
}

// ---------- Categories (§5.4) ----------

function CategoriesDialog({ onClose }: { onClose: () => void }) {
  const shopId = useShopId();
  const client = useQueryClient();
  const categories = useCategories();
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<ProductCategory | null>(null);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: qk4.categories(shopId) });
    void client.invalidateQueries({ queryKey: qk4.inventoryAll(shopId) });
  };
  const add = useMutation({
    mutationFn: () => apiFetch(INVENTORY_PATHS.categories, ProductCategory, { method: 'POST', json: { name: name.trim() } }),
    onSuccess: () => {
      setName('');
      refresh();
    },
  });
  const rename = useMutation({
    mutationFn: (r: { id: string; name: string }) => apiFetch(apiPath(INVENTORY_PATHS.category, { id: r.id }), ProductCategory, { method: 'PATCH', json: { name: r.name.trim() } }),
    onSuccess: () => {
      setRenaming(null);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (c: ProductCategory) => apiFetch(apiPath(INVENTORY_PATHS.category, { id: c.id }, { moveProducts: c.productCount ? 'true' : undefined }), z.unknown(), { method: 'DELETE' }),
    onSuccess: () => {
      setDeleting(null);
      refresh();
    },
  });
  const items = categories.data?.items ?? [];
  const error = add.error ?? rename.error ?? remove.error;
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} width={520}>
      <DialogHeader title="Categories" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        {categories.isPending ? (
          <Spinner aria-label="Loading categories" />
        ) : items.length === 0 ? (
          <Text color="secondary">No categories yet. Add one here or while editing a product.</Text>
        ) : (
          <List hasDividers>
            {items.map((c) =>
              renaming?.id === c.id ? (
                <ListItem
                  key={c.id}
                  label={
                    <TextInput
                      label={`Rename ${c.name}`}
                      isLabelHidden
                      hasAutoFocus
                      size="sm"
                      value={renaming.name}
                      onChange={(v) => setRenaming({ id: c.id, name: v })}
                      onKeyDown={(e: React.KeyboardEvent) => {
                        if (e.key === 'Enter' && renaming.name.trim()) rename.mutate(renaming);
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setRenaming(null);
                        }
                      }}
                    />
                  }
                />
              ) : (
                <ListItem
                  key={c.id}
                  label={c.name}
                  description={plural(c.productCount, 'product')}
                  endContent={
                    <MoreMenu
                      label={`Actions for ${c.name}`}
                      alignment="end"
                      items={[
                        { label: 'Rename', onClick: () => setRenaming({ id: c.id, name: c.name }) },
                        { label: 'Delete', onClick: () => setDeleting(c) },
                      ]}
                    />
                  }
                />
              ),
            )}
          </List>
        )}
        {error ? <Banner status="error" title={errorMessage(error)} /> : null}
        <HStack gap={2} vAlign="end">
          <TextInput
            label="New category"
           
            value={name}
            onChange={setName}
            onKeyDown={(e: React.KeyboardEvent) => {
              if (e.key === 'Enter' && name.trim()) add.mutate();
            }}
            isDisabled={items.length >= 200}
            description={items.length >= 200 ? 'Up to 200 categories' : undefined}
          />
          <Button label="Add" isDisabled={!name.trim()} isLoading={add.isPending} onClick={() => add.mutate()} />
        </HStack>
      </VStack>
      <AlertDialog
        isOpen={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete “${deleting?.name ?? ''}”?`}
        description={deleting?.productCount ? `${plural(deleting.productCount, 'product')} move to No category.` : 'Delete this category.'}
        actionLabel="Delete"
        isActionLoading={remove.isPending}
        onAction={() => deleting && remove.mutate(deleting)}
      />
    </Dialog>
  );
}
