import { INVENTORY_PATHS, ProductLookupResponse } from '@repairos/contracts';
import { apiFetch } from '@/lib/api';
import { apiPath } from '@/lib/sprint3-queries';

/** GET /api/products/lookup?code= (BC2): exact barcode/SKU match. null on failure. */
export async function lookupProduct(code: string): Promise<ProductLookupResponse | null> {
  try {
    return await apiFetch(apiPath(INVENTORY_PATHS.lookup, {}, { code }), ProductLookupResponse);
  } catch {
    return null;
  }
}
