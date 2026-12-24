'use client';

/* Suppliers (spec sprint4 §12, SU1): list, supplier page, form dialog. */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { BreadcrumbItem, Breadcrumbs } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Switch } from '@astryxdesign/core/Switch';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { BuildingStorefrontIcon, PlusIcon } from '@heroicons/react/24/outline';
import {
  LIST_SEARCH_DEBOUNCE_MS,
  PURCHASING_PATHS,
  Supplier,
  type CreateSupplierInput,
  type UpdateSupplierInput,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { ArchivedBadge, StockCell } from '@/components/ui/StockBadge';
import { apiFetch, isApiRequestError } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useInvalidateInventory, useProductList, useSupplier, useSuppliers } from '@/lib/inventory-queries';
import { apiPath } from '@/lib/sprint3-queries';
import { useUrlSearch } from '@/lib/use-url-search';
import { DialogFooter } from './fields';
import { InventoryFrame } from './InventoryFrame';
import { PurchaseOrderTable } from './PurchaseOrderPages';
import { WriteButton } from '@/components/billing/BillingBanner';

const st = (m: string | undefined) => (m ? { type: 'error' as const, message: m } : undefined);

export function SupplierListPage() {
  const isNarrow = useMediaQuery('(max-width: 1279px)');
  const [q, setQ] = useState('');
  const [archived, setArchived] = useState(false);
  const search = useUrlSearch(q, (v) => setQ(v), LIST_SEARCH_DEBOUNCE_MS);
  const params = new URLSearchParams({ archived: archived ? 'all' : 'active', limit: '100' });
  if (q.trim()) params.set('q', q.trim());
  const list = useSuppliers(params.toString());
  const [editing, setEditing] = useState<Supplier | 'new' | null>(null);
  const [archiving, setArchiving] = useState<Supplier | null>(null);
  const rows = list.data?.items ?? [];
  const columns: TableColumn<Supplier>[] = [
    {
      key: 'name',
      header: 'Name',
      width: proportional(1, { minWidth: 180 }),
      renderCell: (s) => (
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Link href={`/inventory/suppliers/${s.id}`} weight="medium">
            {s.name}
          </Link>
          {s.archivedAt ? <ArchivedBadge /> : null}
        </HStack>
      ),
    },
    { key: 'contact', header: 'Contact', width: proportional(1, { minWidth: 120 }), renderCell: (s) => <Text color="secondary">{s.contactName ?? '—'}</Text> },
    { key: 'phone', header: 'Phone', width: pixel(150), renderCell: (s) => (s.phone ? <Link href={`tel:${s.phone}`}>{s.phone}</Link> : <Text color="secondary">—</Text>) },
    ...(!isNarrow
      ? [{ key: 'email', header: 'Email', width: proportional(1, { minWidth: 140 }), renderCell: (s: Supplier) => (s.email ? <Link href={`mailto:${s.email}`}>{s.email}</Link> : <Text color="secondary">—</Text>) }]
      : []),
    {
      key: 'open',
      header: 'Open POs',
      width: pixel(96),
      align: 'end',
      renderCell: (s) => (s.openPoCount ? <Link href={`/inventory/purchase-orders?supplier=${s.id}`}>{String(s.openPoCount)}</Link> : <Text color="secondary">0</Text>),
    },
    {
      key: 'products',
      header: 'Products',
      width: pixel(160),
      renderCell: (s) =>
        s.preferredProductCount ? <Link href={`/inventory/products?supplier=${s.id}`}>{`${s.preferredProductCount} prefer this supplier`}</Link> : <Text color="secondary">—</Text>,
    },
    {
      key: 'menu',
      header: '',
      width: pixel(48),
      renderCell: (s) => (
        <MoreMenu
          label={`Actions for ${s.name}`}
          alignment="end"
          items={[
            { label: 'Edit…', onClick: () => setEditing(s) },
            ...(!s.archivedAt ? [{ label: 'New purchase order', href: `/inventory/purchase-orders/new?supplier=${s.id}` } as DropdownMenuOption] : []),
            { label: s.archivedAt ? 'Restore' : 'Archive', onClick: () => setArchiving(s) },
          ]}
        />
      ),
    },
  ];
  return (
    <InventoryFrame tab="suppliers" actions={<WriteButton label="New supplier" variant="primary" icon={<Icon icon={PlusIcon} />} onClick={() => setEditing('new')} />}>
      <title>Suppliers · Inventory · RepairOS</title>
      <HStack gap={3} wrap="wrap" vAlign="end" role="search" aria-label="Filter suppliers">
        <TextInput type="search" label="Search suppliers" isLabelHidden placeholder="Search suppliers" startIcon="search" value={search.value} onChange={search.onChange} onBlur={search.onBlur} width={280} />
        <Switch label="Show archived" value={archived} onChange={setArchived} />
      </HStack>
      {list.isPending ? (
        <RowsSkeleton rows={5} label="Loading suppliers" />
      ) : list.isError ? (
        <LoadError error={list.error} onRetry={() => void list.refetch()} />
      ) : rows.length === 0 && ((!q && !archived) || list.data?.hasAny === false) ? (
        <EmptyState
          headingLevel={2}
          icon={<Icon icon={BuildingStorefrontIcon} size="lg" color="secondary" />}
          title="Add the suppliers you buy from"
          description="Suppliers make reordering one click: low-stock products are grouped by their preferred supplier."
          actions={<WriteButton label="New supplier" variant="primary" onClick={() => setEditing('new')} />}
        />
      ) : (
        <Table aria-label="Suppliers" data={rows} idKey="id" columns={columns} hasHover textOverflow="wrap" emptyState={<EmptyState isCompact title={`No suppliers match “${q}”`} />} />
      )}
      {editing ? <SupplierDialog supplier={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      {archiving ? <ArchiveSupplierDialog supplier={archiving} onClose={() => setArchiving(null)} /> : null}
    </InventoryFrame>
  );
}

export function SupplierDialog({ supplier, onClose, onSaved }: { supplier: Supplier | null; onClose: () => void; onSaved?: (s: Supplier) => void }) {
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const [f, setF] = useState({
    name: supplier?.name ?? '',
    contactName: supplier?.contactName ?? '',
    email: supplier?.email ?? '',
    phone: supplier?.phone ?? '',
    website: supplier?.website ?? '',
    address: supplier?.address ?? '',
    accountNumber: supplier?.accountNumber ?? '',
    leadTimeDays: supplier?.leadTimeDays ?? null,
    notes: supplier?.notes ?? '',
  });
  const [submitted, setSubmitted] = useState(false);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));
  const nameError = !f.name.trim() ? 'Enter a name' : undefined;
  const save = useMutation({
    mutationFn: () => {
      const fields = {
        name: f.name.trim(),
        contactName: f.contactName.trim() || null,
        email: f.email.trim() || null,
        phone: f.phone.trim() || null,
        website: f.website.trim() || null,
        address: f.address.trim() || null,
        accountNumber: f.accountNumber.trim() || null,
        leadTimeDays: f.leadTimeDays,
        notes: f.notes.trim() || null,
      };
      return supplier
        ? apiFetch(apiPath(PURCHASING_PATHS.supplier, { id: supplier.id }), Supplier, { method: 'PATCH', json: { version: supplier.version, ...fields } satisfies UpdateSupplierInput })
        : apiFetch(PURCHASING_PATHS.suppliers, Supplier, { method: 'POST', json: fields satisfies CreateSupplierInput });
    },
    onSuccess: (s) => {
      void invalidate();
      showToast({ body: supplier ? 'Supplier saved' : 'Supplier added' });
      onSaved?.(s);
      onClose();
    },
    onError: (e) => {
      if (hasErrorCode(e, 'SUPPLIER_DUPLICATE')) setIssues({ name: `You already have a supplier called ${f.name.trim()}` });
      else if (isApiRequestError(e) && e.body.issues?.length) setIssues(Object.fromEntries(e.body.issues.map((i) => [String(i.path[0] ?? ''), i.message])));
    },
  });
  const err = (k: string) => issues[k];
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={560}>
      <DialogHeader title={supplier ? `Edit ${supplier.name}` : 'New supplier'} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <TextInput label="Name" isRequired hasAutoFocus value={f.name} onChange={(v) => set('name', v)} status={st(err('name') ?? (submitted ? nameError : undefined))} />
        <TextInput label="Contact name" isOptional value={f.contactName} onChange={(v) => set('contactName', v)} />
        <HStack gap={3} wrap="wrap">
          <TextInput label="Email" type="email" isOptional value={f.email} onChange={(v) => set('email', v)} status={st(err('email'))} />
          <TextInput label="Phone" type="tel" isOptional value={f.phone} onChange={(v) => set('phone', v)} status={st(err('phone') ? 'Enter a phone number like +44 20 7946 0958' : undefined)} />
        </HStack>
        <TextInput label="Website" isOptional value={f.website} onChange={(v) => set('website', v)} status={st(err('website'))} />
        <TextArea label="Address" isOptional value={f.address} onChange={(v) => set('address', v)} />
        <HStack gap={3} wrap="wrap">
          <TextInput label="Our account number" isOptional description="Printed on purchase orders" value={f.accountNumber} onChange={(v) => set('accountNumber', v)} />
          <NumberInput label="Lead time (days)" isOptional isIntegerOnly min={0} max={180} description="For your reference" value={f.leadTimeDays ?? undefined} onChange={(v) => set('leadTimeDays', v ?? null)} />
        </HStack>
        <TextArea label="Notes" isOptional value={f.notes} onChange={(v) => set('notes', v)} />
        {save.isError && !hasErrorCode(save.error, 'SUPPLIER_DUPLICATE') && !Object.keys(issues).length ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton
            label="Save supplier"
            variant="primary"
            isLoading={save.isPending}
            onClick={() => {
              setSubmitted(true);
              setIssues({});
              if (!nameError) save.mutate();
            }}
          />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

function ArchiveSupplierDialog({ supplier, onClose }: { supplier: Supplier; onClose: () => void }) {
  const invalidate = useInvalidateInventory();
  const showToast = useToast();
  const restoring = !!supplier.archivedAt;
  const m = useMutation({
    mutationFn: () => apiFetch(apiPath(restoring ? PURCHASING_PATHS.supplierRestore : PURCHASING_PATHS.supplierArchive, { id: supplier.id }), Supplier, { method: 'POST', json: { version: supplier.version } }),
    onSuccess: () => {
      void invalidate();
      showToast({ body: restoring ? `${supplier.name} restored` : `${supplier.name} archived` });
      onClose();
    },
  });
  return (
    <AlertDialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={restoring ? `Restore ${supplier.name}?` : `Archive ${supplier.name}?`}
      description={
        m.isError
          ? errorMessage(m.error)
          : restoring
            ? 'It shows in pickers again.'
            : `It's hidden from pickers.${supplier.openPoCount ? ` Its ${supplier.openPoCount} open purchase ${supplier.openPoCount === 1 ? 'order continues' : 'orders continue'}.` : ''}`
      }
      actionLabel={restoring ? 'Restore' : 'Archive'}
      actionVariant="primary"
      isActionLoading={m.isPending}
      onAction={() => m.mutate()}
    />
  );
}

export function SupplierDetailPage({ id }: { id: string }) {
  const q = useSupplier(id);
  const [tab, setTab] = useState('open');
  const [editing, setEditing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  if (q.isPending) return <RowsSkeleton rows={5} label="Loading supplier" />;
  if (hasErrorCode(q.error, 'NOT_FOUND')) return <EmptyState headingLevel={1} title="This supplier doesn't exist" actions={<Button label="Back to suppliers" href="/inventory/suppliers" />} />;
  if (q.isError || !q.data) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  const s = q.data;
  return (
    <VStack gap={5}>
      <title>{`${s.name} · Suppliers · RepairOS`}</title>
      <Breadcrumbs>
        <BreadcrumbItem href="/inventory/products">Inventory</BreadcrumbItem>
        <BreadcrumbItem href="/inventory/suppliers">Suppliers</BreadcrumbItem>
        <BreadcrumbItem>{s.name}</BreadcrumbItem>
      </Breadcrumbs>
      <HStack gap={4} hAlign="between" vAlign="center" wrap="wrap">
        <HStack gap={2} vAlign="center">
          <Heading level={1}>{s.name}</Heading>
          {s.archivedAt ? <ArchivedBadge /> : null}
        </HStack>
        <HStack gap={2}>
          {!s.archivedAt ? <WriteButton label="New purchase order" variant="primary" href={`/inventory/purchase-orders/new?supplier=${s.id}`} /> : null}
          <WriteButton label="Edit" onClick={() => setEditing(true)} />
          <MoreMenu label={`More actions for ${s.name}`} alignment="end" items={[{ label: s.archivedAt ? 'Restore' : 'Archive', onClick: () => setArchiving(true) }]} />
        </HStack>
      </HStack>
      <Card padding={5}>
        <VStack gap={3} as="section" aria-labelledby="supplier-details">
          <Heading level={2} id="supplier-details">
            Details
          </Heading>
          <MetadataList label={{ position: 'start', width: 160 }}>
            <MetadataListItem label="Contact">{s.contactName ?? '—'}</MetadataListItem>
            <MetadataListItem label="Phone">{s.phone ? <Link href={`tel:${s.phone}`}>{s.phone}</Link> : '—'}</MetadataListItem>
            <MetadataListItem label="Email">{s.email ? <Link href={`mailto:${s.email}`}>{s.email}</Link> : '—'}</MetadataListItem>
            <MetadataListItem label="Website">{s.website ? <Link href={s.website.startsWith('http') ? s.website : `https://${s.website}`} isExternalLink>{s.website}</Link> : '—'}</MetadataListItem>
            <MetadataListItem label="Address">{s.address ?? '—'}</MetadataListItem>
            <MetadataListItem label="Our account number">{s.accountNumber ?? '—'}</MetadataListItem>
            <MetadataListItem label="Lead time">{s.leadTimeDays !== null ? `Usually ${s.leadTimeDays} ${s.leadTimeDays === 1 ? 'day' : 'days'}` : '—'}</MetadataListItem>
            {s.notes ? <MetadataListItem label="Notes">{s.notes}</MetadataListItem> : null}
          </MetadataList>
        </VStack>
      </Card>
      <TabList value={tab} onChange={setTab} hasDivider aria-label="Supplier orders and products">
        <Tab value="open" label="Open orders" />
        <Tab value="past" label="Past orders" />
        <Tab value="products" label="Products" />
      </TabList>
      {tab === 'products' ? <SupplierProducts supplierId={s.id} /> : <SupplierOrders supplierId={s.id} open={tab === 'open'} />}
      {editing ? <SupplierDialog supplier={s} onClose={() => setEditing(false)} /> : null}
      {archiving ? <ArchiveSupplierDialog supplier={s} onClose={() => setArchiving(false)} /> : null}
    </VStack>
  );
}

function SupplierOrders({ supplierId, open }: { supplierId: string; open: boolean }) {
  return <PurchaseOrderTable search={`supplierId=${supplierId}&status=${open ? 'open' : 'all'}`} hideSupplier pastOnly={!open} />;
}

function SupplierProducts({ supplierId }: { supplierId: string }) {
  const q = useProductList(`supplierId=${supplierId}&limit=100&sort=name`);
  if (q.isPending) return <RowsSkeleton rows={3} label="Loading products" />;
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <Table
      aria-label="Products from this supplier"
      data={q.data.items}
      idKey="id"
      density="compact"
      columns={[
        { key: 'name', header: 'Name', width: proportional(1, { minWidth: 200 }), renderCell: (p) => <Link href={`/inventory/products/${p.id}`}>{p.name}</Link> },
        { key: 'onHand', header: 'On hand', width: pixel(180), align: 'end', renderCell: (p) => <StockCell onHand={p.stock.onHand} status={p.stock.status} /> },
        { key: 'reorder', header: 'Reorder at', width: pixel(96), align: 'end', renderCell: (p) => <Text hasTabularNumbers>{p.stock.reorderPoint ?? '—'}</Text> },
        { key: 'sku', header: 'Supplier SKU', width: pixel(140), renderCell: (p) => <Text color="secondary">{p.supplierSku ?? '—'}</Text> },
      ]}
      emptyState={<EmptyState isCompact title="No products prefer this supplier" />}
    />
  );
}
