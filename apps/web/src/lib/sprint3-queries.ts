'use client';

/**
 * Sprint 3 reads and writes (spec sprint3 §0.2). Every response is parsed with the contract schema;
 * paths come from the contracts' `*_PATHS` constants. Keys are shop-scoped; ticket-derived data sits
 * under `['shop', id, 'tickets', …]` so the Sprint 2 "invalidate tickets" after a write refreshes it.
 */
import {
  ATTACHMENT_PATHS,
  AttachmentListResponse,
  ComposeContext,
  CustomerUpdateChannel,
  ErasePreview,
  MESSAGING_PATHS,
  MessageLogResponse,
  MessagingAccountsResponse,
  MessagingSettings,
  NotificationTemplateListResponse,
  PRICING_PATHS,
  PRINT_PATHS,
  PrintSettings,
  ProductListResponse,
  QUOTE_PATHS,
  QuoteRevisionListResponse,
  QuoteSendPreview,
  QuoteSettings,
  Service,
  ServiceListResponse,
  SmsUsageResponse,
  TermsVersion,
  TermsVersionListResponse,
  TicketItemsResponse,
  TicketMessageListResponse,
  ToSendResponse,
} from '@repairos/contracts';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { apiFetch } from './api';
import { SHOP_SCOPE } from './queries';
import { useShopId } from './shop-context';

/** `/api/tickets/:id/items` + `{ id }` → `/api/tickets/tkt_1/items`. Unknown params stay as `:name`. */
export function apiPath(template: string, params: Record<string, string> = {}, query?: Record<string, string | number | boolean | null | undefined>): string {
  const path = template.replace(/:(\w+)/g, (m, k: string) => (params[k] !== undefined ? encodeURIComponent(params[k]!) : m));
  if (!query) return path;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

export const qk3 = {
  items: (shopId: string, ticketId: string) => [SHOP_SCOPE, shopId, 'tickets', 'items', ticketId] as const,
  revisions: (shopId: string, ticketId: string) => [SHOP_SCOPE, shopId, 'tickets', 'revisions', ticketId] as const,
  attachments: (shopId: string, ticketId: string) => [SHOP_SCOPE, shopId, 'tickets', 'attachments', ticketId] as const,
  messages: (shopId: string, ticketId: string) => [SHOP_SCOPE, shopId, 'tickets', 'messages', ticketId] as const,
  compose: (shopId: string, ticketId: string, templateKey: string, channel: string) =>
    [SHOP_SCOPE, shopId, 'tickets', 'compose', ticketId, templateKey, channel] as const,
  sendPreview: (shopId: string, ticketId: string, channel: string) =>
    [SHOP_SCOPE, shopId, 'tickets', 'send-preview', ticketId, channel] as const,
  services: (shopId: string, search: string) => [SHOP_SCOPE, shopId, 'pricelist', 'services', search] as const,
  products: (shopId: string, search: string) => [SHOP_SCOPE, shopId, 'pricelist', 'products', search] as const,
  service: (shopId: string, id: string) => [SHOP_SCOPE, shopId, 'pricelist', 'service', id] as const,
  priceList: (shopId: string) => [SHOP_SCOPE, shopId, 'pricelist'] as const,
  printSettings: (shopId: string) => [SHOP_SCOPE, shopId, 'print-settings'] as const,
  terms: (shopId: string) => [SHOP_SCOPE, shopId, 'terms'] as const,
  termsVersions: (shopId: string) => [SHOP_SCOPE, shopId, 'terms', 'versions'] as const,
  quoteSettings: (shopId: string) => [SHOP_SCOPE, shopId, 'quote-settings'] as const,
  messaging: (shopId: string) => [SHOP_SCOPE, shopId, 'messaging'] as const,
  messagingSettings: (shopId: string) => [SHOP_SCOPE, shopId, 'messaging', 'settings'] as const,
  messagingAccounts: (shopId: string) => [SHOP_SCOPE, shopId, 'messaging', 'accounts'] as const,
  templates: (shopId: string) => [SHOP_SCOPE, shopId, 'messaging', 'templates'] as const,
  smsUsage: (shopId: string, month: string) => [SHOP_SCOPE, shopId, 'messaging', 'usage', month] as const,
  toSend: (shopId: string) => [SHOP_SCOPE, shopId, 'messaging', 'to-send'] as const,
  unmatched: (shopId: string) => [SHOP_SCOPE, shopId, 'messaging', 'unmatched'] as const,
  messageLog: (shopId: string, search: string) => [SHOP_SCOPE, shopId, 'messaging', 'log', search] as const,
  updateChannel: (shopId: string, customerId: string) => [SHOP_SCOPE, shopId, 'customers', 'update-channel', customerId] as const,
  erasePreview: (shopId: string, customerId: string) => [SHOP_SCOPE, shopId, 'customers', 'erase-preview', customerId] as const,
};

/** Live refresh while the ticket is open (QA2.5: an approval by link shows up). */
export const TICKET_LIVE_REFRESH_MS = 30_000;

export function useTicketItems(ticketId: string) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.items(shopId, ticketId),
    queryFn: () => apiFetch(apiPath(QUOTE_PATHS.items, { id: ticketId }), TicketItemsResponse),
    refetchOnWindowFocus: true,
    refetchInterval: TICKET_LIVE_REFRESH_MS,
  });
}

/** Write responses carry the whole quote: put them straight in the cache (totals are the server's). */
export function useSetItems(ticketId: string) {
  const shopId = useShopId();
  const client = useQueryClient();
  return (r: TicketItemsResponse) => {
    client.setQueryData(qk3.items(shopId, ticketId), r);
    void client.invalidateQueries({ queryKey: qk3.revisions(shopId, ticketId) });
    void client.invalidateQueries({ queryKey: [SHOP_SCOPE, shopId, 'tickets', 'timeline', ticketId] });
    void client.invalidateQueries({ queryKey: [SHOP_SCOPE, shopId, 'tickets', 'detail', ticketId] });
  };
}

export function useQuoteRevisions(ticketId: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.revisions(shopId, ticketId),
    queryFn: () => apiFetch(apiPath(QUOTE_PATHS.revisions, { id: ticketId }), QuoteRevisionListResponse),
    enabled,
  });
}

export function useQuoteSendPreview(ticketId: string, channel: string | null, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.sendPreview(shopId, ticketId, channel ?? ''),
    queryFn: () =>
      apiFetch(apiPath(QUOTE_PATHS.sendPreview, { id: ticketId }, { channel }), QuoteSendPreview),
    placeholderData: keepPreviousData,
    enabled,
  });
}

/** Signed URLs last 5 minutes: refetch after 4 (spec §5.3). */
export const SIGNED_URL_STALE_MS = 4 * 60_000;

export function useAttachments(ticketId: string) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.attachments(shopId, ticketId),
    queryFn: () => apiFetch(apiPath(ATTACHMENT_PATHS.list, { id: ticketId }), AttachmentListResponse),
    staleTime: SIGNED_URL_STALE_MS,
    refetchInterval: SIGNED_URL_STALE_MS,
  });
}

export function useTicketMessages(ticketId: string) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.messages(shopId, ticketId),
    queryFn: () => apiFetch(apiPath(MESSAGING_PATHS.ticketMessages, { id: ticketId }), TicketMessageListResponse),
    refetchOnWindowFocus: true,
    refetchInterval: TICKET_LIVE_REFRESH_MS,
  });
}

export function useCompose(ticketId: string, templateKey: string | null, channel: string | null, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.compose(shopId, ticketId, templateKey ?? '', channel ?? ''),
    queryFn: () =>
      apiFetch(apiPath(MESSAGING_PATHS.ticketCompose, { id: ticketId }, { templateKey, channel }), ComposeContext),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useServices(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.services(shopId, search),
    queryFn: () => apiFetch(`${PRICING_PATHS.services}?${search}`, ServiceListResponse),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useProducts(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.products(shopId, search),
    queryFn: () => apiFetch(`${PRICING_PATHS.products}?${search}`, ProductListResponse),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useService(id: string | null) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.service(shopId, id ?? ''),
    queryFn: () => apiFetch(apiPath(PRICING_PATHS.service, { id: id ?? '' }), Service),
    enabled: !!id,
  });
}

export function usePrintSettings(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.printSettings(shopId),
    queryFn: () => apiFetch(PRINT_PATHS.printSettings, PrintSettings),
    staleTime: SIGNED_URL_STALE_MS,
    enabled,
  });
}

export function useCurrentTerms(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.terms(shopId),
    queryFn: () => apiFetch(PRINT_PATHS.terms, TermsVersion),
    enabled,
  });
}

export function useTermsVersions(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.termsVersions(shopId),
    queryFn: () => apiFetch(PRINT_PATHS.termsVersions, TermsVersionListResponse),
    enabled,
  });
}

export function useQuoteSettings(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.quoteSettings(shopId),
    queryFn: () => apiFetch(QUOTE_PATHS.settings, QuoteSettings),
    staleTime: 60_000,
    enabled,
  });
}

export function useMessagingSettings(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.messagingSettings(shopId),
    queryFn: () => apiFetch(MESSAGING_PATHS.settings, MessagingSettings),
    enabled,
  });
}

export function useMessagingAccounts(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.messagingAccounts(shopId),
    queryFn: () => apiFetch(MESSAGING_PATHS.accounts, MessagingAccountsResponse),
    enabled,
  });
}

export function useTemplates(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.templates(shopId),
    queryFn: () => apiFetch(MESSAGING_PATHS.templates, NotificationTemplateListResponse),
    enabled,
  });
}

export function useSmsUsage(month: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.smsUsage(shopId, month),
    queryFn: () => apiFetch(apiPath(MESSAGING_PATHS.smsUsage, {}, { month }), SmsUsageResponse),
    enabled,
  });
}

export function useToSend(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.toSend(shopId),
    queryFn: () => apiFetch(MESSAGING_PATHS.toSend, ToSendResponse),
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    enabled,
  });
}

export function useUnmatched(enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.unmatched(shopId),
    queryFn: () => apiFetch(MESSAGING_PATHS.unmatched, MessageLogResponse),
    enabled,
  });
}

export function useMessageLog(search: string, enabled = true) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.messageLog(shopId, search),
    queryFn: () => apiFetch(`${MESSAGING_PATHS.log}?${search}`, MessageLogResponse),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useUpdateChannel(customerId: string | null) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.updateChannel(shopId, customerId ?? ''),
    queryFn: () =>
      apiFetch(apiPath(MESSAGING_PATHS.customerUpdateChannel, { id: customerId ?? '' }), CustomerUpdateChannel),
    enabled: !!customerId,
    retry: false,
  });
}

export const ERASE_PREVIEW_PATH = '/api/customers/:id/erase-preview';

export function useErasePreview(customerId: string, enabled: boolean) {
  const shopId = useShopId();
  return useQuery({
    queryKey: qk3.erasePreview(shopId, customerId),
    queryFn: () => apiFetch(apiPath(ERASE_PREVIEW_PATH, { id: customerId }), ErasePreview),
    enabled,
    retry: false,
  });
}

/** For writes that answer 204 / an ignored body. */
export const AnyBody = z.unknown();
