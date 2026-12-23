'use client';

/*
 * One-box service/part picker (spec sprint3 §3.3, PL2): suggestions before typing (services linked
 * to the ticket's issues for this device), then services and parts in one ranked list.
 */

import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import {
  PRICING_PATHS,
  SERVICE_MATCH_GROUP_ORDER,
  ServiceListResponse,
  type IssueCode,
  type Service,
  type ServiceSearchResult,
  type TicketItemSource,
} from '@repairos/contracts';
import { useMemo, useState } from 'react';
import { ServiceEditor } from '@/components/settings/PriceListEditors';
import { apiFetch } from '@/lib/api';
import { PickerProductList, partStock, type PickerPart } from '@/lib/picker-products';
import { durationText } from '@/lib/quote';
import { stockPhrase } from '@/lib/stock-display';
import { apiPath } from '@/lib/sprint3-queries';

export interface PickerOption {
  id: string;
  label: string;
  auxiliaryData:
    | { kind: 'SERVICE'; service: ServiceSearchResult }
    | { kind: 'PART'; part: PickerPart };
}

/** The last menu item for `pricelist.manage`: "Add “q” to your price list" (spec §3.3 empty state). */
interface AddOption {
  id: string;
  label: string;
  auxiliaryData: { kind: 'ADD'; query: string };
}
type MenuOption = PickerOption | AddOption;

export const addToPriceListLabel = (q: string) => `Add “${q.trim()}” to your price list`;

/** Results plus, for price-list managers, the "Add “q”…" item at the end (also when nothing matched). */
export function withAddOption(results: PickerOption[], q: string, canManage: boolean): MenuOption[] {
  const query = q.trim();
  if (!canManage || query.length < 2) return results;
  return [...results, { id: `add:${query}`, label: addToPriceListLabel(query), auxiliaryData: { kind: 'ADD', query } }];
}

/** A just-created service as a picker option, so it is added like any other pick. */
export function optionFromService(s: Service): PickerOption {
  const service: ServiceSearchResult = {
    id: s.id,
    code: s.code,
    name: s.name,
    deviceType: s.deviceType,
    brand: s.brand,
    model: s.model,
    issueCode: s.issueCode,
    priceMinor: s.priceMinor,
    currency: s.currency,
    priceIncludesTax: s.priceIncludesTax,
    taxClass: s.taxClass,
    durationMinutes: s.durationMinutes,
    warrantyDays: s.warrantyDays,
    archivedAt: s.archivedAt,
    rankGroup: s.model ? 'EXACT_MODEL' : s.brand ? 'BRAND' : s.deviceType ? 'TYPE' : 'ANY',
    isSuggested: false,
    appliesToLabel: [s.brand, s.model].filter(Boolean).join(' ') || 'Any device',
    partCount: s.parts.length,
  };
  return { id: `s:${s.id}`, label: s.name, auxiliaryData: { kind: 'SERVICE', service } };
}

const PICKER_LIMIT = 8;

export function sourceOf(o: PickerOption): TicketItemSource {
  return o.auxiliaryData.kind === 'SERVICE'
    ? { kind: 'SERVICE', serviceId: o.auxiliaryData.service.id }
    : { kind: 'PART', productId: o.auxiliaryData.part.id };
}

export function optionPriceMinor(o: PickerOption): number {
  return o.auxiliaryData.kind === 'SERVICE' ? o.auxiliaryData.service.priceMinor : o.auxiliaryData.part.priceMinor;
}

const rank = (g: string) => SERVICE_MATCH_GROUP_ORDER.indexOf(g as never);

/** Services first by match group, then parts by match group (both lists already ranked by the API). */
export function mergePickerResults(
  services: readonly ServiceSearchResult[],
  parts: readonly PickerPart[],
): PickerOption[] {
  const s = [...services]
    .filter((x) => !x.archivedAt)
    .sort((a, b) => Number(b.isSuggested) - Number(a.isSuggested) || rank(a.rankGroup) - rank(b.rankGroup))
    .map((service): PickerOption => ({ id: `s:${service.id}`, label: service.name, auxiliaryData: { kind: 'SERVICE', service } }));
  const p = [...parts]
    .filter((x) => !x.archivedAt)
    .sort((a, b) => rank(a.rankGroup) - rank(b.rankGroup))
    .map((part): PickerOption => ({ id: `p:${part.id}`, label: part.name, auxiliaryData: { kind: 'PART', part } }));
  return [...s, ...p].slice(0, PICKER_LIMIT * 2);
}

export function optionDescription(o: PickerOption, money: (n: number) => string): string {
  if (o.auxiliaryData.kind === 'SERVICE') {
    const s = o.auxiliaryData.service;
    return [
      s.isSuggested ? 'Suggested for this device' : s.rankGroup === 'OTHER_MODEL' ? `Other model · ${s.appliesToLabel}` : s.appliesToLabel,
      s.priceMinor === 0 ? 'Free' : money(s.priceMinor),
      durationText(s.durationMinutes),
      s.warrantyDays ? `${s.warrantyDays}-day warranty` : null,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  const p = o.auxiliaryData.part;
  const stock = partStock(p);
  return [
    p.rankGroup === 'OTHER_MODEL' ? 'Other model' : null,
    `SKU ${p.sku}`,
    p.priceMinor === 0 ? 'Free' : money(p.priceMinor),
    stock ? stockPhrase(stock) : null,
    p.kind === 'ACCESSORY' ? 'Accessory' : 'Part',
  ]
    .filter(Boolean)
    .join(' · ');
}

export interface ServicePickerProps {
  /** Ranks results for this device (ticket); check-in passes the draft device instead. */
  deviceId?: string | null;
  device?: { type: string; brand: string; model: string } | null;
  issueCodes: readonly IssueCode[];
  canSeeParts: boolean;
  money: (n: number) => string;
  onPick: (o: PickerOption) => void;
  isFull?: boolean;
  isDisabled?: boolean;
  modelHint?: string | null;
  width?: number | '100%';
  /** `pricelist.manage`: offers "Add “q” to your price list" (creates the service, then adds it). */
  canManagePriceList?: boolean;
}

export function ServicePicker({
  deviceId,
  device,
  issueCodes,
  canSeeParts,
  money,
  onPick,
  isFull,
  isDisabled,
  modelHint,
  width = 420,
  canManagePriceList = false,
}: ServicePickerProps) {
  const [adding, setAdding] = useState<string | null>(null);
  const issuesKey = issueCodes.join(',');
  const deviceType = device?.type;
  const deviceBrand = device?.brand;
  const deviceModel = device?.model;
  const source = useMemo(
    () => ({
      bootstrap: async (): Promise<PickerOption[]> => {
        if (!issuesKey) return [];
        try {
          const r = await apiFetch(
            apiPath(PRICING_PATHS.serviceSuggestions, {}, {
              deviceId: deviceId ?? undefined,
              deviceType: deviceId ? undefined : deviceType,
              brand: deviceId ? undefined : deviceBrand,
              model: deviceId ? undefined : deviceModel,
              issueCode: issuesKey,
            }),
            ServiceListResponse,
          );
          return mergePickerResults(r.items, []);
        } catch {
          return [];
        }
      },
      search: async (q: string): Promise<MenuOption[]> => {
        const query = { q, deviceId: deviceId ?? undefined, limit: PICKER_LIMIT };
        const [services, parts] = await Promise.all([
          apiFetch(apiPath(PRICING_PATHS.services, {}, query), ServiceListResponse).catch(() => ({ items: [] as ServiceSearchResult[] })),
          canSeeParts
            ? apiFetch(apiPath(PRICING_PATHS.products, {}, query), PickerProductList).catch(() => ({ items: [] as PickerPart[] }))
            : Promise.resolve({ items: [] as PickerPart[] }),
        ]);
        return withAddOption(mergePickerResults(services.items, parts.items), q, canManagePriceList);
      },
    }),
    [deviceId, deviceType, deviceBrand, deviceModel, issuesKey, canSeeParts, canManagePriceList],
  );
  return (
    <>
    <Typeahead<MenuOption>
      label="Add a service or part"
      placeholder={isFull ? '50 items per ticket' : `Search “${modelHint ? `${modelHint} ` : ''}screen”, a part or SKU`}
      startIcon="search"
      searchSource={source}
      value={null}
      isDisabled={isFull || isDisabled}
      disabledMessage={isFull ? '50 items per ticket' : undefined}
      hasEntriesOnFocus
      hasClear={false}
      minQueryLength={2}
      debounceMs={150}
      maxMenuItems={PICKER_LIMIT}
      width={width}
      emptySearchText="Not in your price list. Add a custom line instead."
      onChange={(item) => {
        if (!item) return;
        if (item.auxiliaryData.kind === 'ADD') setAdding(item.auxiliaryData.query);
        else onPick(item as PickerOption);
      }}
      renderItem={(item) =>
        item.auxiliaryData.kind === 'ADD' ? (
          <TypeaheadItem item={item} description="Opens the service editor, then adds it here" />
        ) : (
          <TypeaheadItem item={item} description={optionDescription(item as PickerOption, money)} />
        )
      }
    />
    {adding !== null ? (
      <ServiceEditor
        id={null}
        initial={{ name: adding, deviceType: deviceType ?? null, brand: deviceBrand ?? null, model: deviceModel ?? null }}
        onClose={() => setAdding(null)}
        onCreated={(s) => onPick(optionFromService(s))}
      />
    ) : null}
    </>
  );
}
