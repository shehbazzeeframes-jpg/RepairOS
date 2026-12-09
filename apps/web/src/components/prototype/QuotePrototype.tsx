'use client';

/*
 * Sprint 3 design prototype: ticket line items, totals and the quote (spec sprint3 §3–§4).
 * Mock data and an inline tax mock (quote-model.ts) for US / UK / PK; no API calls.
 * Removed when the Quote panel ships on /tickets/[id].
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { InputGroup, InputGroupText } from '@astryxdesign/core/InputGroup';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import { VStack } from '@astryxdesign/core/VStack';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import {
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  LockClosedIcon,
  PaperAirplaneIcon,
  PlusIcon,
  SparklesIcon,
  WrenchScrewdriverIcon,
} from '@heroicons/react/24/outline';
import { useMemo, useRef, useState } from 'react';
import { PhotoGrid, type PhotoTile } from '@/components/ui/PhotoGrid';
import { ShortcutHint } from '@/components/ui/ShortcutHint';
import { SignaturePad } from '@/components/ui/SignaturePad';
import { UploadDropzone } from '@/components/ui/UploadDropzone';
import { createMockTransport, type MockAttachment } from '@/lib/upload-queue';
import { SmsSegmentIndicator } from '@/components/ui/SmsSegmentIndicator';
import { formatMoney } from '@/lib/format';
import {
  SCENARIOS,
  computeLineMock,
  computeTotalsMock,
  customLine,
  linesFromCatalog,
  quoteSignature,
  type CatalogItem,
  type MarketScenario,
  type QuoteLine,
  type TaxClass,
} from './quote-model';

type Market = 'US' | 'GB' | 'PK';
type Role = 'MANAGER' | 'FRONT_DESK';
type Variant = 'lines' | 'estimate' | 'closed' | 'empty';

interface Revision {
  number: number;
  via: string;
  at: string;
  totalMinor: number;
  signature: string;
  state: 'PENDING' | 'APPROVED' | 'DECLINED';
  decidedVia?: string;
}

const DISCOUNT_REASONS = [
  'Price match',
  'Goodwill',
  'Repeat customer',
  'Bundle',
  'Mistake',
  'Other',
];
const MAX_LINES = 50;

/** Very small GSM-7 check for the preview; the real counter is contracts' `countSmsSegments()`. */
export function roughSegments(text: string) {
  // eslint-disable-next-line no-control-regex
  const gsm = /^[\x0A\x0D\x20-\x7E£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉÄÖÑÜ§¿äöñüà]*$/.test(text);
  const n = [...text].length;
  const [single, multi] = gsm ? [160, 153] : [70, 67];
  return {
    characters: n,
    encoding: gsm ? ('GSM7' as const) : ('UCS2' as const),
    segments: n <= single ? 1 : Math.ceil(n / multi),
  };
}

function useMoney(s: MarketScenario) {
  return (minor: number) =>
    formatMoney(minor, { currency: s.shop.currency, locale: s.shop.locale });
}

function parseMajor(text: string, whole: boolean): number | null {
  const n = Number(text.replace(/[^0-9.]/g, ''));
  if (!text.trim() || !Number.isFinite(n) || n < 0) return null;
  const minor = Math.round(n * 100);
  return whole ? Math.round(minor / 100) * 100 : minor;
}

// ---------------------------------------------------------------------------------------------

export function QuotePrototype() {
  const showToast = useToast();
  const [market, setMarket] = useState<Market>('GB');
  const [role, setRole] = useState<Role>('MANAGER');
  const [variant, setVariant] = useState<Variant>('lines');
  const [byMarket, setByMarket] = useState<Record<Market, QuoteLine[]>>(() => ({
    US: SCENARIOS.US.lines(),
    GB: SCENARIOS.GB.lines(),
    PK: SCENARIOS.PK.lines(),
  }));
  const [revision, setRevision] = useState<Record<Market, Revision | null>>({
    US: null,
    GB: null,
    PK: null,
  });
  const [estimateConverted, setEstimateConverted] = useState(false);
  const [editing, setEditing] = useState<QuoteLine | null>(null);
  const [removing, setRemoving] = useState<QuoteLine | null>(null);
  const [dialog, setDialog] = useState<'custom' | 'send' | 'record' | null>(null);
  const addRef = useRef<HTMLElement>(null);

  const s = SCENARIOS[market];
  const money = useMoney(s);
  const opts = { inclusive: s.shop.pricesIncludeTax, wholeUnits: s.shop.wholeUnits };
  const lines =
    variant === 'empty' ? [] : variant === 'estimate' && !estimateConverted ? [] : byMarket[market];
  const setLines = (f: (l: QuoteLine[]) => QuoteLine[]) =>
    setByMarket((m) => ({ ...m, [market]: f(m[market]) }));
  const totals = computeTotalsMock(lines, opts);
  const isLocked = variant === 'closed';
  const canDiscount = role === 'MANAGER';
  const rev = revision[market];
  const isOutOfDate = rev !== null && rev.signature !== quoteSignature(lines);
  const priceNote = s.shop.pricesIncludeTax ? `incl. ${s.shop.taxWord}` : `excl. ${s.shop.taxWord}`;

  useHotkeys([
    {
      keys: 'i',
      onPress: () => addRef.current?.querySelector<HTMLInputElement>('input')?.focus(),
      isDisabled: isLocked || dialog !== null || editing !== null,
    },
  ]);

  const add = (item: CatalogItem) => {
    if (lines.length >= MAX_LINES) return;
    const added = linesFromCatalog(s.shop, item);
    setLines((l) => [...l, ...added]);
    const included = added.filter((a) => a.chargeMode === 'INCLUDED').length;
    showToast({
      body: included
        ? `Added ${item.name} with ${included} included part${included > 1 ? 's' : ''}`
        : `Added ${item.name}`,
    });
  };

  const switchMarket = (m: Market) => {
    setMarket(m);
    setEstimateConverted(false);
  };

  return (
    <VStack gap={5} maxWidth={1100}>
      <Card variant="muted" padding={4}>
        <VStack gap={3}>
          <HStack gap={2} vAlign="center">
            <Icon icon={SparklesIcon} color="secondary" />
            <Text weight="semibold">Prototype controls</Text>
            <Text color="secondary" type="supporting">
              Mock data, nothing is saved. Tax is an inline mock of the contracts engine.
            </Text>
          </HStack>
          <HStack gap={4} wrap="wrap" vAlign="center">
            <SegmentedControl
              label="Market"
              value={market}
              onChange={(v) => switchMarket(v as Market)}
              size="sm"
            >
              <SegmentedControlItem value="US" label="US · excl. tax" />
              <SegmentedControlItem value="GB" label="UK · incl. VAT" />
              <SegmentedControlItem value="PK" label="PK · whole rupees" />
            </SegmentedControl>
            <SegmentedControl
              label="View as"
              value={role}
              onChange={(v) => setRole(v as Role)}
              size="sm"
            >
              <SegmentedControlItem value="MANAGER" label="Manager" />
              <SegmentedControlItem value="FRONT_DESK" label="Front desk" />
            </SegmentedControl>
            <SegmentedControl
              label="Ticket"
              value={variant}
              onChange={(v) => {
                setVariant(v as Variant);
                setEstimateConverted(false);
              }}
              size="sm"
            >
              <SegmentedControlItem value="lines" label="Itemised" />
              <SegmentedControlItem value="estimate" label="Estimate only" />
              <SegmentedControlItem value="empty" label="Empty" />
              <SegmentedControlItem value="closed" label="Closed" />
            </SegmentedControl>
          </HStack>
        </VStack>
      </Card>

      <VStack gap={1}>
        <HStack gap={3} vAlign="center" wrap="wrap">
          <Heading level={1}>{s.ticket.number}</Heading>
          <Badge
            variant={isLocked ? 'neutral' : 'info'}
            icon={<Icon icon={isLocked ? CheckCircleIcon : WrenchScrewdriverIcon} />}
            label={
              isLocked ? 'Collected' : rev?.state === 'PENDING' ? 'Awaiting approval' : 'Diagnosing'
            }
          />
        </HStack>
        <Text color="secondary">
          {s.shop.name} · {s.ticket.customer} · {s.ticket.device} · {s.ticket.issues.join(', ')}
        </Text>
      </VStack>

      <Card padding={5}>
        <VStack gap={4} as="section" aria-labelledby="quote-heading">
          <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
            <HStack gap={3} vAlign="center" wrap="wrap">
              <Heading level={2} id="quote-heading">
                Quote
              </Heading>
              <QuoteStatusStrip rev={rev} isOutOfDate={isOutOfDate} money={money} />
            </HStack>
            {!isLocked && lines.length > 0 ? (
              <HStack gap={2} wrap="wrap">
                <Button
                  label={rev ? (isOutOfDate ? 'Send updated quote' : 'Resend quote') : 'Send quote'}
                  variant={rev && !isOutOfDate ? 'secondary' : 'primary'}
                  icon={<Icon icon={PaperAirplaneIcon} />}
                  isDisabled={totals.totalMinor === 0}
                  tooltip={
                    totals.totalMinor === 0 ? 'Nothing to approve: the total is 0' : undefined
                  }
                  onClick={() => setDialog('send')}
                />
                <Button label="Record approval" onClick={() => setDialog('record')} />
                <MoreMenu
                  label="More quote actions"
                  alignment="end"
                  items={[
                    {
                      label: 'Revisions',
                      description: rev ? `Q1–Q${rev.number}` : 'None sent yet',
                      isDisabled: !rev,
                    },
                    { label: 'Copy approval link', description: 'Share it by phone or in person' },
                  ]}
                />
              </HStack>
            ) : null}
          </HStack>

          {isOutOfDate && rev && !isLocked ? (
            <Banner
              status="warning"
              title={`Changed since Q${rev.number} was ${rev.state === 'APPROVED' ? 'approved' : 'sent'}`}
              description={`${money(rev.totalMinor)} → ${money(totals.totalMinor)}. Work can carry on; send the updated quote or record the customer's OK.`}
              endContent={
                <Button label="Send updated quote" size="sm" onClick={() => setDialog('send')} />
              }
            />
          ) : null}
          {isLocked ? (
            <Banner
              status="info"
              icon={<Icon icon={LockClosedIcon} />}
              title="Pricing is locked"
              description="This ticket is collected. Reopen it (within 7 days) to change the quote."
            />
          ) : null}

          {variant === 'estimate' && !estimateConverted ? (
            <Card variant="muted" padding={4}>
              <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
                <VStack gap={0.5}>
                  <Text weight="medium">{`Estimate (approximate): ${money(s.ticket.estimateMinor)}`}</Text>
                  <Text type="supporting" color="secondary">
                    Customers approve an itemised quote. Turn this estimate into a line, or add
                    services from your price list.
                  </Text>
                </VStack>
                <Button
                  label="Turn estimate into a line"
                  onClick={() => {
                    setByMarket((m) => ({
                      ...m,
                      [market]: [customLine(s.shop, 'Repair estimate', s.ticket.estimateMinor)],
                    }));
                    setEstimateConverted(true);
                    showToast({
                      body: `Estimate turned into a line. Original estimate ${money(s.ticket.estimateMinor)} kept in the history.`,
                    });
                  }}
                />
              </HStack>
            </Card>
          ) : null}

          {!isLocked ? (
            <HStack gap={2} vAlign="end" wrap="wrap">
              <VStack ref={addRef} gap={1} width={420}>
                <AddItemBox
                  scenario={s}
                  onPick={add}
                  money={money}
                  isFull={lines.length >= MAX_LINES}
                />
              </VStack>
              <Button
                label="Custom line"
                icon={<Icon icon={PlusIcon} />}
                onClick={() => setDialog('custom')}
              />
              <ShortcutHint keys="i" label="Add item" />
            </HStack>
          ) : null}

          {lines.length === 0 && variant !== 'estimate' ? (
            <EmptyState
              isCompact
              title="No items yet"
              description="Add a service from your price list, or a custom line."
            />
          ) : lines.length > 0 ? (
            <LinesTable
              lines={lines}
              scenario={s}
              money={money}
              isLocked={isLocked}
              onQuantity={(id, q) =>
                setLines((l) => l.map((x) => (x.id === id ? { ...x, quantity: q } : x)))
              }
              onEdit={setEditing}
              onRemove={(line) => {
                if (lines.some((x) => x.parentId === line.id)) setRemoving(line);
                else setLines((l) => l.filter((x) => x.id !== line.id));
              }}
            />
          ) : null}

          {lines.length > 0 ? (
            <TotalsBlock
              totals={totals}
              money={money}
              inclusive={s.shop.pricesIncludeTax}
              priceNote={priceNote}
            />
          ) : null}
        </VStack>
      </Card>

      <PhotosCard />

      {editing ? (
        <EditLineDialog
          line={editing}
          scenario={s}
          canDiscount={canDiscount}
          money={money}
          onClose={() => setEditing(null)}
          onSave={(next) => {
            setLines((l) => l.map((x) => (x.id === next.id ? next : x)));
            setEditing(null);
          }}
        />
      ) : null}
      {removing ? (
        <RemoveServiceDialog
          line={removing}
          parts={lines.filter((x) => x.parentId === removing.id)}
          onClose={() => setRemoving(null)}
          onRemove={(withParts) => {
            setLines((l) =>
              l.filter((x) => x.id !== removing.id && !(withParts && x.parentId === removing.id)),
            );
            setRemoving(null);
          }}
        />
      ) : null}
      {dialog === 'custom' ? (
        <CustomLineDialog
          scenario={s}
          onClose={() => setDialog(null)}
          onAdd={(line) => {
            setLines((l) => [...l, line]);
            setDialog(null);
          }}
        />
      ) : null}
      {dialog === 'send' ? (
        <SendQuoteDialog
          scenario={s}
          totalMinor={totals.totalMinor}
          lineCount={lines.length}
          nextNumber={(rev?.number ?? 0) + 1}
          money={money}
          onClose={() => setDialog(null)}
          onSend={(via) => {
            setRevision((r) => ({
              ...r,
              [market]: {
                number: (rev?.number ?? 0) + 1,
                via,
                at: '10:42',
                totalMinor: totals.totalMinor,
                signature: quoteSignature(lines),
                state: 'PENDING',
              },
            }));
            setDialog(null);
            showToast({
              body:
                via === 'Copied link'
                  ? `Quote Q${(rev?.number ?? 0) + 1} created. Link copied.`
                  : `Quote Q${(rev?.number ?? 0) + 1} sent by ${via}`,
            });
          }}
        />
      ) : null}
      {dialog === 'record' ? (
        <RecordApprovalDialog
          totalText={money(totals.totalMinor)}
          onClose={() => setDialog(null)}
          onRecord={(decision, channel) => {
            setRevision((r) => ({
              ...r,
              [market]: {
                number: rev && !isOutOfDate ? rev.number : (rev?.number ?? 0) + 1,
                via: rev?.via ?? 'not sent',
                at: '10:42',
                totalMinor: totals.totalMinor,
                signature: quoteSignature(lines),
                state: decision,
                decidedVia: channel,
              },
            }));
            setDialog(null);
          }}
        />
      ) : null}
    </VStack>
  );
}

// ---------------------------------------------------------------------------------------------

function QuoteStatusStrip({
  rev,
  isOutOfDate,
  money,
}: {
  rev: Revision | null;
  isOutOfDate: boolean;
  money: (n: number) => string;
}) {
  if (!rev) return <Text color="secondary">Not sent</Text>;
  const label =
    rev.state === 'PENDING'
      ? `Q${rev.number} sent by ${rev.via} ${rev.at} · Pending`
      : rev.state === 'APPROVED'
        ? `Q${rev.number} approved ${rev.decidedVia ? `(${rev.decidedVia.toLowerCase()})` : 'by link'} ${rev.at}`
        : `Q${rev.number} declined ${rev.at}`;
  return (
    <HStack gap={2} vAlign="center" wrap="wrap">
      <Badge
        variant={rev.state === 'APPROVED' ? 'success' : rev.state === 'DECLINED' ? 'error' : 'info'}
        icon={
          <Icon
            icon={
              rev.state === 'APPROVED'
                ? CheckCircleIcon
                : rev.state === 'DECLINED'
                  ? ExclamationTriangleIcon
                  : ClockIcon
            }
          />
        }
        label={
          rev.state === 'PENDING' ? 'Pending' : rev.state === 'APPROVED' ? 'Approved' : 'Declined'
        }
      />
      <Text type="supporting" color="secondary">
        {label} · {money(rev.totalMinor)}
      </Text>
      {isOutOfDate ? (
        <Badge
          variant="warning"
          icon={<Icon icon={ExclamationTriangleIcon} />}
          label="Out of date"
        />
      ) : null}
    </HStack>
  );
}

interface CatalogOption {
  id: string;
  label: string;
  auxiliaryData: CatalogItem;
}

/** PL2 one-box search: suggestions before typing, words in any order, ranked exact model first. */
function AddItemBox({
  scenario,
  onPick,
  money,
  isFull,
}: {
  scenario: MarketScenario;
  onPick: (i: CatalogItem) => void;
  money: (n: number) => string;
  isFull: boolean;
}) {
  const source = useMemo(() => {
    const toItem = (c: CatalogItem): CatalogOption => ({
      id: c.id,
      label: c.name,
      auxiliaryData: c,
    });
    return {
      bootstrap: () => scenario.catalog.filter((c) => c.suggested).map(toItem),
      search: async (q: string) => {
        const words = q.toLowerCase().split(/\s+/).filter(Boolean);
        const hit = (c: CatalogItem) =>
          words.every((w) => `${c.name} ${c.appliesTo} ${c.sku ?? ''}`.toLowerCase().includes(w));
        // "Other models" only when the search names that model.
        return scenario.catalog
          .filter(hit)
          .filter(
            (c) =>
              c.rank < 4 || words.some((w) => /\d/.test(w) && c.name.toLowerCase().includes(w)),
          )
          .sort((a, b) => a.rank - b.rank)
          .map(toItem);
      },
    };
  }, [scenario]);
  return (
    <Typeahead<CatalogOption>
      label="Add a service or part"
      placeholder={
        isFull
          ? '50 items per ticket'
          : `Search “${scenario.ticket.device.split(' ').slice(-1)[0]} screen”, a part or SKU`
      }
      startIcon="search"
      searchSource={source}
      value={null}
      isDisabled={isFull}
      hasEntriesOnFocus
      minQueryLength={2}
      debounceMs={150}
      maxMenuItems={8}
      emptySearchText="Not in your price list. Add a custom line instead."
      onChange={(item) => item && onPick(item.auxiliaryData)}
      renderItem={(item) => {
        const c = item.auxiliaryData;
        const facts = [
          c.suggested ? 'Suggested for this device' : c.rank === 4 ? 'Other model' : c.appliesTo,
          c.priceMinor === 0 ? 'Free' : money(c.priceMinor),
          c.durationText,
          c.kind === 'SERVICE' && c.warrantyDays
            ? `${c.warrantyDays}-day warranty`
            : c.kind === 'PART'
              ? 'Part'
              : null,
        ].filter(Boolean);
        return <TypeaheadItem item={item} description={facts.join(' · ')} />;
      }}
    />
  );
}

function LinesTable({
  lines,
  scenario,
  money,
  isLocked,
  onQuantity,
  onEdit,
  onRemove,
}: {
  lines: QuoteLine[];
  scenario: MarketScenario;
  money: (n: number) => string;
  isLocked: boolean;
  onQuantity: (id: string, q: number) => void;
  onEdit: (l: QuoteLine) => void;
  onRemove: (l: QuoteLine) => void;
}) {
  const opts = { inclusive: scenario.shop.pricesIncludeTax, wholeUnits: scenario.shop.wholeUnits };
  const flex = (min: number) => proportional(min, { minWidth: min });
  const columns: TableColumn<QuoteLine>[] = [
    {
      key: 'description',
      header: 'Item',
      width: flex(220),
      renderCell: (l) => (
        <VStack gap={1}>
          <Text
            weight={l.parentId ? 'normal' : 'medium'}
            color={l.parentId ? 'secondary' : undefined}
          >
            {l.parentId ? `↳ ${l.description}` : l.description}
          </Text>
          <HStack gap={1} wrap="wrap">
            {l.kind === 'CUSTOM' ? <Badge variant="orange" label="Custom" /> : null}
            {l.chargeMode === 'INCLUDED' ? <Badge label="Included" /> : null}
            {l.listUnitPriceMinor !== null && l.unitPriceMinor !== l.listUnitPriceMinor ? (
              <Badge
                variant="warning"
                label={`Price changed · was ${money(l.listUnitPriceMinor)}`}
              />
            ) : null}
            {l.warrantyDays ? (
              <Text type="supporting" color="secondary">{`${l.warrantyDays}-day warranty`}</Text>
            ) : null}
          </HStack>
        </VStack>
      ),
    },
    {
      key: 'qty',
      header: 'Qty',
      width: pixel(96),
      renderCell: (l) =>
        isLocked ? (
          <Text hasTabularNumbers>{l.quantity}</Text>
        ) : (
          <NumberInput
            label={`Quantity of ${l.description}`}
            isLabelHidden
            size="sm"
            min={1}
            max={999}
            value={l.quantity}
            onChange={(q) => onQuantity(l.id, q)}
          />
        ),
    },
    {
      key: 'unit',
      header: 'Unit',
      width: pixel(104),
      align: 'end',
      renderCell: (l) => (
        <Text hasTabularNumbers>
          {l.unitPriceMinor === 0
            ? l.chargeMode === 'INCLUDED'
              ? '—'
              : 'Free'
            : money(l.unitPriceMinor)}
        </Text>
      ),
    },
    {
      key: 'discount',
      header: 'Discount',
      width: pixel(104),
      align: 'end',
      renderCell: (l) =>
        l.discountMinor ? (
          <VStack gap={0.5}>
            <Text hasTabularNumbers>{`−${money(l.discountMinor)}`}</Text>
            {l.discountPercentBp ? (
              <Text type="supporting" color="secondary">{`−${l.discountPercentBp / 100}%`}</Text>
            ) : null}
          </VStack>
        ) : (
          <Text color="secondary">—</Text>
        ),
    },
    {
      key: 'tax',
      header: 'Tax',
      width: pixel(120),
      renderCell: (l) => (
        <Text type="supporting" color="secondary">
          {l.taxClass === 'EXEMPT'
            ? 'Exempt'
            : `${l.taxRateName.replace('Punjab sales tax on services', 'PST')} ${l.rateMilliPct / 1000}%`}
        </Text>
      ),
    },
    {
      key: 'total',
      header: 'Total',
      width: pixel(112),
      align: 'end',
      renderCell: (l) => (
        <Text hasTabularNumbers weight="medium">
          {money(computeLineMock(l, opts).totalMinor)}
        </Text>
      ),
    },
    {
      key: 'actions',
      header: '',
      width: pixel(48),
      renderCell: (l) =>
        isLocked ? null : (
          <MoreMenu
            label={`Actions for ${l.description}`}
            size="sm"
            alignment="end"
            items={
              [
                {
                  label: 'Edit…',
                  description: 'Description, price, discount',
                  onClick: () => onEdit(l),
                },
                { type: 'divider' },
                { label: 'Remove', variant: 'destructive', onClick: () => onRemove(l) },
              ] as DropdownMenuOption[]
            }
          />
        ),
    },
  ];
  return (
    <Table data={lines} columns={columns} idKey="id" density="compact" aria-label="Quote items" />
  );
}

function TotalsBlock({
  totals,
  money,
  inclusive,
  priceNote,
}: {
  totals: ReturnType<typeof computeTotalsMock>;
  money: (n: number) => string;
  inclusive: boolean;
  priceNote: string;
}) {
  const row = (label: string, value: string, strong = false) => (
    <HStack key={label} gap={6} hAlign="between">
      <Text weight={strong ? 'semibold' : 'normal'} type={strong ? 'large' : 'body'}>
        {label}
      </Text>
      <Text
        weight={strong ? 'semibold' : 'normal'}
        type={strong ? 'large' : 'body'}
        hasTabularNumbers
      >
        {value}
      </Text>
    </HStack>
  );
  return (
    <HStack hAlign="end">
      <VStack gap={1.5} width={360} as="section" aria-label="Totals">
        {row(inclusive ? 'Subtotal (excl. tax)' : 'Subtotal', money(totals.subtotalMinor))}
        {totals.discountTotalMinor
          ? row('Discounts', `−${money(totals.discountTotalMinor)}`)
          : null}
        {totals.taxLines.map((t) =>
          row(
            inclusive
              ? `Includes ${t.name} ${t.rateMilliPct / 1000}%`
              : `${t.name} ${t.rateMilliPct / 1000}%`,
            money(t.amountMinor),
          ),
        )}
        <Divider />
        {row('Total', money(totals.totalMinor), true)}
        <Text
          type="supporting"
          color="secondary"
        >{`Prices ${priceNote}. Tax rounded per line.`}</Text>
      </VStack>
    </HStack>
  );
}

// ---------------------------------------------------------------------------------------------

function EditLineDialog({
  line,
  scenario,
  canDiscount,
  money,
  onClose,
  onSave,
}: {
  line: QuoteLine;
  scenario: MarketScenario;
  canDiscount: boolean;
  money: (n: number) => string;
  onClose: () => void;
  onSave: (l: QuoteLine) => void;
}) {
  const whole = scenario.shop.wholeUnits;
  const major = (minor: number) => (whole ? String(minor / 100) : (minor / 100).toFixed(2));
  const [description, setDescription] = useState(line.description);
  const [price, setPrice] = useState(major(line.unitPriceMinor));
  const [mode, setMode] = useState<'amount' | 'percent'>(
    line.discountPercentBp ? 'percent' : 'amount',
  );
  const [discount, setDiscount] = useState(
    line.discountPercentBp
      ? String(line.discountPercentBp / 100)
      : line.discountMinor
        ? major(line.discountMinor)
        : '',
  );
  const [reason, setReason] = useState(line.reason ?? '');
  const [other, setOther] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const symbol =
    scenario.shop.currency === 'GBP' ? '£' : scenario.shop.currency === 'USD' ? '$' : 'Rs';

  const save = () => {
    const unit = parseMajor(price, whole);
    const gross = (unit ?? 0) * line.quantity;
    let discountMinor = 0;
    let pct: number | undefined;
    if (discount.trim()) {
      if (mode === 'percent') {
        const p = Number(discount);
        pct = Math.round(p * 100);
        discountMinor = Math.round((gross * p) / 100 / (whole ? 100 : 1)) * (whole ? 100 : 1);
      } else discountMinor = parseMajor(discount, whole) ?? -1;
    }
    const e: Record<string, string> = {};
    if (!description.trim()) e.description = 'Enter a description';
    if (unit === null) e.price = 'Enter a price';
    if (discountMinor < 0) e.discount = 'Enter an amount';
    if (discountMinor > gross) e.discount = 'Discount can’t be more than the line amount';
    const priceChanged = unit !== line.unitPriceMinor || discountMinor !== line.discountMinor;
    if (priceChanged && !reason) e.reason = 'Choose a reason';
    if (reason === 'Other' && !other.trim()) e.other = 'Say why';
    setErrors(e);
    if (Object.keys(e).length) return;
    onSave({
      ...line,
      description: description.trim(),
      unitPriceMinor: unit!,
      discountMinor,
      discountPercentBp: pct,
      reason: reason || undefined,
    });
  };

  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={520}>
      <DialogHeader title="Edit item" onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label="Edit item"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <VStack gap={4} padding={6}>
          <TextInput
            label="Description"
            value={description}
            onChange={setDescription}
            status={errors.description ? { type: 'error', message: errors.description } : undefined}
          />
          {!canDiscount ? (
            <Banner
              status="info"
              title="Only owners and managers can change prices"
              description={`List price ${money(line.listUnitPriceMinor ?? line.unitPriceMinor)}. Ask a manager, or add a custom line.`}
            />
          ) : null}
          <InputGroup
            label="Unit price"
            description={
              line.listUnitPriceMinor !== null
                ? `List price ${money(line.listUnitPriceMinor)} · ${scenario.shop.pricesIncludeTax ? 'incl.' : 'excl.'} ${scenario.shop.taxWord}`
                : undefined
            }
          >
            <InputGroupText>{symbol}</InputGroupText>
            <TextInput
              label="Unit price"
              isLabelHidden
              value={price}
              onChange={setPrice}
              isReadOnly={!canDiscount}
              status={errors.price ? { type: 'error', message: errors.price } : undefined}
            />
          </InputGroup>
          {canDiscount ? (
            <HStack gap={3} vAlign="end" wrap="wrap">
              <SegmentedControl
                label="Discount as"
                value={mode}
                onChange={(v) => setMode(v as 'amount' | 'percent')}
                isDisabled={!canDiscount}
                size="sm"
              >
                <SegmentedControlItem value="amount" label={symbol} />
                <SegmentedControlItem value="percent" label="%" />
              </SegmentedControl>
              <TextInput
                label="Discount"
                value={discount}
                onChange={setDiscount}
                isReadOnly={!canDiscount}
                placeholder="0"
                status={errors.discount ? { type: 'error', message: errors.discount } : undefined}
              />
            </HStack>
          ) : null}
          {canDiscount ? (
            <Selector
              label="Reason"
              description="Required when the price or discount changes. Recorded in the audit log."
              value={reason}
              onChange={(v) => setReason(v ?? '')}
              options={DISCOUNT_REASONS}
              status={errors.reason ? { type: 'error', message: errors.reason } : undefined}
            />
          ) : null}
          {reason === 'Other' ? (
            <TextInput
              label="Why?"
              value={other}
              onChange={setOther}
              status={errors.other ? { type: 'error', message: errors.other } : undefined}
            />
          ) : null}
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <Button label="Save item" variant="primary" type="submit" />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}

function RemoveServiceDialog({
  line,
  parts,
  onClose,
  onRemove,
}: {
  line: QuoteLine;
  parts: QuoteLine[];
  onClose: () => void;
  onRemove: (withParts: boolean) => void;
}) {
  const [withParts, setWithParts] = useState(true);
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title={`Remove ${line.description}?`} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <CheckboxInput
          label={`Also remove the ${parts.length} part${parts.length > 1 ? 's' : ''} added with it`}
          description={parts.map((p) => p.description).join(' · ')}
          value={withParts}
          onChange={setWithParts}
        />
        <HStack gap={2} hAlign="end">
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <Button label="Remove" variant="destructive" onClick={() => onRemove(withParts)} />
        </HStack>
      </VStack>
    </Dialog>
  );
}

function CustomLineDialog({
  scenario,
  onClose,
  onAdd,
}: {
  scenario: MarketScenario;
  onClose: () => void;
  onAdd: (l: QuoteLine) => void;
}) {
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [taxClass, setTaxClass] = useState<TaxClass>('SERVICES');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const symbol =
    scenario.shop.currency === 'GBP' ? '£' : scenario.shop.currency === 'USD' ? '$' : 'Rs';
  const submit = () => {
    const minor = parseMajor(price, scenario.shop.wholeUnits);
    const e: Record<string, string> = {};
    if (!description.trim()) e.description = 'Enter a description';
    if (minor === null) e.price = 'Enter a price';
    setErrors(e);
    if (Object.keys(e).length === 0)
      onAdd(customLine(scenario.shop, description.trim(), minor!, taxClass));
  };
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Custom line" onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label="Custom line"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <VStack gap={4} padding={6}>
          <Text color="secondary">
            For work that isn’t in your price list. It’s marked “Custom” on the quote.
          </Text>
          <TextInput
            label="Description"
            value={description}
            onChange={setDescription}
            status={errors.description ? { type: 'error', message: errors.description } : undefined}
          />
          <InputGroup
            label="Price"
            description={`${scenario.shop.pricesIncludeTax ? 'incl.' : 'excl.'} ${scenario.shop.taxWord}`}
          >
            <InputGroupText>{symbol}</InputGroupText>
            <TextInput
              label="Price"
              isLabelHidden
              value={price}
              onChange={setPrice}
              status={errors.price ? { type: 'error', message: errors.price } : undefined}
            />
          </InputGroup>
          <SegmentedControl
            label="Tax"
            value={taxClass}
            onChange={(v) => setTaxClass(v as TaxClass)}
            size="sm"
          >
            <SegmentedControlItem value="SERVICES" label="Service" />
            <SegmentedControlItem value="GOODS" label="Goods" />
            <SegmentedControlItem value="EXEMPT" label="Exempt" />
          </SegmentedControl>
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <Button label="Add line" variant="primary" type="submit" />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}

function SendQuoteDialog({
  scenario,
  totalMinor,
  lineCount,
  nextNumber,
  money,
  onClose,
  onSend,
}: {
  scenario: MarketScenario;
  totalMinor: number;
  lineCount: number;
  nextNumber: number;
  money: (n: number) => string;
  onClose: () => void;
  onSend: (via: string) => void;
}) {
  const pk = scenario.shop.country === 'PK';
  const [channel, setChannel] = useState(pk ? 'WHATSAPP' : 'SMS');
  const first = scenario.ticket.customer.split(' ')[0];
  const body = `Hi ${first}, your quote for the ${scenario.ticket.device} repair (${scenario.ticket.number}) is ${money(totalMinor)}. Approve or decline here: https://rpos.app/s/Xk3p9qLm2vB7nR4tY8wZ1a#quote`;
  const seg = roughSegments(body);
  const validity = scenario.shop.locale === 'en-US' ? '12/23/2026' : '23/12/2026';
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={600}>
      <DialogHeader title={`Send quote Q${nextNumber}`} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <HStack gap={4} hAlign="between" wrap="wrap">
          <Text>{`${lineCount} item${lineCount > 1 ? 's' : ''} · Total ${money(totalMinor)}`}</Text>
          <Text color="secondary">{`Valid until ${validity} (14 days)`}</Text>
        </HStack>
        <RadioList label="Send by" value={channel} onChange={setChannel}>
          <RadioListItem
            value="SMS"
            label="SMS"
            isDisabled={pk}
            description={
              pk
                ? 'SMS isn’t available in Pakistan yet'
                : `${scenario.shop.phoneDisplay} · customer’s preferred channel`
            }
          />
          <RadioListItem
            value="WHATSAPP"
            label={pk ? 'WhatsApp (opens WhatsApp on this device)' : 'WhatsApp'}
            isDisabled={!pk}
            description={
              pk
                ? `${scenario.shop.phoneDisplay} · preferred`
                : 'WhatsApp isn’t set up for this shop'
            }
          />
          <RadioListItem value="EMAIL" label="Email" description="b•••@gmail.com" />
          <RadioListItem
            value="COPY"
            label="Copy link only"
            description="Share it yourself, by phone or in person"
          />
        </RadioList>
        <Card variant="muted" padding={4}>
          <VStack gap={2}>
            <Text type="supporting" color="secondary">
              Message preview
            </Text>
            <Text>{body}</Text>
          </VStack>
        </Card>
        {channel === 'SMS' ? (
          <SmsSegmentIndicator {...seg} allowance={{ remaining: 212, total: 300 }} />
        ) : null}
        <Text type="supporting" color="secondary">
          The ticket moves to Awaiting approval. Changing items later marks this quote out of date.
        </Text>
        <HStack gap={2} hAlign="end">
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <Button
            label={
              channel === 'COPY'
                ? 'Copy link'
                : channel === 'WHATSAPP'
                  ? 'Open WhatsApp'
                  : `Send by ${channel === 'SMS' ? 'SMS' : 'email'}`
            }
            variant="primary"
            onClick={() =>
              onSend(
                channel === 'COPY'
                  ? 'Copied link'
                  : channel === 'WHATSAPP'
                    ? 'WhatsApp'
                    : channel === 'SMS'
                      ? 'SMS'
                      : 'email',
              )
            }
          />
        </HStack>
      </VStack>
    </Dialog>
  );
}

function RecordApprovalDialog({
  totalText,
  onClose,
  onRecord,
}: {
  totalText: string;
  onClose: () => void;
  onRecord: (d: 'APPROVED' | 'DECLINED', channel: string) => void;
}) {
  const [decision, setDecision] = useState<'APPROVED' | 'DECLINED'>('APPROVED');
  const [channel, setChannel] = useState('Phone');
  const [note, setNote] = useState('');
  const [error, setError] = useState(false);
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Record the customer’s answer" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <SegmentedControl
          label="Decision"
          value={decision}
          onChange={(v) => setDecision(v as 'APPROVED' | 'DECLINED')}
        >
          <SegmentedControlItem value="APPROVED" label={`Approved ${totalText}`} />
          <SegmentedControlItem value="DECLINED" label="Declined" />
        </SegmentedControl>
        <SegmentedControl label="How" value={channel} onChange={setChannel} size="sm">
          <SegmentedControlItem value="Phone" label="By phone" />
          <SegmentedControlItem value="In person" label="In person" />
        </SegmentedControl>
        <TextArea
          label="Note"
          description="Who you spoke to and what they said (3–200 characters)."
          value={note}
          maxLength={200}
          onChange={setNote}
          status={error ? { type: 'error', message: 'Add a short note' } : undefined}
        />
        {channel === 'In person' ? (
          <SignaturePad
            label="Customer signature (optional)"
            description="Customer signs to approve. Linked to repair terms version 3."
            height={160}
          />
        ) : null}
        <HStack gap={2} hAlign="end">
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <Button
            label="Record"
            variant="primary"
            onClick={() => (note.trim().length < 3 ? setError(true) : onRecord(decision, channel))}
          />
        </HStack>
      </VStack>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------

const START_PHOTOS: PhotoTile[] = [
  {
    id: 'ph1',
    thumbUrl: '/prototype/front-crack-thumb.jpg',
    fullUrl: '/prototype/front-crack.jpg',
    alt: 'Photo 1 of the ticket',
    caption: 'Crack, top left',
    uploadedBy: 'Sam',
    uploadedAtText: '9 Dec, 10:31',
    visibility: 'CUSTOMER',
    containsPersonalData: false,
    deletion: 'with-reason',
  },
  {
    id: 'ph2',
    thumbUrl: '/prototype/back-thumb.jpg',
    fullUrl: '/prototype/back.jpg',
    alt: 'Photo 2 of the ticket',
    caption: null,
    uploadedBy: 'Sam',
    uploadedAtText: '9 Dec, 10:31',
    visibility: 'INTERNAL',
    containsPersonalData: false,
    deletion: 'with-reason',
  },
  {
    id: 'ph3',
    thumbUrl: '/prototype/port-thumb.jpg',
    fullUrl: '/prototype/port.jpg',
    alt: 'Photo 3 of the ticket',
    caption: 'Dust in the port',
    uploadedBy: 'Alex',
    uploadedAtText: '9 Dec, 11:02',
    visibility: 'INTERNAL',
    containsPersonalData: false,
    deletion: 'own',
  },
];

/** Photos card (spec §5.3) on the shared UploadDropzone + PhotoGrid with a mock presigned transport. */
function PhotosCard() {
  const [photos, setPhotos] = useState<PhotoTile[]>(START_PHOTOS);
  // Files named "*fail*" drop the connection on their first attempt, so Retry can be tried.
  const transport = useMemo(
    () => createMockTransport({ stepMs: 300, failFirstAttempt: (n) => n.includes('fail') }),
    [],
  );
  const onUploaded = useMemo(
    () => (r: MockAttachment) =>
      setPhotos((p) => [
        ...p,
        {
          id: r.attachmentId,
          thumbUrl: '/prototype/front-thumb.jpg',
          fullUrl: '/prototype/front.jpg',
          alt: `Photo ${p.length + 1} of the ticket`,
          caption: null,
          uploadedBy: 'Alex',
          uploadedAtText: 'just now',
          visibility: 'INTERNAL',
          containsPersonalData: false,
          deletion: 'own',
        },
      ]),
    [],
  );
  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby="photos-heading">
        <Heading level={2} id="photos-heading">
          Photos
        </Heading>
        <PhotoGrid
          photos={photos}
          canEdit
          onVisibilityChange={(id, v) =>
            setPhotos((p) => p.map((x) => (x.id === id ? { ...x, visibility: v } : x)))
          }
          onPersonalDataChange={(id, v) =>
            setPhotos((p) => p.map((x) => (x.id === id ? { ...x, containsPersonalData: v } : x)))
          }
          onDelete={(id) => setPhotos((p) => p.filter((x) => x.id !== id))}
        />
        <UploadDropzone<MockAttachment>
          transport={transport}
          alreadyOnTicket={photos.length}
          onUploaded={onUploaded}
        />
      </VStack>
    </Card>
  );
}
