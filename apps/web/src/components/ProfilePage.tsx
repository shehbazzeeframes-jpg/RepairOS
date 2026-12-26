'use client';

/* My profile → Email (spec sprint4 §15.3): per-membership daily low-stock email switch. */

import { Card } from '@astryxdesign/core/Card';
import { Switch } from '@astryxdesign/core/Switch';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { INVENTORY_PATHS, MembershipPreferences, type MeResponse } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { LoadError, PageIntro, RowsSkeleton } from '@/components/PageStates';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useInventorySettings } from '@/lib/inventory-queries';
import { meQueryKey, useMe } from '@/lib/me';
import { useCan } from '@/components/RequirePermission';
import { apiPath } from '@/lib/sprint3-queries';
import { ProfileTabs } from '@/components/security/SecurityPage';

const DIGEST_ROLES = new Set(['OWNER', 'MANAGER']);

export function ProfilePage() {
  const me = useMe();
  const client = useQueryClient();
  const showToast = useToast();
  const can = useCan();
  // The shop-wide switch (Settings → Inventory) is readable for the active shop only (`settings.view`).
  const shopSettings = useInventorySettings(can('settings.view'));
  const shopWideOff = (shopId: string) => shopId === me.data?.activeShop?.id && shopSettings.data?.lowStockDigestEnabled === false;
  const save = useMutation({
    mutationFn: ({ id, value }: { id: string; value: boolean }) =>
      apiFetch(apiPath(INVENTORY_PATHS.membershipPreferences, { id }), MembershipPreferences, { method: 'PATCH', json: { lowStockDigest: value } }),
    onMutate: ({ id, value }) => {
      const prev = client.getQueryData<MeResponse | null>(meQueryKey);
      if (prev) client.setQueryData<MeResponse>(meQueryKey, { ...prev, memberships: prev.memberships.map((m) => (m.membershipId === id ? { ...m, lowStockDigest: value } : m)) });
      return { prev };
    },
    onSuccess: () => showToast({ body: 'Saved' }),
    onError: (e, _v, ctx) => {
      if (ctx?.prev) client.setQueryData(meQueryKey, ctx.prev);
      showToast({ body: errorMessage(e), type: 'error' });
    },
  });
  if (me.isPending) return <RowsSkeleton rows={3} label="Loading your profile" />;
  if (me.isError || !me.data) return <LoadError error={me.error} onRetry={() => void me.refetch()} />;
  const eligible = me.data.memberships.filter((m) => m.status === 'ACTIVE' && DIGEST_ROLES.has(m.role));
  return (
    <VStack gap={5}>
      <title>My profile · RepairOS</title>
      <PageIntro title="My profile" description={`${me.data.user.name} · ${me.data.user.email}`} />
      <ProfileTabs />
      <Card padding={5}>
        <VStack gap={4}>
          <Heading level={2}>Email</Heading>
          {eligible.length === 0 ? (
            <Text color="secondary">You don&apos;t get any optional emails.</Text>
          ) : (
            eligible.map((m) => (
              <Switch
                key={m.membershipId}
                label={`Daily low-stock email · ${m.shopName}`}
                description="A morning list of products at or below their reorder point. Sent only when something changed, or once a week."
                value={m.lowStockDigest && !shopWideOff(m.shopId)}
                isDisabled={shopWideOff(m.shopId)}
                disabledMessage={shopWideOff(m.shopId) ? 'Turned off for the whole shop in Settings → Inventory' : undefined}
                onChange={(value) => save.mutate({ id: m.membershipId, value })}
              />
            ))
          )}
        </VStack>
      </Card>
    </VStack>
  );
}
