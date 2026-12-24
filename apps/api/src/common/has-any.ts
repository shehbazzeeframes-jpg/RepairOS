/**
 * Sprint 6 (ES1.2, G17, contract ask 13): `hasAny` on list responses tells "nothing yet" (first use) from "no results"
 * (filters/search). It ignores the request's filters but keeps what the viewer may see at all (e.g. no erased customers,
 * no DRAFT purchase orders for receive-only users).
 *
 * Cost: free when the page has rows or a cursor (a later page means rows exist); otherwise one `EXISTS` probe on the
 * shop's index (LIMIT 1), so it never adds a count.
 */
export async function hasAnyRows(page: { itemCount: number; cursor?: string | null }, probe: () => Promise<unknown>): Promise<boolean> {
  if (page.itemCount > 0 || page.cursor) return true;
  const found = await probe();
  return Array.isArray(found) ? found.length > 0 : found !== null && found !== undefined;
}
