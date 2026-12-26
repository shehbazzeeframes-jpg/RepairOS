'use client';

/*
 * Global search (spec §10; ⌘K / "/"): Astryx CommandPalette. Empty input shows Recent (this
 * browser, per user + shop, A19) and Actions; typing searches tickets, customers and devices
 * (GET /api/search), grouped, each group only with its permission. An exact ticket number or a
 * full IMEI/serial puts that result first, so a scanner's ↵ jumps straight there.
 */

import { CommandPalette } from '@astryxdesign/core/CommandPalette';
import { Text } from '@astryxdesign/core/Text';
import {
  GLOBAL_SEARCH_DEBOUNCE_MS,
  GLOBAL_SEARCH_PATH,
  GlobalSearchResponse,
  maskIdentifier,
} from '@repairos/contracts';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useCan } from './RequirePermission';
import { onHandText } from '@/lib/stock-display';
import { formatMoney } from '@/lib/format';
import { invoiceStatusLabel } from '@/lib/sales-display';
import { apiFetch } from '@/lib/api';
import { readRecent } from '@/lib/recent-items';
import { useSession } from '@/lib/shop-context';

interface SearchItem {
  id: string;
  label: string;
  auxiliaryData: { group: string; description?: string; href: string };
  [key: string]: unknown;
}

/** Pure: palette rows for a response (exact match first; "See all" last). */
export function searchItems(
  q: string,
  r: GlobalSearchResponse,
  opts: { canTickets: boolean; canCustomers: boolean; canProducts?: boolean; canInvoices?: boolean; locale?: string },
): SearchItem[] {
  const items: SearchItem[] = [];
  if (opts.canTickets) {
    for (const t of r.tickets) {
      items.push({
        id: `ticket:${t.id}`,
        label: t.externalRef ? `${t.numberLabel} · Previous system #${t.externalRef.replace(/^#/, "")} · ${t.customerDisplayName}` : `${t.numberLabel} · ${t.customerDisplayName}`,
        auxiliaryData: {
          group: 'Tickets',
          description: `${t.deviceLabel} · ${t.status.name}`,
          href: `/tickets/${t.id}`,
        },
      });
    }
  }
  // Sprint 5 (spec sprint5 §17): Invoices group after Tickets (`pos.sell`); credit notes show a negative total.
  const invoices = opts.canInvoices ? (r.invoices ?? []).slice(0, 5) : [];
  for (const i of invoices) {
    const total = formatMoney(i.kind === 'credit_note' ? -Math.abs(i.totalMinor) : i.totalMinor, { currency: i.currency, locale: opts.locale ?? 'en-US' });
    items.push({
      id: `${i.kind}:${i.id}`,
      label: i.isExactMatch ? `Exact match: ${i.numberDisplay}` : i.numberDisplay,
      auxiliaryData: {
        group: 'Invoices',
        description:
          i.kind === 'credit_note'
            ? `credit note · ${total.replace('-', '\u2212')}`
            : [i.billToName, total, i.status ? invoiceStatusLabel(i.status, i.totalMinor) : null].filter(Boolean).join(' · '),
        href: i.kind === 'credit_note' ? `/sales/credit-notes/${i.id}` : `/sales/invoices/${i.id}`,
      },
    });
  }
  if (opts.canCustomers) {
    for (const c of r.customers) {
      items.push({
        id: `customer:${c.id}`,
        label: c.displayName,
        auxiliaryData: {
          group: 'Customers',
          description: [c.primaryPhone, c.email].filter(Boolean).join(' · ') || undefined,
          href: `/customers/${c.id}`,
        },
      });
    }
    for (const d of r.devices) {
      items.push({
        id: `device:${d.id}`,
        label: `${d.label} · ${d.customer.displayName}`,
        auxiliaryData: {
          group: 'Devices',
          description: [
            d.imei
              ? `IMEI ${maskIdentifier(d.imei)}`
              : d.serial
                ? `Serial ${maskIdentifier(d.serial)}`
                : null,
            d.latestTicket ? `Latest ticket ${d.latestTicket.numberLabel}` : null,
          ]
            .filter(Boolean)
            .join(' · '),
          href: d.latestTicket ? `/tickets/${d.latestTicket.id}` : `/customers/${d.customer.id}`,
        },
      });
    }
  }
  // Sprint 4 BC2.1 (spec sprint4 §18): Products group, max 5; an exact barcode/SKU hit goes first of all.
  const products = opts.canProducts ? (r.products ?? []).slice(0, 5) : [];
  for (const p of products) {
    items.push({
      id: `product:${p.id}`,
      label: p.isExactMatch ? `Exact match: ${p.name}` : p.name,
      auxiliaryData: {
        group: 'Products',
        description: [`SKU ${p.sku}`, p.onHand === null ? 'Not tracked' : `${onHandText(p.onHand)} in stock`, p.archived ? 'Archived' : null]
          .filter(Boolean)
          .join(' · '),
        href: `/inventory/products/${p.id}`,
      },
    });
  }
  const exact = r.exactMatch;
  const exactProduct = products.find((p) => p.isExactMatch);
  if (!exact && exactProduct) {
    const i = items.findIndex((x) => x.id === `product:${exactProduct.id}`);
    if (i > 0) items.unshift(...items.splice(i, 1));
  }
  if (exact) {
    // Sprint 5 adds invoice / credit-note exact matches (rows rendered by the sales UI).
    const key =
      exact.kind === 'ticket' ? `ticket:${exact.ticketId}` : exact.kind === 'device' ? `device:${exact.deviceId}` : exact.kind === 'invoice' ? `invoice:${exact.invoiceId}` : `credit_note:${exact.refundId}`;
    const i = items.findIndex((x) => x.id === key);
    if (i > 0) items.unshift(...items.splice(i, 1));
  }
  if (opts.canTickets) {
    items.push({
      id: `all:${q}`,
      label: 'See all ticket results',
      auxiliaryData: { group: 'Tickets', href: `/tickets?view=all&q=${encodeURIComponent(q)}` },
    });
  }
  if (invoices.length) {
    items.push({
      id: `all-invoices:${q}`,
      label: `See all invoices matching “${q}”`,
      auxiliaryData: { group: 'Invoices', href: `/sales/invoices?q=${encodeURIComponent(q)}` },
    });
  }
  if (products.length) {
    items.push({
      id: `all-products:${q}`,
      label: `See all products matching “${q}”`,
      auxiliaryData: { group: 'Products', href: `/inventory/products?q=${encodeURIComponent(q)}` },
    });
  }
  return items;
}

export function CommandSearch({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const { me, shop } = useSession();
  const can = useCan();
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  const canTickets = can('tickets.view');
  const canCustomers = can('customers.view');
  const canProducts = can('inventory.view');
  const canInvoices = can('pos.sell');
  const canCreate = can('tickets.create');
  const canManage = can('customers.manage');

  const source = useMemo(() => {
    const hrefs = new Map<string, string>();
    /** The top result of the latest search (an exact match is first). */
    const top: { current: string | null } = { current: null };
    const ctl: { current: AbortController | null } = { current: null };
    const remember = (items: SearchItem[]) => {
      for (const i of items) hrefs.set(i.id, i.auxiliaryData.href);
      return items;
    };
    return {
      hrefs,
      top,
      bootstrap: () =>
        remember([
          ...readRecent(me.user.id, shop.id).map<SearchItem>((r) => ({
            id: `recent:${r.kind}:${r.id}`,
            label: r.label,
            auxiliaryData: {
              group: 'Recent',
              description: r.kind === 'ticket' ? 'Ticket' : 'Customer',
              href: r.kind === 'ticket' ? `/tickets/${r.id}` : `/customers/${r.id}`,
            },
          })),
          ...(canCreate
            ? [
                {
                  id: 'action:new-ticket',
                  label: 'New ticket',
                  auxiliaryData: { group: 'Actions', href: '/tickets/new' },
                },
              ]
            : []),
          ...(canManage
            ? [
                {
                  id: 'action:new-customer',
                  label: 'New customer',
                  auxiliaryData: { group: 'Actions', href: '/customers/new' },
                },
              ]
            : []),
        ]),
      search: async (query: string): Promise<SearchItem[]> => {
        const q = query.trim();
        top.current = null;
        if (q.length < 2) return [];
        ctl.current?.abort();
        const controller = new AbortController();
        ctl.current = controller;
        await new Promise((r) => window.setTimeout(r, GLOBAL_SEARCH_DEBOUNCE_MS));
        if (controller.signal.aborted) return [];
        try {
          const r = await apiFetch(
            `${GLOBAL_SEARCH_PATH}?q=${encodeURIComponent(q)}`,
            GlobalSearchResponse,
            {
              signal: controller.signal,
            },
          );
          setFailed(false);
          const items = remember(searchItems(q, r, { canTickets, canCustomers, canProducts, canInvoices, locale: shop.locale }));
          top.current = items[0]?.id ?? null;
          return items;
        } catch {
          if (!controller.signal.aborted) setFailed(true);
          return [];
        }
      },
    };
  }, [me.user.id, shop.id, shop.locale, canTickets, canCustomers, canProducts, canInvoices, canCreate, canManage]);

  // ↵ with nothing highlighted opens the top result (a scanned ticket number or IMEI jumps there).
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      const input = document.activeElement;
      if (!(input instanceof HTMLInputElement) || input.getAttribute('aria-activedescendant'))
        return;
      const href = source.top.current ? source.hrefs.get(source.top.current) : undefined;
      if (!href) return;
      e.preventDefault();
      e.stopPropagation();
      onOpenChange(false);
      router.push(href);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, source, onOpenChange, router]);

  return (
    <CommandPalette<SearchItem>
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      label="Search RepairOS"
      width={640}
      searchSource={source}
      emptySearchText={failed ? "Search isn't working right now." : 'Nothing found.'}
      emptyBootstrapText="Type to search tickets, customers and devices"
      renderItem={(item) => (
        <>
          <Text maxLines={1}>{item.label}</Text>
          {item.auxiliaryData.description ? (
            <Text type="supporting" color="secondary" maxLines={1}>
              {item.auxiliaryData.description}
            </Text>
          ) : null}
        </>
      )}
      onValueChange={(value) => {
        const href = source.hrefs.get(value);
        onOpenChange(false);
        if (href) router.push(href);
      }}
    />
  );
}
