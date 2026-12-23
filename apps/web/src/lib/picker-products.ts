/**
 * Pickers (ticket quote, price-list service parts) list parts with GET /api/products, which answers
 * `InventoryProductListResponse` since Sprint 4 (`inventory.view`).
 */
import { InventoryProductListResponse, type InventoryProductRow } from '@repairos/contracts';

export type PickerPart = InventoryProductRow;
export const PickerProductList = InventoryProductListResponse;
export type PickerProductList = InventoryProductListResponse;

export function partStock(p: PickerPart): InventoryProductRow['stock'] {
  return p.stock;
}
