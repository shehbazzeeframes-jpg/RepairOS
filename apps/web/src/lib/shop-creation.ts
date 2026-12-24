import type { SeatLimitReachedDetails, ShopCreation, ShopLimitReachedDetails } from '@repairos/contracts';

/** Spec sprint6 §12.2: why "Create a new shop" can't run, with the blocking shop to subscribe first. */
export function shopCreationCopy(c: Pick<ShopCreation, 'reason' | 'blockingShop'> | ShopLimitReachedDetails): {
  title: string;
  description: string;
  actionLabel: string;
  blockingShopId: string | null;
} {
  if (c.reason === 'UNPAID_SHOP') {
    const name = c.blockingShop?.name ?? 'your other shop';
    return {
      title: `Subscribe ${name} first`,
      description: `Each shop has its own subscription and free trial. Subscribe ${name} before you create another shop.`,
      actionLabel: `Go to ${name} billing`,
      blockingShopId: c.blockingShop?.id ?? null,
    };
  }
  if (c.reason === 'RATE') {
    return { title: 'Try again later', description: "You've created several shops in the last hour. Try again later.", actionLabel: 'OK', blockingShopId: null };
  }
  return { title: 'You own 10 shops', description: "That's the most for now. Contact support if you need more.", actionLabel: 'OK', blockingShopId: null };
}

/** Spec sprint6 §12.1: SEAT_LIMIT_REACHED copy per viewer. */
export function seatLimitCopy(
  d: SeatLimitReachedDetails | null,
  canManageBilling: boolean,
): { title: string; description: string; action: { label: string; href: string } | null } {
  const n = d?.limit ?? 5;
  if (canManageBilling && d?.isTrial) {
    return {
      title: `All ${n} users are in use`,
      description: `Your trial includes ${n} users. Extra users are available after you subscribe.`,
      action: { label: 'Subscribe', href: '/settings/billing' },
    };
  }
  if (canManageBilling) {
    return {
      title: `All ${n} users are in use`,
      description: `Your plan includes ${n} users. Add users in Settings → Billing.`,
      action: d?.canAddSeats === false ? null : { label: 'Add users', href: '/settings/billing#users' },
    };
  }
  return { title: `All ${n} users are in use`, description: `Your plan includes ${n} users. Ask the owner to add users.`, action: null };
}
