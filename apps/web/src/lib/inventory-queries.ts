'use client';

/**
 * Sprint 4 reads (spec sprint4 §0.2). Every response is parsed with the contract schema; paths come from
 * `INVENTORY_PATHS` / `PURCHASING_PATHS`. Keys are shop-scoped. Stock-derived data sits under
 * `['shop', id, 'inventory', …]` so one invalidation after a stock write refreshes every view of it
 * (product, lists, summary, low stock, movements, counts, purchase orders).
 */
import {
  INVENTORY_PATHS,
  TaxModeNotice,
  InventoryProductDetail,
  InventoryProductListResponse,
  InventorySettings,
  InventorySummary,
  LowStockResponse,
  PURCHASING_PATHS,
  ProductCategoryListResponse,
  ProductTicketUsageResponse,
  PurchaseOrderDetail,
  PurchaseOrderListResponse,
  SkuSuggestionResponse,
  StockCountDetail,
  StockCountListResponse,
  StockMovementListResponse,
  Supplier,
  SupplierListResponse,
  SupplierNamesResponse,
  type ProductKind,
} from '@repairos/contracts';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from './api';
import { SHOP_SCOPE } from './queries';
import { useShopId } from './shop-context';
import { apiPath } from './sprint3-queries';

const inv = (shopId: string) => [SHOP_SCOPE, shopId, 'inventory'] as const;

export const qk4 = {
  inventoryAll: inv,
  products: (shopId: string, search: string) => [...inv(shopId), 'products', search] as const,
  product: (shopId: string, id: string) => [...inv(shopId), 'product', id] as const,
  productTickets: (shopId: string, id: string) => [...inv(shopId), 'product-tickets', id] as const,
  movements: (shopId: string, search: string) => [...inv(shopId), 'movements', search] as const,
  summary: (shopId: string) => [...inv(shopId), 'summary'] as const,
  lowStock: (shopId: string) => [...inv(shopId), 'low-stock'] as const,
  categories: (shopId: string) => [...inv(shopId), 'categories'] as const,
  stockCounts: (shopId: string) => [...inv(shopId), 'stock-counts'] as const,
  stockCount: (shopId: string, id: string) => [...inv(shopId), 'stock-count', id] as const,
  supplierNames: (shopId: string) => [...inv(shopId), 'supplier-names'] as const,
  suppliers: (shopId: string, search: string) => [...inv(shopId), 'suppliers', search] as const,
  supplier: (shopId: string, id: string) => [...inv(shopId), 'supplier', id] as const,
  purchaseOrders: (shopId: string, search: string) => [...inv(shopId), 'purchase-orders', search] as const,
  purchaseOrder: (shopId: string, id: string) => [...inv(shopId), 'purchase-order', id] as const,
  settings: (shopId: string) => [SHOP_SCOPE, shopId, 'inventory-settings'] as const,
  skuSuggestion: (shopId: string, kind: ProductKind) => [SHOP_SCOPE, shopId, 'sku-suggestion', kind] as const,
  taxModeNotice: (shopId: string) => [SHOP_SCOPE, shopId, 'tax-mode-notice'] as const,
};

/**
 * Supplier detail / list paths not in `PURCHASING_PATHS` under these names (the list path doubles as the lite list
 * with `?names=1`, contract `SupplierListQuery`).
 */
export const supplierNamesPath = `${PURCHASING_PATHS.suppliers}?names=1`;

/** Every stock write: refresh every inventory view (never optimistic, spec §0.2). */
export function useInvalidateInventory() {
  const shopId = useShopId();
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: qk4.inventoryAll(shopId) });
}

/**
 * One `Idempotency-Key` per open dialog/page (C26): the same key on every submit attempt until `renew()` (after a
 * success or when the dialog is reopened).
 */
export function useIdempotencyKey(): { key: string; renew: () => void } {
  const [key, setKey] = useState(newIdempotencyKey);
  return { key, renew: () => setKey(newIdempotencyKey()) };
}

export function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function useInventorySummary(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.summary(shopId),
    queryFn: () => apiFetch(INVENTORY_PATHS.summary, InventorySummary),
    enabled,
  });
}

export function useProductList(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.products(shopId, search),
    queryFn: () => apiFetch(`${INVENTORY_PATHS.products}?${search}`, InventoryProductListResponse),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useProduct(id: string | null) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.product(shopId, id ?? ''),
    queryFn: () => apiFetch(apiPath(INVENTORY_PATHS.product, { id: id ?? '' }), InventoryProductDetail),
    enabled: !!id,
    retry: (n, err) => n < 2 && !(err && typeof err === 'object' && 'status' in err && (err as { status: number }).status === 404),
  });
}

export function useProductTickets(id: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.productTickets(shopId, id),
    queryFn: () => apiFetch(apiPath(INVENTORY_PATHS.productTickets, { id }), ProductTicketUsageResponse),
    enabled,
  });
}

export function useMovements(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.movements(shopId, search),
    queryFn: () => apiFetch(`${INVENTORY_PATHS.movements}?${search}`, StockMovementListResponse),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useLowStock(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.lowStock(shopId),
    queryFn: () => apiFetch(INVENTORY_PATHS.lowStock, LowStockResponse),
    enabled,
  });
}

export function useCategories(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.categories(shopId),
    queryFn: () => apiFetch(INVENTORY_PATHS.categories, ProductCategoryListResponse),
    staleTime: 30_000,
    enabled,
  });
}

export function useStockCounts(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.stockCounts(shopId),
    queryFn: () => apiFetch(INVENTORY_PATHS.stockCounts, StockCountListResponse),
    enabled,
  });
}

/** Refreshes on focus and every 30 s so lines saved by someone else show up (spec §8.3). */
export function useStockCount(id: string) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.stockCount(shopId, id),
    queryFn: () => apiFetch(apiPath(INVENTORY_PATHS.stockCount, { id }), StockCountDetail),
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,
  });
}

export function useSupplierNames(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.supplierNames(shopId),
    queryFn: () => apiFetch(supplierNamesPath, SupplierNamesResponse),
    staleTime: 30_000,
    enabled,
  });
}

export function useSuppliers(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.suppliers(shopId, search),
    queryFn: () => apiFetch(`${PURCHASING_PATHS.suppliers}?${search}`, SupplierListResponse),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useSupplier(id: string | null) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.supplier(shopId, id ?? ''),
    queryFn: () => apiFetch(apiPath(PURCHASING_PATHS.supplier, { id: id ?? '' }), Supplier),
    enabled: !!id,
  });
}

export function usePurchaseOrders(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.purchaseOrders(shopId, search),
    queryFn: () => apiFetch(`${PURCHASING_PATHS.purchaseOrders}?${search}`, PurchaseOrderListResponse),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function usePurchaseOrder(id: string | null) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.purchaseOrder(shopId, id ?? ''),
    queryFn: () => apiFetch(apiPath(PURCHASING_PATHS.purchaseOrder, { id: id ?? '' }), PurchaseOrderDetail),
    enabled: !!id,
  });
}

export function useInventorySettings(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.settings(shopId),
    queryFn: () => apiFetch(INVENTORY_PATHS.settings, InventorySettings),
    enabled,
  });
}

export function useSkuSuggestion(kind: ProductKind, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.skuSuggestion(shopId, kind),
    queryFn: () => apiFetch(apiPath(INVENTORY_PATHS.skuSuggestion, {}, { kind }), SkuSuggestionResponse),
    staleTime: 0,
    enabled,
  });
}

/** GET /api/shop/tax-mode-notice (spec G21) → `TaxModeNotice` (null = no notice). */
export function useTaxModeNotice(enabled: boolean) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk4.taxModeNotice(shopId),
    queryFn: () => apiFetch(INVENTORY_PATHS.taxModeNotice, TaxModeNotice),
    enabled,
    retry: false,
  });
}
