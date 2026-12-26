'use client';

/* Spec sprint7 §8.12 / U37: a deposit paid in the previous system, on the ticket and in the payment dialog. */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { PAID_BEFORE_REPAIROS_LABEL, PAID_BEFORE_REPAIROS_METHOD_KEY, type CurrencyCode, type OtherPaymentMethod } from '@repairos/contracts';
import type { ReactNode } from 'react';
import { formatMoney } from '@/lib/format';
import { useSession } from '@/lib/shop-context';

export interface ImportedDeposit {
  amountMinor: number;
  currency: string;
}

export function useDepositText(d: ImportedDeposit): string {
  const { shop } = useSession();
  return `Deposit paid in previous system: ${formatMoney(d.amountMinor, { currency: d.currency as CurrencyCode, locale: shop.locale })}`;
}

export function ImportedDepositBanner({ deposit, endContent }: { deposit: ImportedDeposit; endContent?: ReactNode }) {
  const title = useDepositText(deposit);
  return <Banner status="info" title={title} description="Record it at checkout as “Paid before RepairOS”." endContent={endContent} />;
}

/** The shop's active "Paid before RepairOS" Other method (`systemKey`, created by the first ticket import). */
export function paidBeforeMethod(methods: readonly OtherPaymentMethod[]): OtherPaymentMethod | null {
  return (
    methods.find((m) => m.active && m.systemKey === PAID_BEFORE_REPAIROS_METHOD_KEY) ??
    methods.find((m) => m.active && m.label.trim().toLowerCase() === PAID_BEFORE_REPAIROS_LABEL.toLowerCase()) ??
    null
  );
}

export function AddPaidBeforeButton({ onAdd, isDisabled }: { onAdd: () => void; isDisabled?: boolean }) {
  return <Button label="Add as Paid before RepairOS" size="sm" variant="secondary" isDisabled={isDisabled} onClick={onAdd} />;
}
