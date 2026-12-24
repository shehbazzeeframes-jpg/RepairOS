'use client';

/* POS cart dialogs (spec sprint5 §5.2–§5.4): custom line, line edit, order discount, customer picker. */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import { VStack } from '@astryxdesign/core/VStack';
import {
  CUSTOMER_ACTION_PATHS,
  CustomerListResponse,
  PRICE_CHANGE_REASON_LABELS,
  orderDiscountAmount,
  type CartLineInput,
  type CustomerListItem,
  type OrderDiscountInput,
  type PriceChangeReason,
  type TaxClass,
} from '@repairos/contracts';
import { useMemo, useState } from 'react';
import { DialogFooter } from '@/components/inventory/fields';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { MoneyInput, minorToText, parseMoneyText } from '@/components/ui/MoneyInput';
import { apiFetch } from '@/lib/api';
import { useSession } from '@/lib/shop-context';
import { WriteButton } from '@/components/billing/BillingBanner';

const st = (m: string | null | undefined) => (m ? { type: 'error' as const, message: m } : undefined);
const REASONS = (Object.keys(PRICE_CHANGE_REASON_LABELS) as PriceChangeReason[]).filter((r) => r !== 'WARRANTY');

function ReasonFields({ reason, note, onReason, onNote, show }: { reason: PriceChangeReason | ''; note: string; onReason: (r: PriceChangeReason) => void; onNote: (n: string) => void; show: boolean }) {
  return (
    <>
      <Selector
        label="Reason"
        placeholder="Choose a reason"
        value={reason}
        onChange={(v) => v && onReason(v as PriceChangeReason)}
        options={REASONS.map((r) => ({ value: r, label: PRICE_CHANGE_REASON_LABELS[r] }))}
        status={st(show && !reason ? 'Choose a reason' : null)}
      />
      {reason === 'OTHER' ? <TextInput label="Note" value={note} onChange={onNote} status={st(show && !note.trim() ? 'Say why' : null)} /> : null}
    </>
  );
}

// ---------- Custom line ----------

export function PosCustomLineDialog({ onClose, onAdd }: { onClose: () => void; onAdd: (line: Extract<CartLineInput, { kind: 'CUSTOM' }>) => void }) {
  const { shop } = useSession();
  const can = useCan();
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [taxClass, setTaxClass] = useState<TaxClass>('GOODS');
  const [quantity, setQuantity] = useState<number>(1);
  const [warranty, setWarranty] = useState<number | null>(null);
  const [show, setShow] = useState(false);
  const minor = parseMoneyText(price, shop.currency);
  const errors = { description: !description.trim() ? 'Enter a description' : null, price: minor === null || minor === undefined ? 'Enter a price' : null };
  const submit = () => {
    setShow(true);
    if (errors.description || errors.price) return;
    onAdd({ kind: 'CUSTOM', description: description.trim(), unitPriceMinor: minor!, quantity, taxClass, warrantyDays: warranty });
    onClose();
  };
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Custom line" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <TextInput label="Description" hasAutoFocus value={description} onChange={setDescription} status={st(show ? errors.description : null)} />
        <MoneyInput label="Price" value={price} onChange={setPrice} currency={shop.currency} error={show ? errors.price : null} onEnter={submit} />
        <SegmentedControl label="Tax" size="sm" value={taxClass} onChange={(v) => setTaxClass(v as TaxClass)}>
          <SegmentedControlItem value="GOODS" label="Goods" />
          <SegmentedControlItem value="SERVICES" label="Services" />
          <SegmentedControlItem value="EXEMPT" label="Exempt" isDisabled={!can('pos.discount')} />
        </SegmentedControl>
        {!can('pos.discount') ? (
          <Text type="supporting" color="secondary">
            Only owners and managers can sell tax-exempt items
          </Text>
        ) : null}
        <NumberInput label="Quantity" isIntegerOnly min={1} max={999} value={quantity} onChange={(v) => setQuantity(v ?? 1)} />
        <NumberInput label="Warranty days" isOptional isIntegerOnly min={0} max={730} value={warranty ?? undefined} onChange={(v) => setWarranty(v ?? null)} description={warranty ? undefined : 'No warranty'} />
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton label="Add line" variant="primary" onClick={submit} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

// ---------- Line edit (§5.3) ----------

export function CartLineDialog({
  line,
  name,
  listUnitPriceMinor,
  onClose,
  onSave,
}: {
  line: CartLineInput;
  name: string;
  listUnitPriceMinor: number;
  onClose: () => void;
  onSave: (line: CartLineInput) => void;
}) {
  const { shop } = useSession();
  const money = useMoney();
  const can = useCan();
  const discountAllowed = can('pos.discount');
  const existingOverride = line.kind !== 'CUSTOM' ? line.priceOverride : undefined;
  const [quantity, setQuantity] = useState(line.quantity);
  const [price, setPrice] = useState(minorToText(existingOverride?.unitPriceMinor ?? (line.kind === 'CUSTOM' ? line.unitPriceMinor : listUnitPriceMinor), shop.currency));
  const [mode, setMode] = useState<'amount' | 'percent'>(line.discount?.percentBp ? 'percent' : 'amount');
  const [disc, setDisc] = useState(line.discount?.amountMinor ? minorToText(line.discount.amountMinor, shop.currency) : '');
  const [pct, setPct] = useState<number | null>(line.discount?.percentBp ? line.discount.percentBp / 100 : null);
  const [reason, setReason] = useState<PriceChangeReason | ''>((existingOverride?.reason.code ?? line.discount?.reason.code ?? '') as PriceChangeReason | '');
  const [note, setNote] = useState(existingOverride?.reason.note ?? line.discount?.reason.note ?? '');
  const [show, setShow] = useState(false);
  const priceMinor = parseMoneyText(price, shop.currency);
  const discMinor = parseMoneyText(disc, shop.currency);
  const base = line.kind === 'CUSTOM' ? line.unitPriceMinor : listUnitPriceMinor;
  const priceChanged = line.kind !== 'CUSTOM' && priceMinor !== null && priceMinor !== undefined && priceMinor !== base;
  const hasDiscount = mode === 'amount' ? !!discMinor : !!pct;
  const needsReason = discountAllowed && (priceChanged || hasDiscount);
  const unit = priceMinor ?? base;
  const gross = unit * quantity;
  const off = mode === 'amount' ? (discMinor ?? 0) : Math.round((gross * (pct ?? 0)) / 100);
  const save = () => {
    setShow(true);
    if (needsReason && (!reason || (reason === 'OTHER' && !note.trim()))) return;
    if (off > gross) return;
    const r = reason ? { code: reason, note: note.trim() || null } : undefined;
    const discount = discountAllowed && hasDiscount && r ? (mode === 'amount' ? { amountMinor: discMinor!, reason: r } : { percentBp: Math.round((pct ?? 0) * 100), reason: r }) : undefined;
    if (line.kind === 'CUSTOM') {
      onSave({ ...line, quantity, unitPriceMinor: discountAllowed && priceMinor != null ? priceMinor : line.unitPriceMinor, discount });
    } else {
      onSave({ ...line, quantity, priceOverride: discountAllowed && priceChanged && r ? { unitPriceMinor: priceMinor!, reason: r } : undefined, discount });
    }
    onClose();
  };
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title={discountAllowed ? `Edit ${name}` : `Change quantity · ${name}`} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <NumberInput label="Quantity" isIntegerOnly hasAutoFocus min={1} max={999} value={quantity} onChange={(v) => setQuantity(v ?? 1)} />
        {discountAllowed ? (
          <>
            <MoneyInput label="Price" value={price} onChange={setPrice} currency={shop.currency} description={line.kind !== 'CUSTOM' ? `List price ${money(base)}` : undefined} />
            <SegmentedControl label="Discount" size="sm" value={mode} onChange={(v) => setMode(v as 'amount' | 'percent')}>
              <SegmentedControlItem value="amount" label="Amount" />
              <SegmentedControlItem value="percent" label="%" />
            </SegmentedControl>
            {mode === 'amount' ? (
              <MoneyInput label="Discount amount" isOptional value={disc} onChange={setDisc} currency={shop.currency} error={off > gross ? `Can't be more than ${money(gross)}` : null} />
            ) : (
              <NumberInput label="Discount percent" isOptional min={0.01} max={100} value={pct ?? undefined} onChange={(v) => setPct(v ?? null)} />
            )}
            {needsReason ? <ReasonFields reason={reason} note={note} onReason={setReason} onNote={setNote} show={show} /> : null}
          </>
        ) : null}
        <Text hasTabularNumbers aria-live="polite">{`Line total ${money(Math.max(0, gross - off))}`}</Text>
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton label="Save" variant="primary" onClick={save} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

// ---------- Order discount (§5.4) ----------

export function OrderDiscountDialog({
  current,
  cartAmountMinor,
  onClose,
  onApply,
}: {
  current: OrderDiscountInput | undefined;
  cartAmountMinor: number;
  onClose: () => void;
  onApply: (d: OrderDiscountInput) => void;
}) {
  const { shop } = useSession();
  const money = useMoney();
  const [mode, setMode] = useState<'amount' | 'percent'>(current?.percentBp ? 'percent' : 'amount');
  const [amount, setAmount] = useState(current?.amountMinor ? minorToText(current.amountMinor, shop.currency) : '');
  const [pct, setPct] = useState<number | null>(current?.percentBp ? current.percentBp / 100 : null);
  const [reason, setReason] = useState<PriceChangeReason | ''>((current?.reason.code ?? '') as PriceChangeReason | '');
  const [note, setNote] = useState(current?.reason.note ?? '');
  const [show, setShow] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const amountMinor = parseMoneyText(amount, shop.currency);
  const input: Omit<OrderDiscountInput, 'reason'> | null =
    mode === 'amount' ? (amountMinor ? { amountMinor } : null) : pct ? { percentBp: Math.round(pct * 100) } : null;
  const off = (input ? orderDiscountAmount(input, cartAmountMinor, shop.currency) : 0) ?? 0;
  const tooMuch = mode === 'amount' && (amountMinor ?? 0) > cartAmountMinor;
  const pctOf = cartAmountMinor ? (off / cartAmountMinor) * 100 : 0;
  const valid = input && !tooMuch && reason && (reason !== 'OTHER' || note.trim());
  const apply = () => {
    if (!input || !reason) return;
    onApply({ ...input, reason: { code: reason, note: note.trim() || null } });
    onClose();
  };
  const submit = () => {
    setShow(true);
    if (!valid) return;
    if (pctOf > 50) setConfirm(true);
    else apply();
  };
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={440}>
      <DialogHeader title="Order discount" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <SegmentedControl label="Discount type" size="sm" value={mode} onChange={(v) => setMode(v as 'amount' | 'percent')}>
          <SegmentedControlItem value="amount" label="Amount" />
          <SegmentedControlItem value="percent" label="Percent" />
        </SegmentedControl>
        {mode === 'amount' ? (
          <MoneyInput label="Amount" hasAutoFocus value={amount} onChange={setAmount} currency={shop.currency} error={tooMuch ? `Can't be more than ${money(cartAmountMinor)}` : show && !input ? 'Enter an amount' : null} />
        ) : (
          <NumberInput label="Percent" hasAutoFocus min={0.01} max={100} value={pct ?? undefined} onChange={(v) => setPct(v ?? null)} status={st(show && !input ? 'Enter a percentage' : null)} />
        )}
        <ReasonFields reason={reason} note={note} onReason={setReason} onNote={setNote} show={show} />
        {input && !tooMuch ? <Text hasTabularNumbers aria-live="polite">{`−${money(off)} off ${money(cartAmountMinor)} · new total ${money(cartAmountMinor - off)}`}</Text> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton label="Apply" variant="primary" onClick={submit} />
        </DialogFooter>
      </VStack>
      <AlertDialog
        isOpen={confirm}
        onOpenChange={setConfirm}
        title={`Give ${Math.round(pctOf)} % off?`}
        description={`That's ${money(off)} off this sale.`}
        actionLabel="Give discount"
        onAction={apply}
      />
    </Dialog>
  );
}

// ---------- Customer picker ----------

interface CustomerOption {
  id: string;
  label: string;
  auxiliaryData: CustomerListItem;
}

export function CustomerPickerDialog({ onClose, onPick }: { onClose: () => void; onPick: (c: CustomerListItem) => void }) {
  const source = useMemo(
    () => ({
      bootstrap: async (): Promise<CustomerOption[]> => [],
      search: async (q: string): Promise<CustomerOption[]> => {
        const r = await apiFetch(`${CUSTOMER_ACTION_PATHS.list}?q=${encodeURIComponent(q)}&limit=8`, CustomerListResponse).catch(() => ({ items: [] as CustomerListItem[] }));
        return r.items.map((c) => ({ id: c.id, label: c.displayName, auxiliaryData: c }));
      },
    }),
    [],
  );
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Add customer" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <Typeahead<CustomerOption>
          label="Search customers"
          placeholder="Name, phone or email"
          startIcon="search"
          searchSource={source}
          value={null}
          hasClear={false}
          minQueryLength={1}
          debounceMs={150}
          width="100%"
          emptySearchText="No customers match"
          onChange={(item) => {
            if (item) {
              onPick(item.auxiliaryData);
              onClose();
            }
          }}
          renderItem={(item) => (
            <TypeaheadItem item={item} description={[item.auxiliaryData.primaryPhone, item.auxiliaryData.email].filter(Boolean).join(' · ') || undefined} />
          )}
        />
        <Banner status="info" title="New customers are added from Customers or check-in." />
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}
