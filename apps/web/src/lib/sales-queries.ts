'use client';

/**
 * Sprint 5 reads (spec sprint5 §0.2). Keys are shop-scoped; everything money-derived sits under
 * `['shop', id, 'sales', …]` so one invalidation after a money write refreshes every sales view. Money writes are
 * never optimistic; `useInvalidateMoney` also refreshes tickets, customers, inventory and the dashboard.
 */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { qk4 } from './inventory-queries';
import { SHOP_SCOPE, qk } from './queries';
import {
  getCustomerInvoices,
  getDeviceWarranty,
  getInvoice,
  getRefund,
  getRefundable,
  getRegisterSession,
  getSalesSettings,
  listInvoices,
  listRegisterSessions,
  listRegisters,
} from './sales-api';
import { useShopId } from './shop-context';

const sales = (shopId: string) => [SHOP_SCOPE, shopId, 'sales'] as const;

export const qk5 = {
  salesAll: sales,
  salesSettings: (shopId: string) => [SHOP_SCOPE, shopId, 'sales-settings'] as const,
  registers: (shopId: string) => [...sales(shopId), 'registers'] as const,
  registerSession: (shopId: string, id: string) => [...sales(shopId), 'session', id] as const,
  registerSessions: (shopId: string, search: string) => [...sales(shopId), 'sessions', search] as const,
  invoices: (shopId: string, search: string) => [...sales(shopId), 'invoices', search] as const,
  invoice: (shopId: string, id: string) => [...sales(shopId), 'invoice', id] as const,
  invoiceRefundable: (shopId: string, id: string) => [...sales(shopId), 'refundable', id] as const,
  refund: (shopId: string, id: string) => [...sales(shopId), 'refund', id] as const,
  customerInvoices: (shopId: string, customerId: string) => [...sales(shopId), 'customer-invoices', customerId] as const,
  deviceWarranty: (shopId: string, deviceId: string) => [...sales(shopId), 'device-warranty', deviceId] as const,
};

/** After any money write (§0.2): every sales view, tickets, customers, stock and the dashboard. */
export function useInvalidateMoney() {
  const shopId = useShopId();
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: qk5.salesAll(shopId) }),
      client.invalidateQueries({ queryKey: qk.ticketsAll(shopId) }),
      client.invalidateQueries({ queryKey: qk.customersAll(shopId) }),
      client.invalidateQueries({ queryKey: qk4.inventoryAll(shopId) }),
    ]);
}

export function useSalesSettings(enabled = true) {
  const shopId = useShopId();
  return useQuery({ queryKey: qk5.salesSettings(shopId), queryFn: getSalesSettings, enabled, staleTime: 30_000 });
}

/** All registers incl. archived (the picker filters; history needs archived names). */
export function useRegisters(enabled = true) {
  const shopId = useShopId();
  return useQuery({ queryKey: qk5.registers(shopId), queryFn: () => listRegisters('all'), enabled, refetchOnWindowFocus: true });
}

export function useRegisterSession(id: string | null | undefined, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk5.registerSession(shopId, id ?? ''),
    queryFn: () => getRegisterSession(id ?? ''),
    enabled: enabled && !!id,
  });
}

export function useRegisterSessions(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk5.registerSessions(shopId, search),
    queryFn: () => listRegisterSessions(search),
    enabled,
    placeholderData: keepPreviousData,
  });
}

export function useInvoices(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({ queryKey: qk5.invoices(shopId, search), queryFn: () => listInvoices(search), enabled, placeholderData: keepPreviousData });
}

export function useInvoice(id: string) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk5.invoice(shopId, id),
    queryFn: () => getInvoice(id),
    retry: (n, err) => n < 2 && !(err && typeof err === 'object' && 'status' in err && (err as { status: number }).status === 404),
  });
}

export function useRefundable(id: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({ queryKey: qk5.invoiceRefundable(shopId, id), queryFn: () => getRefundable(id), enabled, staleTime: 0 });
}

export function useRefund(id: string) {
  const shopId = useShopId();
  return useQuery({ queryKey: qk5.refund(shopId, id), queryFn: () => getRefund(id), retry: 1 });
}

export function useCustomerInvoices(customerId: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({ queryKey: qk5.customerInvoices(shopId, customerId), queryFn: () => getCustomerInvoices(customerId), enabled });
}

export function useDeviceWarranty(deviceId: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({ queryKey: qk5.deviceWarranty(shopId, deviceId), queryFn: () => getDeviceWarranty(deviceId), enabled, retry: false });
}
