'use client';

/*
 * POS: New sale (spec sprint5 §5). The cart lives in sessionStorage per register (lib/cart.ts); the server preview
 * (`POST /api/sales/preview`, debounced 300 ms) is the truth for every amount shown. Scans are captured even while the
 * search box has focus and ignored while a dialog is open.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Table, pixel, proportional } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Token } from '@astryxdesign/core/Token';
import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import { VStack } from '@astryxdesign/core/VStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { PlusIcon, ShoppingCartIcon, XMarkIcon } from '@heroicons/react/24/outline';
import {
  BUYER_TAX_ID_LABELS,
  PRICE_CHANGE_REASON_LABELS,
  parseDocumentNumberQuery,
  type CheckoutResponse,
  type SaleLine,
  type SalesPreviewResponse,
} from '@repairos/contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { lookupProduct } from '@/components/inventory/scan-lookup';
import { NoAccess } from '@/components/PageStates';
import { TotalsBlock } from '@/components/quote/QuoteParts';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { ShortcutHint } from '@/components/ui/ShortcutHint';
import {
  addCustom,
  addProduct,
  addService,
  addTicket,
  asideKey,
  cartHash,
  emptyCart,
  isCartEmpty,
  isCartFull,
  itemCount,
  readCart,
  readCartAt,
  removeLine,
  removeTicket,
  replaceLine,
  setBusiness,
  setCustomer,
  setOrderDiscount,
  setQuantity,
  splitRetail,
  writeCart,
  writeCartAt,
  type CartState,
} from '@/lib/cart';
import { errorMessage } from '@/lib/errors';
import { previewSale, scanSearch, searchSaleItems } from '@/lib/sales-api';
import { useSalesSettings } from '@/lib/sales-queries';
import { formatMoney } from '@/lib/format';
import { useSession } from '@/lib/shop-context';
import { stockPhrase } from '@/lib/stock-display';
import type { TotalsView } from '@/lib/totals';
import { useScanCapture } from '@/lib/use-scan-capture';
import { CartLineDialog, CustomerPickerDialog, OrderDiscountDialog, PosCustomLineDialog } from './CartDialogs';
import { PaymentDialog } from './PaymentDialog';
import { RequireSession } from './RegisterBar';
import { useSalesRegister } from './SalesFrame';
import { WriteButton } from '@/components/billing/BillingBanner';

type Dlg =
  | { kind: 'custom' | 'discount' | 'customer' | 'clear' | 'pay' }
  | { kind: 'line'; index: number }
  | { kind: 'open-doc'; label: string; href: string }
  | null;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

export function saleTotalsView(t: SalesPreviewResponse['totals']): TotalsView {
  return { ...t, lineCount: 0 } as TotalsView;
}

export function PosPage() {
  const can = useCan();
  if (!can('pos.sell')) return <NoAccess />;
  return <Pos />;
}

function Pos() {
  const { shop } = useSession();
  const money = useMoney();
  const can = useCan();
  const toast = useToast();
  const router = useRouter();
  const params = useSearchParams();
  const reg = useSalesRegister();
  const settings = useSalesSettings();
  const register = reg.register;
  const regId = register?.id ?? null;
  const [cart, setCart] = useState<CartState>(emptyCart);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dlg>(null);
  const [lastScan, setLastScan] = useState<string | null>(null);
  const [asideCount, setAsideCount] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const completed = useRef(false);
  const ticketParam = params.get('ticket');

  // Load this register's cart (and the ?ticket= param) once the register is known.
  useEffect(() => {
    if (!regId || loadedFor === regId) return;
    let c = readCart(shop.id, regId) ?? emptyCart();
    if (ticketParam) {
      const r = addTicket(c, ticketParam);
      if (r.ok) c = r.cart;
    }
    // Loading from sessionStorage (an external store) once the register is known.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCart(c);
    setLoadedFor(regId);
    setAsideCount(readCartAt(asideKey(shop.id, regId))?.lines.length ?? 0);
    if (ticketParam) router.replace('/sales');
  }, [regId, loadedFor, shop.id, ticketParam, router]);
  useEffect(() => {
    if (regId && loadedFor === regId) writeCart(shop.id, regId, cart);
  }, [cart, regId, loadedFor, shop.id]);

  const hash = cartHash(cart);
  const debounced = useDebounced(hash, 300);
  const empty = isCartEmpty(cart);
  const preview = useQuery({
    queryKey: ['shop', shop.id, 'sales', 'preview', debounced],
    queryFn: () => previewSale(JSON.parse(debounced)),
    enabled: !empty && debounced === hash,
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
  const p = empty ? null : preview.data ?? null;
  const updating = !empty && (preview.isFetching || debounced !== hash);

  const update = (fn: (c: CartState) => CartState) => setCart((c) => fn(c));
  const focusSearch = () => setTimeout(() => searchRef.current?.focus(), 0);

  const addTicketById = (id: string, label: string) => {
    const r = addTicket(cart, id);
    if (!r.ok) toast({ body: r.reason === 'duplicate' ? `${label} is already in this sale` : 'Up to 5 tickets per sale' });
    else setCart(r.cart);
    focusSearch();
  };

  const dialogOpen = dialog !== null;
  useScanCapture({
    isEnabled: !dialogOpen,
    onScan: (value) => {
      void (async () => {
        const code = value.trim();
        const r = await scanSearch(code);
        const ex = r?.exactMatch;
        if (ex?.kind === 'ticket') {
          addTicketById(ex.ticketId, r?.tickets.find((t) => t.id === ex.ticketId)?.numberLabel ?? code);
          setLastScan(`${code} added`);
          return;
        }
        if (ex?.kind === 'invoice' || ex?.kind === 'credit_note' || parseDocumentNumberQuery(code)) {
          const inv = r?.invoices?.find((i) => i.isExactMatch);
          if (ex?.kind === 'invoice') return setDialog({ kind: 'open-doc', label: inv?.numberDisplay ?? code, href: `/sales/invoices/${ex.invoiceId}` });
          if (ex?.kind === 'credit_note') return setDialog({ kind: 'open-doc', label: code, href: `/sales/credit-notes/${ex.refundId}` });
        }
        const prod = await lookupProduct(code);
        if (prod?.product && !prod.isArchived) {
          update((c) => addProduct(c, prod.product!.id, prod.product!.name));
          setLastScan(`${prod.product.name} +1`);
          return;
        }
        toast({ body: `No product with barcode ${code}` });
      })();
    },
  });

  useHotkeys([
    { keys: '/', onPress: focusSearch, isDisabled: dialogOpen },
    { keys: 'c', onPress: () => setDialog({ kind: 'customer' }), isDisabled: dialogOpen },
    { keys: 'l', onPress: () => setDialog({ kind: 'custom' }), isDisabled: dialogOpen },
    { keys: 'd', onPress: () => setDialog({ kind: 'discount' }), isDisabled: dialogOpen || !can('pos.discount') || empty },
    { keys: 'mod+enter', onPress: () => takePayment(), isDisabled: dialogOpen, allowInInputs: true },
  ]);

  const problems = p?.problems ?? [];
  const mismatch = problems.find((x) => x.code === 'PRICE_MODE_MISMATCH');
  const blockingStock = (p?.stockWarnings ?? []).filter((w) => w.blocks);
  const canPay = !!p && !updating && problems.length === 0 && blockingStock.length === 0 && !preview.isError;
  const payLabel = !p ? 'Take payment' : p.totals.totalMinor === 0 ? 'Complete · No charge' : `Take payment · ${money(p.totals.amountToPayMinor)}`;
  const payHint = empty ? 'Add an item or a ticket' : mismatch ? 'Sell these separately' : problems.length || preview.isError ? 'Check the problems above' : blockingStock.length ? `Remove or reduce ${blockingStock[0]!.name}` : undefined;

  function takePayment() {
    if (!canPay) return;
    void preview.refetch().then((r) => {
      if (r.data && r.data.problems.length === 0) setDialog({ kind: 'pay' });
    });
  }

  const onDone = (_r: CheckoutResponse) => {
    if (!regId) return;
    writeCart(shop.id, regId, null);
  };
  const newSale = () => {
    setDialog(null);
    setCart(emptyCart());
    if (regId) {
      const aside = readCartAt(asideKey(shop.id, regId));
      if (aside && !isCartEmpty(aside)) {
        toast({ body: 'You have another sale waiting', endContent: <Button label="Open it" size="sm" variant="secondary" onClick={() => openAside()} /> });
      }
    }
    focusSearch();
  };
  const openAside = () => {
    if (!regId) return;
    const aside = readCartAt(asideKey(shop.id, regId));
    if (!aside) return;
    writeCartAt(asideKey(shop.id, regId), null);
    setAsideCount(0);
    setCart(aside);
  };

  const retail = cart.lines.map((l, i) => ({ index: i, line: l, label: cart.labels[i] ?? 'Item', sale: p?.lines.find((x) => x.key === `c:${i}`) }));
  const subtotalForDiscount = p ? p.totals.grossSubtotalMinor - p.totals.lineDiscountMinor : 0;

  return (
    <HStack gap={6} vAlign="start" wrap="wrap">
      <VStack gap={4} as="section" aria-label="Cart" style={{ flex: '1 1 0', minWidth: 'min(100%, calc(var(--spacing-10) * 12))' }}>
        <HStack gap={2} vAlign="end" wrap="wrap">
          <SaleItemPicker inputRef={searchRef} isDisabled={isCartFull(cart)} onPick={(o) => (update((c) => (o.kind === 'product' ? addProduct(c, o.id, o.name) : addService(c, o.id, o.name))), focusSearch())} />
          <Button label="Custom line" variant="secondary" icon={<Icon icon={PlusIcon} />} onClick={() => setDialog({ kind: 'custom' })} />
          <ShortcutHint keys="/" label="Search" />
        </HStack>
        {isCartFull(cart) ? <Text color="secondary">Up to 100 lines per sale</Text> : null}
        {lastScan ? (
          <Text type="supporting" color="secondary" aria-live="polite">{`Last scan: ${lastScan}`}</Text>
        ) : null}
        {asideCount > 0 ? (
          <Banner status="info" title={`You have another sale waiting: ${asideCount} items`} endContent={empty ? <Button label="Open it" size="sm" variant="secondary" onClick={openAside} /> : undefined} />
        ) : null}

        {mismatch ? (
          <Banner
            status="error"
            title="Sell these separately"
            description={mismatch.message}
            endContent={
              <HStack gap={2}>
                {cart.lines.length ? (
                  <WriteButton
                    label="Move retail items to a new sale"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      if (!regId) return;
                      const { kept, aside } = splitRetail(cart);
                      writeCartAt(asideKey(shop.id, regId), aside);
                      setAsideCount(aside.lines.length);
                      setCart(kept);
                    }}
                  />
                ) : null}
                {mismatch.ticketId ? <WriteButton label="Remove ticket" size="sm" variant="ghost" onClick={() => update((c) => removeTicket(c, mismatch.ticketId!))} /> : null}
              </HStack>
            }
          />
        ) : null}
        {problems
          .filter((x) => x.code !== 'PRICE_MODE_MISMATCH')
          .map((x, i) => (
            <Banner
              key={`${x.code}-${i}`}
              status="error"
              title={x.message}
              endContent={
                <HStack gap={2}>
                  {x.invoice ? <Link href={`/sales/invoices/${x.invoice.id}`}>{`Open ${x.invoice.numberDisplay}`}</Link> : null}
                  {x.ticketId ? <WriteButton label="Remove from sale" size="sm" variant="ghost" onClick={() => update((c) => removeTicket(c, x.ticketId!))} /> : null}
                </HStack>
              }
            />
          ))}
        {preview.isError ? <Banner status="error" title={errorMessage(preview.error)} endContent={<Button label="Try again" size="sm" variant="secondary" onClick={() => void preview.refetch()} />} /> : null}

        {empty ? (
          <EmptyState
            headingLevel={2}
            icon={<Icon icon={ShoppingCartIcon} size="lg" color="secondary" />}
            title="Scan an item or search to start a sale"
            description="Add a ready ticket by scanning its label or typing its number."
          />
        ) : null}

        {cart.ticketIds.map((id) => {
          const t = p?.tickets.find((x) => x.id === id);
          if (!t) return <Skeleton key={id} height={120} />;
          const lines = (p?.lines ?? []).filter((l) => l.ticketId === id);
          const problem = problems.find((x) => x.ticketId === id && x.code === 'PRICE_MODE_MISMATCH');
          return (
            <Card key={id} padding={4}>
              <VStack gap={3}>
                <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
                  <HStack gap={2} vAlign="center" wrap="wrap">
                    <Link href={`/tickets/${id}`}>{t.numberLabel}</Link>
                    <Badge label={t.statusName} />
                    <Text color="secondary">{t.deviceLabel}</Text>
                    {t.technicianName ? <Text color="secondary">{t.technicianName}</Text> : null}
                    {problem ? <Badge variant="error" label={t.pricesIncludeTax ? 'Priced including tax' : 'Priced excluding tax'} /> : null}
                  </HStack>
                  <IconButton label={`Remove ${t.numberLabel} from this sale`} icon={<Icon icon={XMarkIcon} />} variant="ghost" size="sm" onClick={() => update((c) => removeTicket(c, id))} />
                </HStack>
                {t.approvedQuoteTotalMinor !== null && lines.length && t.approvedQuoteTotalMinor !== lines.reduce((s, l) => s + l.totalMinor, 0) ? (
                  <Text type="supporting" color="secondary">{`Approved quote Q${t.approvedQuoteRevision ?? ''}: ${money(t.approvedQuoteTotalMinor)} · Now: ${money(lines.reduce((s, l) => s + l.totalMinor, 0))}`}</Text>
                ) : null}
                <SaleLinesTable lines={lines} label={`Lines of ${t.numberLabel}`} />
                <Text type="supporting" color="secondary">
                  Change these lines on the ticket.
                </Text>
                {t.deposits.length ? (
                  <List density="compact" aria-label={`Deposits on ${t.numberLabel}`}>
                    {t.deposits.map((d) => (
                      <ListItem key={d.paymentId} label={`Deposit ${d.businessDate}${d.label ? `, ${d.label.toLowerCase()}` : ''}`} endContent={<Text hasTabularNumbers>{`−${money(d.amountMinor)}`}</Text>} />
                    ))}
                  </List>
                ) : null}
              </VStack>
            </Card>
          );
        })}

        {retail.length ? (
          <Table
            aria-label="Items in this sale"
            density="compact"
            idKey="index"
            data={retail}
            columns={[
              {
                key: 'item',
                header: 'Item',
                width: proportional(1),
                renderCell: (r) => (
                  <VStack gap={0.5}>
                    <Text weight="medium" maxLines={2}>
                      {r.sale?.description ?? r.label}
                    </Text>
                    <HStack gap={1} wrap="wrap" vAlign="center">
                      {r.line.kind === 'CUSTOM' ? <Badge label="Custom" /> : null}
                      {r.sale?.sku ? <Text type="supporting" color="secondary">{`SKU ${r.sale.sku}`}</Text> : null}
                      {r.sale?.stock?.tracked ? (
                        (r.sale.stock.onHand ?? 0) > 0 ? (
                          <Text type="supporting" color="secondary">{`${r.sale.stock.onHand} in stock`}</Text>
                        ) : (
                          <Badge variant="warning" label="Not in stock" />
                        )
                      ) : null}
                      {r.sale?.warrantyDays ? <Text type="supporting" color="secondary">{`${r.sale.warrantyDays} days warranty`}</Text> : null}
                      {r.sale && r.sale.lineDiscountMinor ? (
                        <Text type="supporting" color="secondary">{`−${money(r.sale.lineDiscountMinor)}${r.sale.lineDiscountReason ? ` · ${PRICE_CHANGE_REASON_LABELS[r.sale.lineDiscountReason]}` : ''}`}</Text>
                      ) : null}
                    </HStack>
                  </VStack>
                ),
              },
              {
                key: 'qty',
                header: 'Qty',
                width: pixel(104),
                renderCell: (r) => (
                  <NumberInput
                    label={`Quantity of ${r.label}`}
                    isLabelHidden
                    size="sm"
                    isIntegerOnly
                    min={1}
                    max={999}
                    width={88}
                    value={r.line.quantity}
                    onChange={(v) => v && update((c) => setQuantity(c, r.index, v))}
                  />
                ),
              },
              {
                key: 'price',
                header: 'Price',
                width: pixel(112),
                renderCell: (r) => <Text hasTabularNumbers>{r.sale ? money(r.sale.unitPriceMinor) : '…'}</Text>,
              },
              {
                key: 'total',
                header: 'Total',
                width: pixel(112),
                renderCell: (r) => (
                  <Text weight="medium" hasTabularNumbers>
                    {r.sale ? money(r.sale.totalMinor) : '…'}
                  </Text>
                ),
              },
              {
                key: 'menu',
                header: '',
                width: pixel(56),
                renderCell: (r) => (
                  <MoreMenu
                    label={`Actions for ${r.label}`}
                    alignment="end"
                    items={[
                      { label: can('pos.discount') ? 'Edit price or discount…' : 'Change quantity…', onClick: () => setDialog({ kind: 'line', index: r.index }) },
                      { label: 'Remove', variant: 'destructive', onClick: () => (update((c) => removeLine(c, r.index)), focusSearch()) },
                    ]}
                  />
                ),
              },
            ]}
          />
        ) : null}

        {!empty ? (
          <HStack hAlign="between" vAlign="center">
            <Text color="secondary">{`${itemCount(cart)} items · ${cart.lines.length} lines${cart.ticketIds.length ? ` · ${cart.ticketIds.length} tickets` : ''}`}</Text>
            <Button label="Clear" variant="ghost" onClick={() => setDialog({ kind: 'clear' })} />
          </HStack>
        ) : null}
      </VStack>

      <Card padding={5} width={400}>
        <VStack gap={4} as="section" aria-label="Sale summary">
          <RequireSession register={register} />
          <VStack gap={2}>
            <Heading level={2}>Customer</Heading>
            {p?.customer ? (
              <HStack gap={2} hAlign="between" vAlign="center">
                <VStack gap={0.5}>
                  <Link href={`/customers/${p.customer.id}`}>{p.customer.displayName}</Link>
                  <Text type="supporting" color="secondary">
                    {p.customer.emailMasked ?? 'No email'}
                  </Text>
                  {cart.ticketIds.length ? (
                    <Text type="supporting" color="secondary">
                      The ticket&apos;s customer
                    </Text>
                  ) : null}
                </VStack>
                {!cart.ticketIds.length ? <IconButton label="Remove customer" icon={<Icon icon={XMarkIcon} />} variant="ghost" size="sm" onClick={() => update((c) => setCustomer(c, null))} /> : null}
              </HStack>
            ) : (
              <HStack gap={2} hAlign="between" vAlign="center">
                <Text>Walk-in customer</Text>
                <WriteButton label="Add customer" size="sm" variant="secondary" onClick={() => setDialog({ kind: 'customer' })} />
              </HStack>
            )}
          </VStack>
          <Collapsible trigger="Business details" defaultIsOpen={false}>
            <VStack gap={3}>
              <TextInput label={BUYER_TAX_ID_LABELS[shop.country]} isOptional value={cart.buyerTaxId ?? ''} onChange={(v) => update((c) => setBusiness(c, v || null, c.note ?? null))} />
              <TextArea label="Invoice note" isOptional description="Printed on the invoice" value={cart.note ?? ''} onChange={(v) => update((c) => setBusiness(c, c.buyerTaxId ?? null, v || null))} />
            </VStack>
          </Collapsible>
          {can('pos.discount') && !empty ? (
            cart.orderDiscount ? (
              <HStack>
                <Token
                  label={`Order discount ${cart.orderDiscount.percentBp ? `${cart.orderDiscount.percentBp / 100} %` : money(cart.orderDiscount.amountMinor ?? 0)} · ${PRICE_CHANGE_REASON_LABELS[cart.orderDiscount.reason.code]}`}
                  onRemove={() => update((c) => setOrderDiscount(c, undefined))}
                />
              </HStack>
            ) : (
              <HStack gap={2} vAlign="center">
                <Button label="Order discount" variant="ghost" onClick={() => setDialog({ kind: 'discount' })} />
                <ShortcutHint keys="d" label="Discount" />
              </HStack>
            )
          ) : null}
          <VStack gap={2} as="section" aria-label="Totals">
            {p ? (
              <>
                <TotalsBlock totals={saleTotalsView(p.totals)} money={money} locale={shop.locale} width="100%" />
                {p.totals.orderDiscountPercentBp ? <Text type="supporting" color="secondary">{`incl. order discount ${p.totals.orderDiscountPercentBp / 100} %`}</Text> : null}
                {p.totals.depositsAppliedMinor ? (
                  <HStack hAlign="between">
                    <Text>Deposits paid</Text>
                    <Text hasTabularNumbers>{`−${money(p.totals.depositsAppliedMinor)}`}</Text>
                  </HStack>
                ) : null}
                <HStack hAlign="between">
                  <Text type="large" weight="semibold">
                    Amount to pay
                  </Text>
                  <Text type="large" weight="semibold" hasTabularNumbers aria-live="polite">
                    {money(p.totals.amountToPayMinor)}
                  </Text>
                </HStack>
              </>
            ) : (
              <HStack hAlign="between">
                <Text type="large" weight="semibold">
                  Amount to pay
                </Text>
                <Text type="large" weight="semibold" hasTabularNumbers>
                  {money(0)}
                </Text>
              </HStack>
            )}
            {updating ? <Spinner size="sm" label="Updating…" /> : null}
          </VStack>
          {(p?.stockWarnings ?? []).map((w) => (
            <Text key={w.productId} type="supporting" color="secondary">{`${w.name}: stock will be ${w.available - w.requested}`}</Text>
          ))}
          <VStack gap={1}>
            <Button label={payLabel} variant="primary" width="100%" isDisabled={!canPay} tooltip={payHint} onClick={takePayment} />
            {payHint && !empty ? (
              <Text type="supporting" color="secondary">
                {payHint}
              </Text>
            ) : null}
            <ShortcutHint keys="mod+enter" label="Take payment" />
          </VStack>
        </VStack>
      </Card>

      {dialog?.kind === 'custom' ? <PosCustomLineDialog onClose={() => (setDialog(null), focusSearch())} onAdd={(l) => update((c) => addCustom(c, l))} /> : null}
      {dialog?.kind === 'line' && cart.lines[dialog.index] ? (
        <CartLineDialog
          line={cart.lines[dialog.index]!}
          name={cart.labels[dialog.index] ?? 'Item'}
          listUnitPriceMinor={p?.lines.find((x) => x.key === `c:${dialog.index}`)?.listUnitPriceMinor ?? 0}
          onClose={() => setDialog(null)}
          onSave={(l) => update((c) => replaceLine(c, (dialog as { index: number }).index, l))}
        />
      ) : null}
      {dialog?.kind === 'discount' ? <OrderDiscountDialog current={cart.orderDiscount} cartAmountMinor={subtotalForDiscount} onClose={() => setDialog(null)} onApply={(d) => update((c) => setOrderDiscount(c, d))} /> : null}
      {dialog?.kind === 'customer' ? <CustomerPickerDialog onClose={() => setDialog(null)} onPick={(cu) => update((c) => setCustomer(c, cu.id))} /> : null}
      <AlertDialog
        isOpen={dialog?.kind === 'clear'}
        onOpenChange={(o) => !o && setDialog(null)}
        title="Clear this sale?"
        description={`Removes ${itemCount(cart)} items${cart.ticketIds.length ? ` and ${cart.ticketIds.length} tickets` : ''} from the cart. Nothing is saved yet.`}
        actionLabel="Clear"
        onAction={() => (setCart(emptyCart()), setDialog(null), focusSearch())}
      />
      <AlertDialog
        isOpen={dialog?.kind === 'open-doc'}
        onOpenChange={(o) => !o && setDialog(null)}
        title={dialog?.kind === 'open-doc' ? `Open ${dialog.label}?` : ''}
        description="Your cart is kept."
        actionLabel="Open"
        actionVariant="primary"
        onAction={() => dialog?.kind === 'open-doc' && router.push(dialog.href)}
      />
      {dialog?.kind === 'pay' && p ? (
        <PaymentDialog
          preview={p}
          cart={cart}
          register={register}
          settings={settings.data}
          onClose={() => (completed.current ? ((completed.current = false), newSale()) : setDialog(null))}
          onDone={(r) => ((completed.current = true), onDone(r))}
          onPreviewChanged={() => void preview.refetch()}
        />
      ) : null}
    </HStack>
  );
}

// ---------- Lines table (ticket blocks) ----------

function SaleLinesTable({ lines, label }: { lines: SaleLine[]; label: string }) {
  const money = useMoney();
  return (
    <Table
      aria-label={label}
      density="compact"
      idKey="key"
      data={lines}
      columns={[
        {
          key: 'item',
          header: 'Item',
          width: proportional(1),
          renderCell: (l) => (
            <Text color={l.parentKey ? 'secondary' : undefined}>{`${l.parentKey ? 'Included · ' : ''}${l.description}`}</Text>
          ),
        },
        { key: 'qty', header: 'Qty', width: pixel(56), renderCell: (l) => <Text hasTabularNumbers>{l.quantity}</Text> },
        { key: 'price', header: 'Price', width: pixel(112), renderCell: (l) => <Text hasTabularNumbers>{money(l.unitPriceMinor)}</Text> },
        { key: 'total', header: 'Total', width: pixel(112), renderCell: (l) => <Text hasTabularNumbers>{money(l.totalMinor)}</Text> },
      ]}
    />
  );
}

// ---------- Product + service picker ----------

type PickOption = { id: string; label: string; auxiliaryData: { kind: 'product' | 'service'; id: string; name: string; description: string } };

function SaleItemPicker({ onPick, isDisabled, inputRef }: { onPick: (o: PickOption['auxiliaryData']) => void; isDisabled?: boolean; inputRef: React.RefObject<HTMLInputElement | null> }) {
  const { shop } = useSession();
  // Stable per shop: a new source on every render (the preview re-renders the page) would drop the search in flight.
  const source = useMemo(() => {
    const money = (minor: number) => formatMoney(minor, { currency: shop.currency, locale: shop.locale });
    return {
      bootstrap: async (): Promise<PickOption[]> => [],
      search: async (q: string): Promise<PickOption[]> => {
        const [prods, svcs] = await searchSaleItems(q);
        return [
          ...prods.items
            .filter((x) => !x.archivedAt)
            .map((x) => ({
              id: `p:${x.id}`,
              label: x.name,
              auxiliaryData: { kind: 'product' as const, id: x.id, name: x.name, description: [stockPhrase(x.stock), `SKU ${x.sku}`, money(x.priceMinor)].join(' · ') },
            })),
          ...svcs.items.map((s) => ({
            id: `s:${s.id}`,
            label: s.name,
            auxiliaryData: {
              kind: 'service' as const,
              id: s.id,
              name: s.name,
              description: [`Service · ${money(s.priceMinor)}`, s.warrantyDays ? `${s.warrantyDays} days warranty` : null].filter(Boolean).join(' · '),
            },
          })),
        ];
      },
    };
  }, [shop.currency, shop.locale]);
  return (
    <Typeahead<PickOption>
      ref={inputRef}
      label="Scan or search products and services"
      placeholder="Name, SKU or barcode"
      startIcon="search"
      searchSource={source}
      value={null}
      isDisabled={isDisabled}
      hasAutoFocus
      hasClear={false}
      minQueryLength={1}
      debounceMs={150}
      maxMenuItems={10}
      width={420}
      emptySearchText="No products or services match"
      onChange={(item) => item && onPick(item.auxiliaryData)}
      renderItem={(item) => <TypeaheadItem item={item} description={item.auxiliaryData.description} />}
    />
  );
}
