'use client';

/* Settings → Inventory (spec sprint4 §17): selling below zero, daily low-stock email, SKU prefixes. */

import { Banner } from '@astryxdesign/core/Banner';
import { WriteButton } from '@/components/billing/BillingBanner';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { Switch } from '@astryxdesign/core/Switch';
import { Heading } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { INVENTORY_PATHS, InventorySettings, SkuPrefix, type UpdateInventorySettingsInput } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { LoadError, PageIntro, RowsSkeleton } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { qk4, useInventorySettings } from '@/lib/inventory-queries';
import { useMe } from '@/lib/me';
import { useShopId } from '@/lib/shop-context';


function prefixError(v: string): string | undefined {
  const r = SkuPrefix.safeParse(v);
  return r.success ? undefined : 'Use up to 6 letters, numbers or dashes';
}

function Editor({ settings }: { settings: InventorySettings }) {
  const shopId = useShopId();
  const client = useQueryClient();
  const showToast = useToast();
  const isReadOnly = !useCan()('settings.manage');
  const me = useMe();
  const [preventNegativeStock, setPrevent] = useState(settings.preventNegativeStock);
  const [lowStockDigestEnabled, setDigest] = useState(settings.lowStockDigestEnabled);
  const [skuPrefixPart, setPart] = useState(settings.skuPrefixPart);
  const [skuPrefixAccessory, setAcc] = useState(settings.skuPrefixAccessory);
  const [banner, setBanner] = useState<string | null>(null);
  const isDirty =
    preventNegativeStock !== settings.preventNegativeStock ||
    lowStockDigestEnabled !== settings.lowStockDigestEnabled ||
    skuPrefixPart !== settings.skuPrefixPart ||
    skuPrefixAccessory !== settings.skuPrefixAccessory;
  const partError = prefixError(skuPrefixPart);
  const accError = prefixError(skuPrefixAccessory);
  const save = useMutation({
    mutationFn: () => {
      const body: UpdateInventorySettingsInput = { version: settings.version, preventNegativeStock, lowStockDigestEnabled, skuPrefixPart, skuPrefixAccessory };
      return apiFetch(INVENTORY_PATHS.settings, InventorySettings, { method: 'PATCH', json: body });
    },
    onSuccess: (s) => {
      client.setQueryData(qk4.settings(shopId), s);
      setBanner(null);
      showToast({ body: 'Inventory settings saved' });
    },
    onError: (e) =>
      setBanner(hasErrorCode(e, 'STALE_RECORD') ? 'Someone else changed these settings. Reload to see their changes; your input is kept.' : errorMessage(e)),
  });
  const upper = (set: (v: string) => void) => (v: string) => set(v.toUpperCase());
  return (
    <VStack gap={5}>
      {isReadOnly ? <Banner status="info" title="Only owners and managers can change these settings." /> : null}
      {banner ? <Banner status="error" title={banner} /> : null}
      <Card padding={5}>
        <VStack gap={4}>
          <Heading level={2}>Selling</Heading>
          <Switch
            label="Prevent selling below zero"
            description="When on, a part can't be added to a ticket (or sold) if there isn't enough in stock. When off, it's added and you're warned."
            value={preventNegativeStock}
            onChange={setPrevent}
            isDisabled={isReadOnly}
          />
        </VStack>
      </Card>
      <Card padding={5}>
        <VStack gap={4}>
          <Heading level={2}>Low stock</Heading>
          <Switch
            label="Send a daily low-stock email"
            description={`Owners and managers get it at about 8:00 when something is low. Each person can turn it off in My profile.${
              me.data?.deployment?.staging ? ' On this test site it is sent once a day at a fixed time.' : ''
            }`}
            value={lowStockDigestEnabled}
            onChange={setDigest}
            isDisabled={isReadOnly}
          />
        </VStack>
      </Card>
      <Card padding={5}>
        <VStack gap={4}>
          <Heading level={2}>SKU numbers</Heading>
          <TextInput
            label="Part SKU prefix"
            value={skuPrefixPart}
            onChange={upper(setPart)}
            description={partError ? undefined : `Next part looks like ${skuPrefixPart}00042`}
            status={partError ? { type: 'error', message: partError } : undefined}
            isReadOnly={isReadOnly}
          />
          <TextInput
            label="Accessory SKU prefix"
            value={skuPrefixAccessory}
            onChange={upper(setAcc)}
            description={accError ? undefined : `Next accessory looks like ${skuPrefixAccessory}00007`}
            status={accError ? { type: 'error', message: accError } : undefined}
            isReadOnly={isReadOnly}
          />
        </VStack>
      </Card>
      {isReadOnly ? null : (
        <HStack gap={2}>
          <WriteButton
            label={save.isPending ? 'Saving…' : 'Save changes'}
            variant="primary"
            isDisabled={!isDirty || !!partError || !!accError}
            isLoading={save.isPending}
            onClick={() => save.mutate()}
          />
        </HStack>
      )}
    </VStack>
  );
}

export function InventorySettingsPage() {
  const q = useInventorySettings();
  return (
    <VStack gap={5}>
      <title>Inventory · Settings · RepairOS</title>
      <PageIntro title="Inventory" description="Stock rules, low-stock email and SKU numbering." />
      {q.isPending ? (
        <RowsSkeleton rows={5} label="Loading inventory settings" />
      ) : q.isError ? (
        <LoadError error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <Editor key={q.data.version} settings={q.data} />
      )}
    </VStack>
  );
}
