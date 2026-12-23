'use client';

/* Inventory product picker (spec sprint4 §0.1): Typeahead over GET /api/products, with stock in each description. */

import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import { INVENTORY_PATHS, InventoryProductListResponse, type InventoryProductRow } from '@repairos/contracts';
import { useMemo } from 'react';
import { apiFetch } from '@/lib/api';
import { apiPath } from '@/lib/sprint3-queries';
import { stockPhrase } from '@/lib/stock-display';

interface Option {
  id: string;
  label: string;
  auxiliaryData: InventoryProductRow;
}

export function productOptionDescription(p: Pick<InventoryProductRow, 'sku' | 'stock'>): string {
  return [`SKU ${p.sku}`, stockPhrase(p.stock)].join(' · ');
}

export function ProductPicker({
  label = 'Add a product',
  isLabelHidden,
  onPick,
  width = 360,
  isDisabled,
  excludeIds,
  size,
}: {
  label?: string;
  isLabelHidden?: boolean;
  onPick: (p: InventoryProductRow) => void;
  width?: number | '100%';
  isDisabled?: boolean;
  excludeIds?: ReadonlySet<string>;
  size?: 'sm' | 'md';
}) {
  const source = useMemo(
    () => ({
      bootstrap: async (): Promise<Option[]> => [],
      search: async (q: string): Promise<Option[]> => {
        const r = await apiFetch(apiPath(INVENTORY_PATHS.products, {}, { q, limit: 8 }), InventoryProductListResponse).catch(() => ({ items: [] as InventoryProductRow[] }));
        return r.items.filter((p) => !p.archivedAt && !excludeIds?.has(p.id)).map((p) => ({ id: p.id, label: p.name, auxiliaryData: p }));
      },
    }),
    [excludeIds],
  );
  return (
    <Typeahead<Option>
      label={label}
      isLabelHidden={isLabelHidden}
      placeholder="Search name, SKU or barcode"
      startIcon="search"
      searchSource={source}
      value={null}
      isDisabled={isDisabled}
      hasClear={false}
      minQueryLength={1}
      debounceMs={150}
      maxMenuItems={8}
      width={width}
      size={size}
      emptySearchText="No products match"
      onChange={(item) => item && onPick(item.auxiliaryData)}
      renderItem={(item) => <TypeaheadItem item={item} description={productOptionDescription(item.auxiliaryData)} />}
    />
  );
}
