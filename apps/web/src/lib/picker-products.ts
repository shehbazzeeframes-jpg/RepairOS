/**
 * Sprint 4: GET /api/products answers `InventoryProductListResponse` (stock, category, barcode…) where Sprint 3
 * answered `ProductListResponse`. Both use the same path, so pickers accept either shape until every API build is on
 * Sprint 4; parsing only the old shape would make parts silently vanish from the ticket picker.
 */
import { InventoryProductRow, ProductSearchResult } from '@repairos/contracts';
import { z } from 'zod';

export const PickerPart = z.union([InventoryProductRow, ProductSearchResult]);
export type PickerPart = z.infer<typeof PickerPart>;
export const PickerProductList = z.object({ items: z.array(PickerPart), nextCursor: z.string().nullable() });
export type PickerProductList = z.infer<typeof PickerProductList>;

/** The Sprint 4 stock block when the API sent it. */
export function partStock(p: PickerPart): InventoryProductRow['stock'] | null {
  return 'stock' in p ? p.stock : null;
}
