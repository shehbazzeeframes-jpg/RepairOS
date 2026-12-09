'use client';

/*
 * One-box service/part picker (spec sprint3 §3.3, PL2): suggestions before typing (services linked
 * to the ticket's issues for this device), then services and parts in one ranked list.
 */

import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import {
  PRICING_PATHS,
  ProductListResponse,
  SERVICE_MATCH_GROUP_ORDER,
  ServiceListResponse,
  type IssueCode,
  type ProductSearchResult,
  type ServiceSearchResult,
  type TicketItemSource,
} from '@repairos/contracts';
import { useMemo } from 'react';
import { apiFetch } from '@/lib/api';
import { durationText } from '@/lib/quote';
import { apiPath } from '@/lib/sprint3-queries';

export interface PickerOption {
  id: string;
  label: string;
  auxiliaryData:
    | { kind: 'SERVICE'; service: ServiceSearchResult }
    | { kind: 'PART'; part: ProductSearchResult };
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
  parts: readonly ProductSearchResult[],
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
  return [p.rankGroup === 'OTHER_MODEL' ? 'Other model' : null, `SKU ${p.sku}`, p.priceMinor === 0 ? 'Free' : money(p.priceMinor), 'Part']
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
}: ServicePickerProps) {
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
      search: async (q: string): Promise<PickerOption[]> => {
        const query = { q, deviceId: deviceId ?? undefined, limit: PICKER_LIMIT };
        const [services, parts] = await Promise.all([
          apiFetch(apiPath(PRICING_PATHS.services, {}, query), ServiceListResponse).catch(() => ({ items: [] as ServiceSearchResult[] })),
          canSeeParts
            ? apiFetch(apiPath(PRICING_PATHS.products, {}, query), ProductListResponse).catch(() => ({ items: [] as ProductSearchResult[] }))
            : Promise.resolve({ items: [] as ProductSearchResult[] }),
        ]);
        return mergePickerResults(services.items, parts.items);
      },
    }),
    [deviceId, deviceType, deviceBrand, deviceModel, issuesKey, canSeeParts],
  );
  return (
    <Typeahead<PickerOption>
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
      onChange={(item) => item && onPick(item)}
      renderItem={(item) => <TypeaheadItem item={item} description={optionDescription(item, money)} />}
    />
  );
}
