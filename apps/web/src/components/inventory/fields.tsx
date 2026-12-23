'use client';

import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { InputGroup, InputGroupText } from '@astryxdesign/core/InputGroup';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { parseMajorAmount, type CurrencyCode, type StockWarning } from '@repairos/contracts';
import type { ReactNode } from 'react';
import { CURRENCY_SYMBOL } from '@/lib/quote';
import { onHandText } from '@/lib/stock-display';

/** Minor units → the text a money field shows ("40.00", PKR "2500"). */
export function minorToInput(minor: number | null | undefined, currency: CurrencyCode): string {
  if (minor === null || minor === undefined) return '';
  return currency === 'PKR' ? String(Math.round(minor / 100)) : (minor / 100).toFixed(2);
}

/**
 * Money input (spec §0.2): `parseMajorAmount`; PKR rounds to whole rupees as you leave the field. Cost fields say
 * "excl. tax" (C16) through `description`.
 */
export function MoneyField({
  label,
  value,
  onChange,
  currency,
  description,
  isOptional,
  isRequired,
  error,
  size,
  isLabelHidden,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  currency: CurrencyCode;
  description?: string;
  isOptional?: boolean;
  isRequired?: boolean;
  error?: string;
  size?: 'sm' | 'md';
  isLabelHidden?: boolean;
}) {
  return (
    <InputGroup
      label={label}
      isLabelHidden={isLabelHidden}
      description={description}
      isOptional={isOptional}
      isRequired={isRequired}
      size={size}
      status={error ? { type: 'error', message: error } : undefined}
    >
      <InputGroupText>{CURRENCY_SYMBOL[currency]}</InputGroupText>
      <TextInput
        label={label}
        isLabelHidden
        inputMode="decimal"
        value={value}
        onChange={onChange}
        onBlur={() => {
          const m = parseMajorAmount(value, currency);
          if (m !== null && value.trim() !== '') onChange(minorToInput(m, currency));
        }}
      />
    </InputGroup>
  );
}

/** Field value → minor units; '' → null (empty), NaN-ish → undefined (invalid). */
export function parseMoneyField(value: string, currency: CurrencyCode): number | null | undefined {
  if (value.trim() === '') return null;
  const m = parseMajorAmount(value, currency);
  return m === null ? undefined : m;
}

export function DialogFooter({ children }: { children: ReactNode }) {
  return (
    <HStack gap={2} hAlign="end" wrap="wrap">
      {children}
    </HStack>
  );
}

/** Toast copy for a stock write's warnings (spec §9.3, §22.7). */
export function warningText(w: StockWarning): string {
  switch (w.code) {
    case 'STOCK_NEGATIVE':
      return `${w.name}: stock is now ${onHandText(w.onHandAfter)}. Order more?`;
    case 'TRACKING_TURNED_ON':
      return `Stock tracking turned on for ${w.name}`;
    case 'ZERO_COST_RECEIPT':
      return `${w.name} was received at no cost, which lowered its average cost`;
  }
}

/** Shows each warning as a toast; STOCK_NEGATIVE gets "Open product". */
export function useStockWarnings() {
  const showToast = useToast();
  return (warnings: readonly StockWarning[] | undefined, open: (productId: string) => void) => {
    for (const w of warnings ?? []) {
      showToast({
        body: warningText(w),
        uniqueID: `${w.code}-${w.productId}`,
        ...(w.code === 'STOCK_NEGATIVE'
          ? { isAutoHide: false, endContent: <Button label="Open product" size="sm" variant="secondary" onClick={() => open(w.productId)} /> }
          : {}),
      });
    }
  };
}
