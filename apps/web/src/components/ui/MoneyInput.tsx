'use client';

/**
 * `MoneyInput` (spec sprint5 §0.1): `InputGroup` with the currency prefix + a decimal `TextInput`, parsed with
 * `parseMajorAmount`. PKR rejects decimals as you leave the field ("Whole rupees only"). Value is the typed text; use
 * `parseMoneyText` to read minor units.
 */
import { InputGroup, InputGroupText } from '@astryxdesign/core/InputGroup';
import { TextInput } from '@astryxdesign/core/TextInput';
import { parseMajorAmount, type CurrencyCode } from '@repairos/contracts';
import { useState, type Ref } from 'react';
import { CURRENCY_SYMBOL } from '@/lib/quote';

export function minorToText(minor: number | null | undefined, currency: CurrencyCode): string {
  if (minor === null || minor === undefined) return '';
  return currency === 'PKR' ? String(Math.round(minor / 100)) : (minor / 100).toFixed(2);
}

/** '' → null, invalid → undefined, else minor units. */
export function parseMoneyText(value: string, currency: CurrencyCode): number | null | undefined {
  if (value.trim() === '') return null;
  const m = parseMajorAmount(value, currency);
  return m === null ? undefined : m;
}

export function hasPkrDecimals(value: string, currency: CurrencyCode): boolean {
  return currency === 'PKR' && /\.\d*[1-9]/.test(value);
}

export function MoneyInput({
  label,
  value,
  onChange,
  currency,
  description,
  error,
  isOptional,
  isRequired,
  isReadOnly,
  isDisabled,
  isLabelHidden,
  hasAutoFocus,
  size,
  inputRef,
  onEnter,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  currency: CurrencyCode;
  description?: string;
  error?: string | null;
  isOptional?: boolean;
  isRequired?: boolean;
  isReadOnly?: boolean;
  isDisabled?: boolean;
  isLabelHidden?: boolean;
  hasAutoFocus?: boolean;
  size?: 'sm' | 'md';
  inputRef?: Ref<HTMLInputElement>;
  onEnter?: () => void;
  placeholder?: string;
}) {
  const [pkrError, setPkrError] = useState(false);
  const message = error ?? (pkrError ? 'Whole rupees only' : undefined);
  return (
    <InputGroup
      label={label}
      isLabelHidden={isLabelHidden}
      description={description}
      isOptional={isOptional}
      isRequired={isRequired}
      size={size}
      status={message ? { type: 'error', message } : undefined}
    >
      <InputGroupText>{CURRENCY_SYMBOL[currency]}</InputGroupText>
      <TextInput
        ref={inputRef}
        label={label}
        isLabelHidden
        inputMode="decimal"
        value={value}
        placeholder={placeholder}
        isReadOnly={isReadOnly}
        isDisabled={isDisabled}
        hasAutoFocus={hasAutoFocus}
        onChange={(v) => {
          setPkrError(false);
          onChange(v);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && onEnter && !e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            onEnter();
          }
        }}
        onBlur={() => {
          if (hasPkrDecimals(value, currency)) {
            setPkrError(true);
            return;
          }
          const m = parseMajorAmount(value, currency);
          if (m !== null && value.trim() !== '') onChange(minorToText(m, currency));
        }}
      />
    </InputGroup>
  );
}
