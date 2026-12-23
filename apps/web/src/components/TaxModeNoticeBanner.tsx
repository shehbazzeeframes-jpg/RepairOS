'use client';

/*
 * BK6 (spec sprint4 §19.2): "Prices are not recalculated" while the shop's tax mode changed and nobody has said the
 * prices are fine. Server-recorded (`shop.taxModeChangedAt`), so every user and tab sees the same notice; dismissing is
 * shop-wide and audited, so there's no ×.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { useToast } from '@astryxdesign/core/Toast';
import { INVENTORY_PATHS, type TaxModeNotice } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { qk4, useTaxModeNotice } from '@/lib/inventory-queries';
import { meQueryKey } from '@/lib/me';
import { useSession } from '@/lib/shop-context';

/** "12 services and 40 products were entered excluding tax." A zero part is left out. */
export function taxModeNoticeText(n: NonNullable<TaxModeNotice>): string | null {
  const parts = [
    n.services ? `${n.services} ${n.services === 1 ? 'service' : 'services'}` : null,
    n.products ? `${n.products} ${n.products === 1 ? 'product' : 'products'}` : null,
  ].filter(Boolean);
  if (!parts.length) return null;
  const total = (n.services ?? 0) + (n.products ?? 0);
  return `${parts.join(' and ')} ${total === 1 ? 'was' : 'were'} entered ${n.enteredIncludingTax ? 'including' : 'excluding'} tax.`;
}

export function TaxModeNoticeBanner() {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const [confirm, setConfirm] = useState(false);
  const notice = useTaxModeNotice(!!shop.taxModeChangedAt);
  const dismiss = useMutation({
    mutationFn: () => apiFetch(INVENTORY_PATHS.taxModeNoticeDismiss, z.unknown(), { method: 'POST' }),
    onSuccess: async () => {
      setConfirm(false);
      showToast({ body: 'Notice hidden for everyone in the shop' });
      client.setQueryData(qk4.taxModeNotice(shop.id), null);
      await client.invalidateQueries({ queryKey: meQueryKey });
    },
    onError: (e) => {
      setConfirm(false);
      showToast({ body: errorMessage(e), type: 'error' });
    },
  });
  const n = notice.data;
  if (!shop.taxModeChangedAt || !n) return null;
  const counts = taxModeNoticeText(n);
  if (!counts) return null;
  return (
    <>
      <Banner
        status="warning"
        title="Prices are not recalculated"
        description={`${counts} Your shop now shows prices ${shop.pricesIncludeTax ? 'including' : 'excluding'} tax. Check the prices that need changing.`}
        endContent={
          <HStack gap={2} vAlign="center">
            <Button label="Prices are fine" size="sm" onClick={() => setConfirm(true)} />
            <Link href="/settings/tax">Tax settings</Link>
          </HStack>
        }
      />
      <AlertDialog
        isOpen={confirm}
        onOpenChange={(o) => !o && setConfirm(false)}
        title="Hide this notice for everyone?"
        description="Do this once you've checked your prices. It's recorded in the audit log."
        actionLabel="Hide notice"
        actionVariant="primary"
        isActionLoading={dismiss.isPending}
        onAction={() => dismiss.mutate()}
      />
    </>
  );
}
