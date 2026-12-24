'use client';

/*
 * The twelve reports (spec sprint6 §4). Each declares its filters, totals, notices and tables on the shared
 * `ReportPage` (D1). Cost columns are declared `cost: true` and appear only when `meta.includesCost` (F1).
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { InfoTip } from '@astryxdesign/core/InfoTip';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { Pagination } from '@astryxdesign/core/Pagination';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Switch } from '@astryxdesign/core/Switch';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { VStack } from '@astryxdesign/core/VStack';
import { ExclamationTriangleIcon, MinusCircleIcon, PlusCircleIcon } from '@heroicons/react/24/outline';
import {
  CANCEL_REASON_LABELS,
  DEVICE_TYPE_LABELS,
  OWED_AGE_BUCKET_LABELS,
  REFUND_REASON_LABELS,
  UK_TAX_SUMMARY_NOTE,
  UNPAID_REASON_LABELS,
  VOID_REASON_LABELS,
  formatBp,
  formatRate,
  formatTurnaround,
  reportPersonLabel,
  type ReportKey,
} from '@repairos/contracts';
import { useState, type ReactNode } from 'react';
import { useCan } from '@/components/RequirePermission';
import { WriteButton } from '@/components/billing/BillingBanner';
import { useCategories, useSupplierNames } from '@/lib/inventory-queries';
import { useStaff } from '@/lib/queries';
import { bucketLabel, formatRange, withFilter } from '@/lib/report-query';
import type { ReportResponse } from '@/lib/reports-api';
import { MINUS, overShortText } from '@/lib/sales-display';
import { useRegisters, useSalesSettings } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { formatDateTime, formatLocalDate, formatShortDate } from '@/lib/timezone';
import { useMoney } from '@/components/quote/QuotePanel';
import { ParamSegments, ParamSelector, ReportPage, type ReportState } from './ReportPage';
import { ReportTable, type ReportColumn } from './ReportTable';
import { SalesBarChart, chartSummary } from './SalesBarChart';
import { Selector } from '@astryxdesign/core/Selector';
import { ArrowPathIcon } from '@heroicons/react/24/outline';
import { useQueryClient } from '@tanstack/react-query';
import { reportKeys } from '@/lib/reports-api';
import { DateInput } from '@astryxdesign/core/DateInput';

// ---------- helpers ----------

function useM() {
  const money = useMoney();
  return (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : minor < 0 ? `${MINUS}${money(-minor)}` : money(minor));
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const bp = (v: number | null | undefined) => (v === undefined ? '—' : formatBp(v));

/** Money column header with the unit: "Net sales ($)", "Rs" for PKR. */
function useUnit() {
  const { shop } = useSession();
  const sym = shop.currency === 'USD' ? '$' : shop.currency === 'GBP' ? '£' : 'Rs';
  return (label: string) => `${label} (${sym})`;
}

function useStaffOptions(enabled: boolean) {
  const q = useStaff(['ACTIVE', 'DEACTIVATED'], enabled);
  const items = (q.data?.items ?? []).filter((s) => s.kind === 'MEMBER' && s.userId);
  return [
    ...items.filter((s) => s.status === 'ACTIVE').map((s) => ({ value: s.userId!, label: s.name ?? s.email })),
    ...items.filter((s) => s.status !== 'ACTIVE').map((s) => ({ value: s.userId!, label: `${s.name ?? s.email} (inactive)` })),
  ];
}

function StaffFilter({ rs, param = 'staffUserId', label }: { rs: ReportState; param?: string; label: string }) {
  const can = useCan();
  const options = useStaffOptions(can('staff.view'));
  return <ParamSelector rs={rs} param={param} label={label} allLabel="Everyone" options={options} hasSearch />;
}

function RegisterFilter({ rs }: { rs: ReportState }) {
  const q = useRegisters();
  const options = (q.data?.items ?? []).map((r) => ({ value: r.id, label: r.archivedAt ? `${r.name} (archived)` : r.name }));
  return <ParamSelector rs={rs} param="registerId" label="Register" allLabel="All registers" options={options} />;
}

function CategoryFilter({ rs }: { rs: ReportState }) {
  const q = useCategories();
  const options = [...(q.data?.items ?? []).map((c) => ({ value: c.id, label: c.name }))];
  return <ParamSelector rs={rs} param="categoryId" label="Category" allLabel="All categories" options={options} hasSearch />;
}

function MethodFilter({ rs }: { rs: ReportState }) {
  const q = useSalesSettings();
  const others = q.data?.otherPaymentMethods ?? [];
  const value = rs.state.filters.otherMethodId ? `OTHER:${rs.state.filters.otherMethodId}` : (rs.state.filters.method ?? '');
  return (
    <ParamSelectorCustom
      label="Method"
      value={value}
      options={[
        { value: '', label: 'Any method' },
        { value: 'CASH', label: 'Cash' },
        { value: 'CARD', label: 'Card' },
        ...others.map((o) => ({ value: `OTHER:${o.id}`, label: o.active ? o.label : `${o.label} (switched off)` })),
      ]}
      onChange={(v) => {
        let s = withFilter(rs.state, 'otherMethodId', null);
        if (v.startsWith('OTHER:')) s = withFilter(withFilter(s, 'method', 'OTHER'), 'otherMethodId', v.slice(6));
        else s = withFilter(s, 'method', v || null);
        rs.update(s);
      }}
    />
  );
}

function ParamSelectorCustom({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }) {
  return <Selector label={label} width={200} value={value} onChange={(v) => onChange(v ?? '')} options={options} />;
}

const LINE_KIND = [
  { value: 'all', label: 'All' },
  { value: 'repair', label: 'Repairs' },
  { value: 'retail', label: 'Retail' },
];

function hasCost(meta: { includesCost: boolean }) {
  return meta.includesCost;
}

// ---------- 4.1 Sales summary ----------

export function SalesReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const { shop } = useSession();
  const [showChart, setShowChart] = useState(true);
  type D = ReportResponse<'sales'>;
  type Row = D['rows'][number];
  const cols = (d: D): ReportColumn<Row>[] => [
    { key: 'bucket', header: 'Period', render: (r) => bucketLabel(r.bucket, rs.state.groupBy, shop.locale) },
    { key: 'invoices', header: 'Invoices', numeric: true, render: (r) => r.invoices.toLocaleString(), total: d.totals.invoices.toLocaleString() },
    { key: 'gross', header: u('Gross sales'), numeric: true, optional: true, render: (r) => m(r.grossSalesMinor), total: m(d.totals.grossSalesMinor) },
    { key: 'discounts', header: u('Discounts'), numeric: true, optional: true, render: (r) => m(-r.discountsMinor), total: m(-d.totals.discountsMinor) },
    { key: 'net', header: u('Net sales'), numeric: true, render: (r) => m(r.netSalesMinor), total: m(d.totals.netSalesMinor) },
    { key: 'tax', header: u('Tax'), numeric: true, render: (r) => m(r.taxMinor), total: m(d.totals.taxMinor) },
    { key: 'total', header: u('Total'), numeric: true, render: (r) => m(r.totalMinor), total: m(d.totals.totalMinor) },
    { key: 'refundCount', header: 'Refund count', numeric: true, optional: true, render: (r) => r.refundCount, total: d.totals.refundCount },
    { key: 'refundNet', header: u('Refund net'), numeric: true, optional: true, render: (r) => m(-r.refundNetMinor), total: m(-d.totals.refundNetMinor) },
    { key: 'refundTax', header: u('Refund tax'), numeric: true, optional: true, render: (r) => m(-r.refundTaxMinor), total: m(-d.totals.refundTaxMinor) },
    { key: 'refunds', header: u('Refunds'), numeric: true, render: (r) => m(-r.refundTotalMinor), total: m(-d.totals.refundTotalMinor) },
    { key: 'netAfter', header: u('Net after refunds'), numeric: true, render: (r) => m(r.netAfterRefundsMinor), total: m(d.totals.netAfterRefundsMinor) },
    { key: 'totalAfter', header: u('Total after refunds'), numeric: true, optional: true, render: (r) => m(r.totalAfterRefundsMinor), total: m(d.totals.totalAfterRefundsMinor) },
    { key: 'cogs', header: u('COGS'), numeric: true, cost: true, optional: true, render: (r) => m(r.cogsMinor), total: m(d.totals.cogsMinor) },
    { key: 'profit', header: u('Gross profit'), numeric: true, cost: true, render: (r) => m(r.grossProfitMinor), total: m(d.totals.grossProfitMinor) },
    { key: 'margin', header: 'Margin (%)', numeric: true, cost: true, render: (r) => bp(r.marginBp), total: bp(d.totals.marginBp) },
  ];
  const unitLabel = rs.state.groupBy === 'month' ? 'month' : rs.state.groupBy === 'week' ? 'week' : 'day';
  return (
    <ReportPage
      reportKey="sales"
      rs={rs}
      hasDetailExport
      infoTip="A voided invoice never counts as a sale, even if it was voided later. A refund counts on the day it was made, not the day of the sale."
      definition={(d) => (shop.pricesIncludeTax ? `${d.meta.definition} Net sales excl. VAT.` : d.meta.definition)}
      filters={
        <>
          <RegisterFilter rs={rs} />
          <StaffFilter rs={rs} label="Salesperson" />
        </>
      }
      totals={(d) => [
        { label: 'Net sales (excl. tax)', value: m(d.totals.netSalesMinor) },
        { label: 'Tax', value: m(d.totals.taxMinor) },
        { label: 'Total incl. tax', value: m(d.totals.totalMinor) },
        { label: 'Refunds', value: m(-d.totals.refundTotalMinor), note: plural(d.totals.refundCount, 'credit note') },
        { label: 'Net after refunds', value: m(d.totals.netAfterRefundsMinor) },
        ...(hasCost(d.meta) ? [{ label: 'Gross profit', value: m(d.totals.grossProfitMinor), note: `Margin ${bp(d.totals.marginBp)}` }] : []),
      ]}
      totalsNote={(d) =>
        d.totals.invoices > 0 && d.totals.averageSaleMinor !== null ? (
          <Text type="supporting" color="secondary">{`Average sale ${m(d.totals.averageSaleMinor)} · ${plural(d.totals.invoices, 'invoice')}`}</Text>
        ) : null
      }
      notices={(d) =>
        d.costUnknown && d.costUnknown.lines > 0 ? (
          <Banner status="warning" title={`Cost unknown for ${plural(d.costUnknown.lines, 'line')} (${m(d.costUnknown.netMinor)} net). They're left out of gross profit and margin.`} endContent={<Link href="/inventory/products?cost=missing">Products without a cost</Link>} />
        ) : null
      }
      isEmpty={(d) => d.totals.invoices === 0 && d.totals.refundCount === 0}
      empty={{ title: 'No sales in this period', description: 'Sales show here once you complete a sale.', noResultsTitle: 'No sales match these filters' }}
      body={(d, ctx) => {
        const bars = d.rows.map((r) => ({ key: r.bucket, label: bucketLabel(r.bucket, rs.state.groupBy, shop.locale), value: r.netAfterRefundsMinor }));
        const title = `Net sales by ${unitLabel}`;
        return (
          <>
            <Card padding={4}>
              <VStack gap={3}>
                <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
                  <Heading level={2}>{title}</Heading>
                  <VStack data-print-hide="">
                    <SegmentedControl label="Show" size="sm" value={showChart ? 'chart' : 'hide'} onChange={(v) => setShowChart(v === 'chart')}>
                      <SegmentedControlItem value="chart" label="Chart" />
                      <SegmentedControlItem value="hide" label="Hide chart" />
                    </SegmentedControl>
                  </VStack>
                </HStack>
                {showChart ? <SalesBarChart bars={bars} summary={chartSummary(title, formatRange(rs.state.from, rs.state.to, shop.locale), bars, (n) => m(n))} /> : null}
              </VStack>
            </Card>
            <ReportTable caption={ctx.caption} columns={cols(d)} rows={d.rows} rowKey={(r) => r.bucket} hasCost={hasCost(d.meta)} settingsId="sales" onVisibleCountChange={ctx.setColumnCount} />
          </>
        );
      }}
    />
  );
}

// ---------- 4.2 Payments ----------

export function PaymentsReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const { shop } = useSession();
  type D = ReportResponse<'payments'>;
  type Row = D['rows'][number];
  const cols = (d: D): ReportColumn<Row>[] => [
    {
      key: 'method',
      header: 'Method',
      render: (r) => (
        <VStack gap={0.5}>
          <Text>{r.bucket ? `${bucketLabel(r.bucket, rs.state.groupBy, shop.locale)} · ${r.methodLabel}` : r.methodLabel}</Text>
          {r.method === 'CASH' && (r.roundingMinor || r.changeGivenMinor) ? (
            <Text type="supporting" color="secondary">{`Cash rounding ${r.roundingMinor && r.roundingMinor > 0 ? '+' : ''}${m(r.roundingMinor ?? 0)} · Change given ${m(r.changeGivenMinor ?? 0)}`}</Text>
          ) : null}
        </VStack>
      ),
    },
    { key: 'sales', header: u('Sales payments'), numeric: true, render: (r) => m(r.salesMinor), total: m(d.totals.salesMinor) },
    { key: 'deposits', header: u('Deposits taken'), numeric: true, render: (r) => m(r.depositsMinor), total: m(d.totals.depositsMinor) },
    { key: 'refunded', header: u('Refunded'), numeric: true, render: (r) => m(r.refundedMinor), total: m(d.totals.refundedMinor) },
    { key: 'returned', header: u('Deposits returned'), numeric: true, render: (r) => m(r.depositsReturnedMinor), total: m(d.totals.depositsReturnedMinor) },
    { key: 'net', header: u('Net'), numeric: true, render: (r) => m(r.netMinor), total: m(d.totals.netMinor) },
  ];
  const byMethod = (d: D, method: string) => d.rows.filter((r) => r.method === method).reduce((s, r) => s + r.netMinor, 0);
  return (
    <ReportPage
      reportKey="payments"
      rs={rs}
      infoTip="Counted on the day the payment was taken. Deposits are money in when they're taken; a deposit used at checkout isn't counted again."
      filters={
        <>
          <MethodFilter rs={rs} />
          <RegisterFilter rs={rs} />
          <StaffFilter rs={rs} label="Taken by" />
        </>
      }
      totals={(d) => {
        const otherCount = new Set(d.rows.filter((r) => r.method === 'OTHER').map((r) => r.otherMethodId)).size;
        return [
          { label: 'Net taken', value: m(d.totals.netMinor) },
          { label: 'Cash net', value: m(byMethod(d, 'CASH')) },
          { label: 'Card net', value: m(byMethod(d, 'CARD')) },
          { label: 'Other net', value: m(byMethod(d, 'OTHER')), note: plural(otherCount, 'method') },
          { label: 'Refunded', value: m(d.totals.refundedMinor + d.totals.depositsReturnedMinor) },
        ];
      }}
      isEmpty={(d) => d.totals.count === 0}
      empty={{ title: 'No payments in this period', description: 'Payments, deposits and refunds show here.', noResultsTitle: 'No payments match these filters' }}
      body={(d, ctx) => (
        <>
          <ReportTable caption={ctx.caption} columns={cols(d)} rows={d.rows} rowKey={(r, i) => `${r.bucket ?? ''}:${r.method}:${r.otherMethodId ?? ''}:${i}`} hasCost={false} onVisibleCountChange={ctx.setColumnCount} />
          <List density="compact">
            <ListItem label={`Deposits applied to invoices in this period: ${m(d.memo.depositsAppliedMinor)} (already counted when they were taken)`} />
            <ListItem label={<>Owed at the end of the period: see <Link href="/reports/owed">Money owed</Link></>} />
            <ListItem label="Payments on voided invoices aren't counted: the void gave the money back." />
          </List>
        </>
      )}
    />
  );
}

// ---------- 4.3 Tax ----------

export function TaxReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const { shop } = useSession();
  type D = ReportResponse<'tax'>;
  type Row = D['rows'][number];
  // Screens §4.3: snapshot name + rate ("VAT 20%", "NY combined 8.875%"), so same-name rates can be told apart (BUG-S6-05).
  const rateLabel = (r: Row) => {
    if (r.kind === 'EXEMPT') return 'Exempt';
    const pct = formatRate(r.rateMilliPct, shop.locale);
    return r.rateName.includes(pct) ? r.rateName : `${r.rateName} ${pct}`;
  };
  const cols = (d: D): ReportColumn<Row>[] => [
    {
      key: 'rate',
      header: 'Rate',
      render: (r) => (
        <VStack gap={0.5}>
          <Text>{r.bucket ? `${bucketLabel(r.bucket, rs.state.groupBy, shop.locale)} · ${rateLabel(r)}` : rateLabel(r)}</Text>
          <Text type="supporting" color="secondary">
            {`${r.taxClass === 'SERVICES' ? 'Services' : r.taxClass === 'EXEMPT' ? 'Exempt' : 'Goods'}${r.isCurrentRate === false ? ' (no longer used)' : ''}`}
          </Text>
        </VStack>
      ),
    },
    { key: 'net', header: u('Taxable net'), numeric: true, render: (r) => m(r.taxableNetMinor), total: m(d.totals.netMinor) },
    { key: 'tax', header: u('Tax'), numeric: true, render: (r) => (r.kind === 'EXEMPT' ? '—' : m(r.taxMinor)), total: m(d.totals.taxMinor) },
  ];
  const groupTotals = (d: D, g: string) => d.groups.find((x) => x.group === g);
  return (
    <ReportPage
      reportKey="tax"
      rs={rs}
      infoTip="Invoice basis: tax counts when the invoice is issued, not when it's paid. Credit notes reduce the tax on the day they're issued."
      totals={(d) => {
        const taxed = d.rows.filter((r) => r.kind === 'TAXED').reduce((s, r) => s + r.taxableNetMinor, 0);
        const zero = d.rows.filter((r) => r.kind === 'ZERO').reduce((s, r) => s + r.taxableNetMinor, 0);
        const exempt = d.rows.filter((r) => r.kind === 'EXEMPT').reduce((s, r) => s + r.taxableNetMinor, 0);
        if (d.meta.country === 'GB')
          return [
            { label: 'Net sales excl. VAT', value: m(d.totals.netMinor) },
            { label: 'Output VAT', value: m(d.totals.taxMinor) },
            { label: 'Zero-rated net', value: m(zero) },
            { label: 'Exempt net', value: m(exempt) },
          ];
        if (d.meta.country === 'PK') {
          const g = groupTotals(d, 'GOODS');
          const s = groupTotals(d, 'SERVICES');
          return [
            { label: 'Goods net', value: m(g?.netMinor ?? 0) },
            { label: 'GST', value: m(g?.taxMinor ?? 0) },
            { label: 'Services net', value: m(s?.netMinor ?? 0) },
            { label: 'Services tax', value: m(s?.taxMinor ?? 0) },
          ];
        }
        return [
          { label: 'Taxable net', value: m(taxed) },
          { label: 'Tax', value: m(d.totals.taxMinor) },
          { label: 'Not taxed (net)', value: m(zero + exempt) },
          { label: 'Total net', value: m(d.totals.netMinor) },
        ];
      }}
      notices={(d) => (d.meta.country === 'GB' ? <Banner status="info" title={d.note ?? UK_TAX_SUMMARY_NOTE} /> : null)}
      isEmpty={(d) => d.rows.length === 0}
      empty={{ title: 'No tax in this period', description: 'Tax shows here once you issue an invoice.' }}
      body={(d, ctx) => {
        const footer = (
          <Text type="supporting" color="secondary">
            {`Matches the tax on ${plural(d.totals.invoiceCount, 'invoice')} and ${plural(d.totals.creditNoteCount, 'credit note')} in this period.`}
          </Text>
        );
        if (d.meta.country !== 'PK') {
          return (
            <>
              <ReportTable caption={ctx.caption} columns={cols(d)} rows={d.rows} rowKey={(r, i) => `${r.bucket ?? ''}:${r.rateName}:${i}`} hasCost={false} onVisibleCountChange={ctx.setColumnCount} />
              {footer}
            </>
          );
        }
        return (
          <>
            {d.groups.map((g) => (
              <VStack key={g.group} gap={2}>
                <Heading level={2}>{g.label}</Heading>
                <ReportTable
                  caption={`${ctx.caption}, ${g.label}`}
                  columns={cols({ ...d, totals: { ...d.totals, netMinor: g.netMinor, taxMinor: g.taxMinor } })}
                  rows={d.rows.filter((r) => r.group === g.group)}
                  rowKey={(r, i) => `${r.rateName}:${i}`}
                  hasCost={false}
                  totalsLabel={`Subtotal ${g.label}`}
                />
              </VStack>
            ))}
            <ReportTotalsLine label="Total" items={[['Taxable net', m(d.totals.netMinor)], ['Tax', m(d.totals.taxMinor)]]} />
            {footer}
          </>
        );
      }}
    />
  );
}

function ReportTotalsLine({ label, items }: { label: string; items: [string, string][] }) {
  return (
    <HStack gap={4} wrap="wrap">
      <Text weight="semibold">{label}</Text>
      {items.map(([k, v]) => (
        <Text key={k} hasTabularNumbers>{`${k} ${v}`}</Text>
      ))}
    </HStack>
  );
}

// ---------- 4.4 Sales by item ----------

export function ItemsReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const can = useCan();
  type D = ReportResponse<'items'>;
  type Row = D['rows'][number];
  const byCategory = rs.state.filters.by === 'category';
  const cols = (d: D): ReportColumn<Row>[] => [
    {
      key: 'item',
      header: byCategory ? 'Category' : 'Item',
      render: (r) => (
        <VStack gap={0.5}>
          {r.productId ? <Link href={`/inventory/products/${encodeURIComponent(r.productId)}`}>{r.name}</Link> : <Text>{r.name}</Text>}
          {!byCategory ? <Text type="supporting" color="secondary">{[r.kind ? r.kind.charAt(0) + r.kind.slice(1).toLowerCase() : null, r.categoryName].filter(Boolean).join(' · ')}</Text> : null}
        </VStack>
      ),
    },
    { key: 'sold', header: 'Sold', numeric: true, render: (r) => r.quantitySold, total: d.totals.quantitySold },
    { key: 'refunded', header: 'Refunded', numeric: true, render: (r) => r.quantityRefunded, total: d.totals.quantityRefunded },
    { key: 'net', header: u('Net sales'), numeric: true, render: (r) => m(r.netSalesMinor), total: m(d.totals.netSalesMinor) },
    { key: 'cogs', header: u('COGS'), numeric: true, cost: true, render: (r) => m(r.cogsMinor), total: m(d.totals.cogsMinor) },
    { key: 'profit', header: u('Gross profit'), numeric: true, cost: true, render: (r) => m(r.grossProfitMinor), total: m(d.totals.grossProfitMinor) },
    {
      key: 'margin',
      header: 'Margin (%)',
      numeric: true,
      cost: true,
      render: (r) => (r.marginBp === null ? <HStack gap={1} vAlign="center">—<InfoTip label="No cost recorded" content="No cost recorded" size="sm" /></HStack> : bp(r.marginBp)),
      total: bp(d.totals.marginBp),
    },
  ];
  return (
    <ReportPage
      reportKey="items"
      rs={rs}
      infoTip="Cost of goods = cost of items sold minus cost of items returned to stock. Labour has no cost. Parts fitted in a device and refunded without restock stay a cost."
      filters={
        <>
          <ParamSegments rs={rs} param="by" label="View" options={[{ value: 'item', label: 'By item' }, { value: 'category', label: 'By category' }]} />
          <CategoryFilter rs={rs} />
          <ParamSegments rs={rs} param="channel" label="Line kind" options={LINE_KIND} />
          <StaffFilter rs={rs} label="Salesperson" />
          <ParamSelectorCustom
            label="Sort"
            value={rs.state.filters.sort ?? 'net'}
            onChange={(v) => rs.update(withFilter(rs.state, 'sort', v === 'net' ? null : v))}
            options={[{ value: 'net', label: 'Net sales' }, { value: 'quantity', label: 'Quantity' }, ...(can('inventory.view_cost') ? [{ value: 'profit', label: 'Gross profit' }] : [])]}
          />
        </>
      }
      totals={(d) => [
        { label: 'Net sales', value: m(d.totals.netSalesMinor) },
        { label: 'Items sold', value: d.totals.quantitySold.toLocaleString() },
        ...(hasCost(d.meta)
          ? [
              { label: 'Gross profit', value: m(d.totals.grossProfitMinor) },
              { label: 'Margin on lines with a known cost', value: bp(d.totals.marginBp) },
              ...(d.warrantyCostMinor ? [{ label: 'Warranty cost', value: m(d.warrantyCostMinor) }] : []),
            ]
          : []),
      ]}
      notices={(d) => (
        <>
          {d.costUnknown && d.costUnknown.lines > 0 ? (
            <Banner status="warning" title={`Cost unknown for ${plural(d.costUnknown.lines, 'line')} (${m(d.costUnknown.netMinor)} net). They're left out of gross profit and margin.`} endContent={<Link href="/inventory/products?cost=missing">Products without a cost</Link>} />
          ) : null}
          {d.meta.truncated ? <Banner status="info" title={`Showing the top ${d.rows.length.toLocaleString()} of ${d.meta.rowCount.toLocaleString()} items by net sales. Export CSV for all rows.`} /> : null}
        </>
      )}
      isEmpty={(d) => d.rows.length === 0}
      empty={{ title: 'No sales in this period', description: 'Sales show here once you complete a sale.', noResultsTitle: 'No sales match these filters' }}
      body={(d, ctx) => <ReportTable caption={ctx.caption} columns={cols(d)} rows={d.rows} rowKey={(r) => r.key} hasCost={hasCost(d.meta)} settingsId="items" onVisibleCountChange={ctx.setColumnCount} />}
    />
  );
}

// ---------- 4.5 Staff sales ----------

export function StaffReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  type D = ReportResponse<'staff'>;
  type Row = D['rows'][number];
  const cols = (d: D): ReportColumn<Row>[] => [
    { key: 'person', header: 'Person', render: (r) => reportPersonLabel(r.person) },
    { key: 'invoices', header: 'Invoices', numeric: true, render: (r) => r.invoices, total: d.totals.invoices },
    { key: 'net', header: u('Net sales'), numeric: true, render: (r) => m(r.netSalesMinor), total: m(d.totals.netSalesMinor) },
    { key: 'discounts', header: u('Discounts'), numeric: true, render: (r) => m(r.discountsMinor), total: m(d.totals.discountsMinor) },
    { key: 'discountPct', header: 'Discount (%)', numeric: true, render: (r) => formatBp(r.discountBp), total: formatBp(d.totals.discountBp) },
    { key: 'refunds', header: 'Refunds', numeric: true, render: (r) => `${r.refundsCount} · ${m(r.refundsMinor)}`, total: `${d.totals.refundsCount} · ${m(d.totals.refundsMinor)}` },
    { key: 'voids', header: 'Voids', numeric: true, render: (r) => `${r.voidsCount} · ${m(r.voidsMinor)}`, total: `${d.totals.voidsCount} · ${m(d.totals.voidsMinor)}` },
    { key: 'payments', header: 'Payments taken', numeric: true, optional: true, render: (r) => `${r.paymentsCount} · ${m(r.paymentsMinor)}`, total: `${d.totals.paymentsCount} · ${m(d.totals.paymentsMinor)}` },
  ];
  return (
    <ReportPage
      reportKey="staff"
      rs={rs}
      infoTip="Line discounts set on a ticket before checkout count for the person who checked out (that's what the invoice stores)."
      filters={<StaffFilter rs={rs} label="Salesperson" />}
      totals={(d) => [
        { label: 'Net sales', value: m(d.totals.netSalesMinor) },
        { label: 'Discounts given', value: m(d.totals.discountsMinor), note: `${formatBp(d.totals.discountBp)} of gross` },
        { label: 'Refunds issued', value: m(d.totals.refundsMinor) },
        { label: 'Voids', value: m(d.totals.voidsMinor) },
      ]}
      isEmpty={(d) => d.rows.length === 0}
      empty={{ title: 'No sales in this period', description: 'Sales show here once you complete a sale.', noResultsTitle: 'No sales match these filters' }}
      body={(d, ctx) => (
        <ReportTable caption={ctx.caption} columns={cols(d)} rows={[...d.rows].sort((a, b) => b.netSalesMinor - a.netSalesMinor)} rowKey={(r) => r.person.userId} hasCost={false} settingsId="staff" onVisibleCountChange={ctx.setColumnCount} />
      )}
    />
  );
}

// ---------- 4.6 Refunds and voids ----------

const REASON_LABELS: Record<string, string> = { ...REFUND_REASON_LABELS, ...VOID_REASON_LABELS, ...CANCEL_REASON_LABELS };

export function RefundsReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const { shop } = useSession();
  const [cursors, setCursors] = useState<string[]>([]);
  type D = ReportResponse<'refunds'>;
  type Row = D['rows'][number];
  const cols: ReportColumn<Row>[] = [
    { key: 'date', header: 'Date', render: (r) => formatLocalDate(r.businessDate, shop.locale) },
    {
      key: 'document',
      header: 'Document',
      render: (r) => (
        <HStack gap={2} vAlign="center">
          {r.type === 'void' && r.invoiceId ? (
            <Link href={`/sales/invoices/${encodeURIComponent(r.invoiceId)}`}>{r.invoiceNumberDisplay ?? r.documentLabel}</Link>
          ) : r.type === 'refund' ? (
            <Link href={`/sales/credit-notes/${encodeURIComponent(r.id)}`}>{r.documentLabel}</Link>
          ) : (
            <Text>{r.documentLabel}</Text>
          )}
          {r.type === 'void' ? <Badge variant="error" label="Void" /> : null}
        </HStack>
      ),
    },
    { key: 'original', header: 'Original', optional: false, render: (r) => (r.type !== 'void' && r.invoiceId ? <Link href={`/sales/invoices/${encodeURIComponent(r.invoiceId)}`}>{r.invoiceNumberDisplay ?? 'Invoice'}</Link> : '—') },
    { key: 'customer', header: 'Customer', render: (r) => r.customerName },
    {
      key: 'reason',
      header: 'Reason',
      render: (r) => (
        <VStack gap={0.5}>
          <Text>{REASON_LABELS[r.reason] ?? r.reason}</Text>
          {r.note ? (
            <Tooltip content={r.note}>
              <Text type="supporting" color="secondary" maxLines={1}>
                {r.note.slice(0, 80)}
              </Text>
            </Tooltip>
          ) : null}
        </VStack>
      ),
    },
    { key: 'amount', header: u('Amount'), numeric: true, render: (r) => m(-Math.abs(r.amountMinor)) },
    { key: 'out', header: 'Money out', render: (r) => r.moneyOut.map((o) => `${o.methodLabel} ${m(o.amountMinor)}`).join(' · ') || '—' },
    { key: 'restocked', header: 'Restocked', numeric: true, render: (r) => r.restockedUnits },
    { key: 'by', header: 'By', render: (r) => reportPersonLabel(r.user, '—') },
  ];
  const typeTotal = (d: D, t: string) => d.totals.byType.find((x) => x.type === t) ?? { count: 0, amountMinor: 0 };
  const page = cursors.length + 1;
  return (
    <ReportPage
      reportKey="refunds"
      rs={rs}
      filters={
        <>
          <ParamSegments
            rs={rs}
            param="type"
            label="Type"
            options={[
              { value: 'all', label: 'All' },
              { value: 'refund', label: 'Refunds' },
              { value: 'deposit_refund', label: 'Deposit refunds' },
              { value: 'void', label: 'Voids' },
            ]}
          />
          <StaffFilter rs={rs} label="Staff" />
          <ParamSelector rs={rs} param="reason" label="Reason" allLabel="Any reason" options={Object.entries({ ...REFUND_REASON_LABELS, ...VOID_REASON_LABELS }).map(([value, label]) => ({ value, label }))} />
        </>
      }
      totals={(d) => [
        { label: 'Refunds', value: `${typeTotal(d, 'refund').count} · ${m(typeTotal(d, 'refund').amountMinor)}` },
        { label: 'Deposit refunds', value: `${typeTotal(d, 'deposit_refund').count} · ${m(typeTotal(d, 'deposit_refund').amountMinor)}` },
        { label: 'Voids', value: `${typeTotal(d, 'void').count} · ${m(typeTotal(d, 'void').amountMinor)}` },
      ]}
      totalsNote={(d) =>
        d.totals.byReason.length ? (
          <Text type="supporting" color="secondary">{`By reason: ${d.totals.byReason.map((r) => `${REASON_LABELS[r.reason] ?? r.reason} ${r.count}`).join(' · ')}`}</Text>
        ) : null
      }
      isEmpty={(d) => d.totals.count === 0}
      empty={{ title: 'No refunds or voids in this period', description: "That's good news.", noResultsTitle: 'No refunds or voids match these filters' }}
      body={(d, ctx) => (
        <>
          <ReportTable caption={ctx.caption} columns={cols} rows={d.rows} rowKey={(r) => `${r.type}:${r.id}`} hasCost={false} showTotals={false} onVisibleCountChange={ctx.setColumnCount} />
          {d.meta.rowCount > d.rows.length ? (
            <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
              <Text type="supporting" color="secondary">{`Page ${page} · ${d.rows.length} of ${d.meta.rowCount.toLocaleString()}`}</Text>
              <HStack data-print-hide="">
                <Pagination
                  page={page}
                  hasMore={!!d.nextCursor}
                  onChange={(p) => {
                    if (p > page && d.nextCursor) {
                      setCursors([...cursors, rs.state.filters.cursor ?? '']);
                      rs.update(withFilter(rs.state, 'cursor', d.nextCursor));
                    } else if (p < page) {
                      const prev = cursors[cursors.length - 1] ?? '';
                      setCursors(cursors.slice(0, -1));
                      rs.update(withFilter(rs.state, 'cursor', prev || null));
                    }
                  }}
                  label="Refunds and voids pages"
                />
              </HStack>
              <Text type="supporting" data-print-only="">{`Showing ${d.rows.length} of ${d.meta.rowCount.toLocaleString()} rows. Export CSV for all rows.`}</Text>
            </HStack>
          ) : null}
        </>
      )}
    />
  );
}

// ---------- 4.7 Money owed ----------

export function OwedReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const { shop } = useSession();
  const [q, setQ] = useState(rs.state.filters.q ?? '');
  type D = ReportResponse<'owed'>;
  type Row = D['rows'][number];
  const cols = (d: D): ReportColumn<Row>[] => [
    { key: 'invoice', header: 'Invoice', render: (r) => <Link href={`/sales/invoices/${encodeURIComponent(r.invoiceId)}`}>{r.numberDisplay}</Link> },
    { key: 'issued', header: 'Issued', render: (r) => formatLocalDate(r.issueDate, shop.locale) },
    { key: 'customer', header: 'Customer', render: (r) => (r.customerId ? <Link href={`/customers/${encodeURIComponent(r.customerId)}`}>{r.customerName}</Link> : r.customerName) },
    { key: 'total', header: u('Total'), numeric: true, render: (r) => m(r.totalMinor), total: m(d.totals.totalMinor) },
    { key: 'paid', header: u('Paid'), numeric: true, render: (r) => m(r.paidMinor), total: m(d.totals.paidMinor) },
    { key: 'balance', header: u('Balance due'), numeric: true, render: (r) => m(r.balanceDueMinor), total: m(d.totals.balanceDueMinor) },
    { key: 'days', header: 'Days', numeric: true, render: (r) => plural(r.daysOutstanding, 'day') },
    { key: 'reason', header: 'Reason', render: (r) => (r.unpaidReason ? (UNPAID_REASON_LABELS as Record<string, string>)[r.unpaidReason] ?? r.unpaidReason : '—') },
    {
      key: 'action',
      header: 'Action',
      render: (r) => <WriteButton label="Take payment" size="sm" variant="secondary" href={`/sales/invoices/${encodeURIComponent(r.invoiceId)}?pay=1`} />,
    },
  ];
  const bucket = (d: D, b: string) => d.buckets.find((x) => x.bucket === b) ?? { count: 0, balanceDueMinor: 0 };
  return (
    <ReportPage
      reportKey="owed"
      rs={rs}
      headerExtra={<RefreshButton />}
      filters={
        <>
          <TextInput
            type="search"
            label="Search customer or invoice"
            value={q}
            onChange={setQ}
            onKeyDown={(e) => {
              if (e.key === 'Enter') rs.update(withFilter(rs.state, 'q', q.trim() || null));
            }}
            onBlur={() => q.trim() !== (rs.state.filters.q ?? '') && rs.update(withFilter(rs.state, 'q', q.trim() || null))}
            width={280}
          />
          <ParamSegments
            rs={rs}
            param="age"
            label="Age"
            options={[{ value: 'all', label: 'All' }, ...(['0_30', '31_60', '61_90', 'over_90'] as const).map((b) => ({ value: b, label: b === 'over_90' ? 'Over 90 days' : OWED_AGE_BUCKET_LABELS[b].replace(' days', '') }))]}
          />
        </>
      }
      totals={(d) => [
        { label: 'Owed', value: m(d.totals.balanceDueMinor), note: plural(d.totals.count, 'invoice') },
        ...(['0_30', '31_60', '61_90', 'over_90'] as const).map((b) => ({
          label: OWED_AGE_BUCKET_LABELS[b],
          value: m(bucket(d, b).balanceDueMinor),
          note:
            b === 'over_90' && bucket(d, b).count > 0 ? (
              <HStack gap={1} vAlign="center">
                <Icon icon={ExclamationTriangleIcon} size="xsm" color="warning" />
                {`${plural(bucket(d, b).count, 'invoice')} over 90 days`}
              </HStack>
            ) : (
              plural(bucket(d, b).count, 'invoice')
            ),
        })),
      ]}
      isEmpty={(d) => d.rows.length === 0}
      empty={{ title: 'Nobody owes you money', description: 'Invoices with a balance due show here.', noResultsTitle: rs.state.filters.q ? `No invoices match “${rs.state.filters.q}”` : 'No invoices match these filters', firstUseAction: null }}
      body={(d, ctx) => <ReportTable caption={ctx.caption} columns={cols(d)} rows={d.rows} rowKey={(r) => r.invoiceId} hasCost={false} onVisibleCountChange={ctx.setColumnCount} />}
    />
  );
}

function RefreshButton() {
  const qc = useQueryClient();
  const { shop } = useSession();
  return <Button label="Refresh" variant="ghost" icon={<Icon icon={ArrowPathIcon} size="sm" />} onClick={() => void qc.invalidateQueries({ queryKey: reportKeys.all(shop.id) })} />;
}

// ---------- 4.8 Tickets and turnaround ----------

export function TicketsReport({ rs }: { rs: ReportState }) {
  const { shop } = useSession();
  type D = ReportResponse<'tickets'>;
  type Row = D['rows'][number];
  const cols = (d: D): ReportColumn<Row>[] => [
    { key: 'bucket', header: 'Period', render: (r) => bucketLabel(r.bucket, rs.state.groupBy, shop.locale) },
    { key: 'in', header: 'Checked in', numeric: true, render: (r) => r.checkedIn, total: d.totals.checkedIn },
    { key: 'done', header: 'Completed', numeric: true, render: (r) => r.completed, total: d.totals.completed },
    { key: 'collected', header: 'Collected', numeric: true, render: (r) => r.collected, total: d.totals.collected },
    { key: 'cancelled', header: 'Cancelled', numeric: true, render: (r) => r.cancelled, total: d.totals.cancelled },
    { key: 'warranty', header: 'Warranty', numeric: true, render: (r) => r.warranty, total: d.totals.warranty },
  ];
  const slowest = (d: D) => (d.timeInStatus ?? []).reduce<string | null>((best, r) => (r.medianHours !== null && (best === null || r.medianHours > ((d.timeInStatus ?? []).find((x) => x.statusId === best)?.medianHours ?? -1)) ? r.statusId : best), null);
  return (
    <ReportPage
      reportKey="tickets"
      rs={rs}
      infoTip="Reopening a ticket doesn't reset when it was first ready."
      filters={
        <>
          <StaffFilter rs={rs} param="technicianUserId" label="Technician" />
          <ParamSelector rs={rs} param="deviceType" label="Device type" allLabel="All devices" options={Object.entries(DEVICE_TYPE_LABELS).map(([value, label]) => ({ value, label }))} />
        </>
      }
      totals={(d) => [
        { label: 'Checked in', value: d.totals.checkedIn },
        { label: 'Completed', value: d.totals.completed },
        { label: 'Collected', value: d.totals.collected },
        { label: 'Cancelled', value: d.totals.cancelled },
        { label: 'Median turnaround', value: formatTurnaround(d.turnaround.medianHours), note: d.turnaround.p90Hours !== null ? `90 % within ${formatTurnaround(d.turnaround.p90Hours)}` : undefined },
        { label: 'Waiting for pickup', value: formatTurnaround(d.waitingForPickup.medianHours), note: `Time to pay: median ${formatTurnaround(d.timeToPay.medianHours)}` },
      ]}
      isEmpty={(d) => d.totals.checkedIn + d.totals.completed + d.totals.collected + d.totals.cancelled === 0 && d.openNow.length === 0}
      empty={{ title: 'No tickets in this period', description: 'Check in a device to start tracking repairs.', noResultsTitle: 'No tickets match these filters' }}
      body={(d, ctx) => (
        <>
          <VStack gap={2} as="section" aria-labelledby="r-counts">
            <Heading level={2} id="r-counts">
              Counts by {rs.state.groupBy ?? 'day'}
            </Heading>
            <Grid columns={{ minWidth: 560, max: 2 }} gap={4}>
              <ReportTable caption={ctx.caption} columns={cols(d)} rows={d.rows} rowKey={(r) => r.bucket} hasCost={false} onVisibleCountChange={ctx.setColumnCount} />
              <ReportTable
                caption="Cancelled by reason"
                columns={[
                  { key: 'reason', header: 'Cancelled by reason', render: (r: D['cancelledByReason'][number]) => (r.reason ? CANCEL_REASON_LABELS[r.reason] : 'No reason') },
                  { key: 'count', header: 'Tickets', numeric: true, render: (r) => r.count, total: d.cancelledByReason.reduce((s, r) => s + r.count, 0) },
                ]}
                rows={d.cancelledByReason}
                rowKey={(r, i) => `${r.reason}:${i}`}
                hasCost={false}
              />
            </Grid>
          </VStack>
          <Grid columns={{ minWidth: 420, max: 2 }} gap={4}>
            <VStack gap={2} as="section" aria-labelledby="r-device">
              <Heading level={2} id="r-device">
                By device type
              </Heading>
              <ReportTable
                caption="By device type"
                showTotals={false}
                columns={[
                  { key: 'type', header: 'Device type', render: (r: D['byDeviceType'][number]) => DEVICE_TYPE_LABELS[r.deviceType] ?? r.deviceType },
                  { key: 'done', header: 'Completed', numeric: true, render: (r) => r.completed },
                  { key: 'median', header: 'Median turnaround', numeric: true, render: (r) => formatTurnaround(r.medianHours) },
                ]}
                rows={d.byDeviceType}
                rowKey={(r) => r.deviceType}
                hasCost={false}
              />
            </VStack>
            <VStack gap={2} as="section" aria-labelledby="r-brand">
              <Heading level={2} id="r-brand">
                By brand
              </Heading>
              <ReportTable
                caption="By brand"
                showTotals={false}
                columns={[
                  { key: 'brand', header: 'Brand', render: (r: D['byBrand'][number]) => r.brand },
                  { key: 'done', header: 'Completed', numeric: true, render: (r) => r.completed },
                  { key: 'median', header: 'Median turnaround', numeric: true, render: (r) => formatTurnaround(r.medianHours) },
                ]}
                rows={d.byBrand}
                rowKey={(r) => r.brand}
                hasCost={false}
              />
            </VStack>
          </Grid>
          <VStack gap={2} as="section" aria-labelledby="r-open">
            <Heading level={2} id="r-open">
              Open now
            </Heading>
            <Text type="supporting" color="secondary">
              Not limited to the period
            </Text>
            {d.openNow.length === 0 ? (
              <Text color="secondary">No open tickets.</Text>
            ) : (
              <ReportTable
                caption="Open now"
                showTotals={false}
                columns={[
                  { key: 'status', header: 'Status', render: (r: D['openNow'][number]) => <Link href={`/tickets?view=open&status=${encodeURIComponent(r.statusId)}`}>{r.name}</Link> },
                  { key: 'count', header: 'Tickets', numeric: true, render: (r) => r.count },
                  {
                    key: 'oldest',
                    header: 'Oldest',
                    render: (r) =>
                      r.oldest ? (
                        <HStack gap={1} vAlign="center" wrap="wrap">
                          <Link href={`/tickets/${encodeURIComponent(r.oldest.ticketId)}`}>{r.oldest.numberLabel}</Link>
                          <Text type="supporting" color="secondary">{`in this status for ${plural(Math.max(0, Math.floor((Date.now() - Date.parse(r.oldest.since)) / 86_400_000)), 'day')}`}</Text>
                        </HStack>
                      ) : (
                        '—'
                      ),
                  },
                ]}
                rows={d.openNow}
                rowKey={(r) => r.statusId}
                hasCost={false}
              />
            )}
          </VStack>
          {d.timeInStatus && d.timeInStatus.length ? (
            <VStack gap={2} as="section" aria-labelledby="r-tis">
              <Heading level={2} id="r-tis">
                Time in status
              </Heading>
              <Text type="supporting" color="secondary">
                From status changes that left a status in the period.
              </Text>
              <ReportTable
                caption="Time in status"
                showTotals={false}
                columns={[
                  {
                    key: 'status',
                    header: 'Status',
                    render: (r: NonNullable<D['timeInStatus']>[number]) => (
                      <HStack gap={2} vAlign="center">
                        <Text>{r.name}</Text>
                        {slowest(d) === r.statusId ? <Badge variant="warning" label="Slowest" icon={<Icon icon={ExclamationTriangleIcon} size="xsm" />} /> : null}
                      </HStack>
                    ),
                  },
                  { key: 'median', header: 'Median time spent', numeric: true, render: (r) => formatTurnaround(r.medianHours) },
                  { key: 'n', header: 'Changes counted', numeric: true, render: (r) => r.transitions },
                ]}
                rows={d.timeInStatus}
                rowKey={(r) => r.statusId}
                hasCost={false}
              />
            </VStack>
          ) : null}
        </>
      )}
    />
  );
}

// ---------- 4.9 Technicians ----------

export function TechniciansReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  type D = ReportResponse<'technicians'>;
  type Row = D['rows'][number];
  const link = (r: Row) => `/reports/tickets?preset=${rs.state.preset}&from=${rs.state.from}&to=${rs.state.to}${r.person ? `&technicianUserId=${encodeURIComponent(r.person.userId)}` : ''}`;
  const cols = (d: D): ReportColumn<Row>[] => [
    { key: 'tech', header: 'Technician', render: (r) => (r.unassigned || !r.person ? 'Unassigned' : <Link href={link(r)}>{reportPersonLabel(r.person)}</Link>) },
    { key: 'done', header: 'Completed', numeric: true, render: (r) => r.completed, total: d.totals.completed },
    { key: 'median', header: 'Median turnaround', numeric: true, render: (r) => formatTurnaround(r.medianTurnaroundHours), total: formatTurnaround(d.totals.medianTurnaroundHours) },
    { key: 'revenue', header: u('Repair revenue'), numeric: true, render: (r) => m(r.repairRevenueMinor), total: m(d.totals.repairRevenueMinor) },
    { key: 'parts', header: u('Parts cost'), numeric: true, cost: true, optional: true, render: (r) => m(r.partsCostMinor), total: m(d.totals.partsCostMinor) },
    { key: 'profit', header: u('Gross profit'), numeric: true, cost: true, render: (r) => m(r.grossProfitMinor), total: m(d.totals.grossProfitMinor) },
    { key: 'warranty', header: 'Warranty returns', numeric: true, render: (r) => `${r.warrantyReturns} · ${formatBp(r.warrantyRateBp)}`, total: `${d.totals.warrantyReturns} · ${formatBp(d.totals.warrantyRateBp)}` },
    { key: 'wcost', header: u('Warranty cost'), numeric: true, cost: true, optional: true, render: (r) => m(r.warrantyCostMinor), total: m(d.totals.warrantyCostMinor) },
    {
      key: 'open',
      header: 'Open now',
      numeric: true,
      render: (r) => (
        <HStack gap={1} vAlign="center">
          {String(r.openNow)}
          {r.overdue > 0 ? (
            <>
              {' · '}
              <Icon icon={ExclamationTriangleIcon} size="xsm" color="warning" />
              {`${r.overdue} overdue`}
            </>
          ) : null}
        </HStack>
      ),
      total: d.totals.openNow,
    },
  ];
  return (
    <ReportPage
      reportKey="technicians"
      rs={rs}
      infoTip="Warranty return rate is approximate: it compares returns and repairs in the same period."
      filters={<StaffFilter rs={rs} param="technicianUserId" label="Technician" />}
      totals={(d) => [
        { label: 'Completed', value: d.totals.completed },
        { label: 'Median turnaround', value: formatTurnaround(d.totals.medianTurnaroundHours) },
        { label: 'Repair revenue', value: m(d.totals.repairRevenueMinor) },
        ...(hasCost(d.meta) ? [{ label: 'Gross profit', value: m(d.totals.grossProfitMinor) }] : []),
        { label: 'Warranty returns', value: `${d.totals.warrantyReturns} · ${formatBp(d.totals.warrantyRateBp)}` },
      ]}
      isEmpty={(d) => d.rows.length === 0}
      empty={{ title: 'No completed repairs in this period', description: 'Technicians show here when they finish a repair.', noResultsTitle: 'No completed repairs in this period' }}
      body={(d, ctx) => (
        <ReportTable
          caption={ctx.caption}
          columns={cols(d)}
          rows={[...d.rows].sort((a, b) => Number(a.unassigned) - Number(b.unassigned) || b.completed - a.completed)}
          rowKey={(r) => r.person?.userId ?? 'unassigned'}
          hasCost={hasCost(d.meta)}
          settingsId="technicians"
          onVisibleCountChange={ctx.setColumnCount}
        />
      )}
    />
  );
}

// ---------- 4.10 Inventory value ----------

export function InventoryValueReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const { shop } = useSession();
  const can = useCan();
  type D = ReportResponse<'inventory-value'>;
  type Row = D['rows'][number];
  const pastDate = !!rs.state.filters.asOf;
  const cols: ReportColumn<Row>[] = [
    {
      key: 'product',
      header: 'Product',
      render: (r) => (
        <VStack gap={0.5}>
          <HStack gap={2} vAlign="center">
            <Link href={`/inventory/products/${encodeURIComponent(r.productId)}`}>{r.name}</Link>
            {r.archived ? <Badge variant="neutral" label="Archived" /> : null}
          </HStack>
          {r.sku ? <Text type="supporting" color="secondary">{r.sku}</Text> : null}
        </VStack>
      ),
    },
    { key: 'onHand', header: 'On hand', numeric: true, render: (r) => r.onHand },
    { key: 'avg', header: u('Avg cost'), numeric: true, cost: true, optional: true, render: (r) => (r.onHand < 0 ? '—' : m(r.avgCostMinor)) },
    { key: 'cost', header: u('Value at cost'), numeric: true, cost: true, render: (r) => (r.onHand < 0 ? '—' : m(r.valueAtCostMinor)) },
    { key: 'price', header: u('Value at price'), numeric: true, render: (r) => (r.onHand < 0 ? '—' : m(r.valueAtPriceMinor)) },
    { key: 'sold', header: 'Last sold', render: (r) => (r.lastSoldAt ? formatShortDate(r.lastSoldAt, shop) : 'Never') },
  ];
  const yesterday = new Date(Date.parse(`${rs.today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return (
    <ReportPage
      reportKey="inventory-value"
      rs={rs}
      filters={
        <>
          <VStack gap={1}>
            <Text type="label" color="secondary">
              As of
            </Text>
            <SegmentedControl label="As of" size="sm" value={pastDate ? 'past' : 'now'} onChange={(v) => rs.update(withFilter(rs.state, 'asOf', v === 'past' ? yesterday : null))}>
              <SegmentedControlItem value="now" label="Now" />
              <SegmentedControlItem value="past" label="A past date" />
            </SegmentedControl>
          </VStack>
          {pastDate ? (
            <DateInputFilter value={rs.state.filters.asOf!} max={yesterday} onChange={(v) => rs.update(withFilter(rs.state, 'asOf', v))} />
          ) : null}
          <CategoryFilter rs={rs} />
          <Switch label="Include archived" value={rs.state.filters.includeArchived !== 'false'} onChange={(v) => rs.update(withFilter(rs.state, 'includeArchived', v ? null : 'false'))} />
          {!pastDate ? <Switch label="Not sold in 90 days" value={rs.state.filters.notSoldDays === '90'} onChange={(v) => rs.update(withFilter(rs.state, 'notSoldDays', v ? '90' : null))} /> : null}
        </>
      }
      definition={(d) => (d.meta.asOf && pastDate ? `From the stock ledger at the end of ${formatLocalDate(d.meta.asOf, shop.locale)}. Price is today's price.` : 'Tracked products with stock now. Value at cost uses the average cost.')}
      totals={(d) => [
        { label: 'Units', value: d.totals.units.toLocaleString() },
        ...(hasCost(d.meta) ? [{ label: 'Value at cost', value: m(d.totals.valueAtCostMinor) }] : []),
        { label: 'Value at price', value: m(d.totals.valueAtPriceMinor), note: shop.pricesIncludeTax ? 'incl. VAT' : undefined },
        { label: 'Products', value: d.totals.products.toLocaleString() },
      ]}
      notices={(d) => (
        <>
          {d.negative.length ? (
            <Banner
              status="warning"
              title={`Stock below zero for ${plural(d.negative.length, 'product')}. They add nothing to the value. Count them.`}
              endContent={can('inventory.manage') ? <Link href="/inventory/stock-take">Start a stock take</Link> : undefined}
            />
          ) : null}
          {d.costUnknown && d.costUnknown.products ? <Text type="supporting" color="secondary">{`Cost unknown for ${plural(d.costUnknown.products, 'product')}. They add nothing to value at cost.`}</Text> : null}
        </>
      )}
      isEmpty={(d) => d.rows.length === 0 && d.negative.length === 0}
      empty={{ title: 'No stock to value', description: 'Track stock on your products to see what it’s worth.', noResultsTitle: 'No products match these filters', firstUseAction: can('inventory.view') ? { label: 'Go to products', href: '/inventory/products' } : null }}
      body={(d, ctx) => (
        <>
          {d.negative.length ? (
            <Card padding={4}>
              <VStack gap={2}>
                <HStack gap={2} vAlign="center">
                  <Icon icon={ExclamationTriangleIcon} size="sm" color="warning" />
                  <Heading level={2}>Stock below zero</Heading>
                </HStack>
                <ReportTable caption="Stock below zero" columns={cols} rows={d.negative} rowKey={(r) => r.productId} hasCost={hasCost(d.meta)} showTotals={false} settingsId="inventory-value" />
              </VStack>
            </Card>
          ) : null}
          {d.byCategory.map((c) => {
            const rows = d.rows.filter((r) => (r.categoryId ?? null) === (c.categoryId ?? null));
            if (!rows.length) return null;
            return (
              <Card key={c.categoryId ?? 'none'} padding={4}>
                <Collapsible
                  defaultIsOpen
                  trigger={<Text weight="semibold">{`${c.categoryName} · ${plural(c.units, 'unit')}${hasCost(d.meta) ? ` · ${m(c.valueAtCostMinor)} at cost` : ` · ${m(c.valueAtPriceMinor)} at price`}`}</Text>}
                >
                  <ReportTable caption={`${ctx.caption}, ${c.categoryName}`} columns={cols} rows={rows} rowKey={(r) => r.productId} hasCost={hasCost(d.meta)} showTotals={false} settingsId="inventory-value" onVisibleCountChange={ctx.setColumnCount} />
                </Collapsible>
              </Card>
            );
          })}
          <ReportTotalsLine
            label="Total"
            items={[['Units', d.totals.units.toLocaleString()], ...(hasCost(d.meta) ? ([['Value at cost', m(d.totals.valueAtCostMinor)]] as [string, string][]) : []), ['Value at price', m(d.totals.valueAtPriceMinor)]]}
          />
        </>
      )}
    />
  );
}

function DateInputFilter({ value, max, onChange }: { value: string; max: string; onChange: (v: string) => void }) {
  return <DateInput label="Date" value={value as never} max={max as never} onChange={(v) => v && onChange(String(v))} width={180} />;
}

// ---------- 4.11 Low stock ----------

export function LowStockReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const can = useCan();
  const suppliers = useSupplierNames();
  type D = ReportResponse<'low-stock'>;
  type Row = D['groups'][number]['rows'][number];
  const cols: ReportColumn<Row>[] = [
    {
      key: 'product',
      header: 'Product',
      render: (r) => (
        <VStack gap={0.5}>
          <Link href={`/inventory/products/${encodeURIComponent(r.productId)}`}>{r.name}</Link>
          <Text type="supporting" color="secondary">
            {[r.sku, r.supplierSku ? `Supplier SKU ${r.supplierSku}` : null].filter(Boolean).join(' · ') || '—'}
          </Text>
        </VStack>
      ),
    },
    {
      key: 'onHand',
      header: 'On hand',
      numeric: true,
      render: (r) => (r.onHand <= 0 ? <Badge variant="warning" label={`${r.onHand} in stock`} icon={<Icon icon={ExclamationTriangleIcon} size="xsm" />} /> : r.onHand),
    },
    { key: 'rop', header: 'Reorder point', numeric: true, render: (r) => r.reorderPoint },
    { key: 'onOrder', header: 'On order', numeric: true, render: (r) => r.onOrder },
    { key: 'suggested', header: 'Suggested', numeric: true, render: (r) => r.suggestedOrder },
    { key: 'last', header: u('Last cost'), numeric: true, cost: true, optional: true, render: (r) => m(r.lastCostMinor) },
    { key: 'value', header: u('Order value'), numeric: true, cost: true, render: (r) => m(r.orderValueMinor) },
  ];
  return (
    <ReportPage
      reportKey="low-stock"
      rs={rs}
      filters={
        <>
          <ParamSelector rs={rs} param="supplierId" label="Supplier" allLabel="All suppliers" options={(suppliers.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))} hasSearch />
          <CategoryFilter rs={rs} />
        </>
      }
      totals={(d) => [
        { label: 'Products low', value: d.totals.products },
        { label: 'Suppliers', value: d.groups.filter((g) => g.supplierId).length },
        ...(hasCost(d.meta) ? [{ label: 'Order value', value: m(d.totals.orderValueMinor) }] : []),
      ]}
      isEmpty={(d) => d.totals.products === 0}
      empty={{
        title: 'Nothing is low right now',
        description: 'Products show here when stock reaches their reorder point.',
        noResultsTitle: 'Nothing low for these filters',
        firstUseAction: can('inventory.manage') ? { label: 'Set reorder points', href: '/inventory/products' } : null,
      }}
      body={(d, ctx) => (
        <>
          {d.groups.map((g) => {
            const value = g.rows.reduce((s, r) => s + (r.orderValueMinor ?? 0), 0);
            return (
              <Card key={g.supplierId ?? 'none'} padding={4}>
                <VStack gap={3} as="section" aria-labelledby={`ls-${g.supplierId ?? 'none'}`}>
                  <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
                    <VStack gap={0.5}>
                      <Heading level={2} id={`ls-${g.supplierId ?? 'none'}`}>
                        {g.supplierName ?? 'No supplier'}
                      </Heading>
                      <Text type="supporting" color="secondary">
                        {g.supplierId ? `${plural(g.rows.length, 'product')}${hasCost(d.meta) ? ` · order value ${m(value)}` : ''}` : 'Set a preferred supplier on these products to order them together.'}
                      </Text>
                    </VStack>
                    {g.supplierId && can('purchasing.manage') ? (
                      <WriteButton
                        label="Create purchase order"
                        size="sm"
                        variant="primary"
                        href={`/inventory/purchase-orders/new?supplierId=${encodeURIComponent(g.supplierId)}&from=low-stock&lines=${encodeURIComponent(g.rows.slice(0, 100).map((r) => `${r.productId}:${r.suggestedOrder}`).join(','))}`}
                      />
                    ) : null}
                  </HStack>
                  <ReportTable caption={`${ctx.caption}, ${g.supplierName ?? 'No supplier'}`} columns={cols} rows={g.rows} rowKey={(r) => r.productId} hasCost={hasCost(d.meta)} showTotals={false} settingsId="low-stock" onVisibleCountChange={ctx.setColumnCount} />
                </VStack>
              </Card>
            );
          })}
        </>
      )}
    />
  );
}

// ---------- 4.12 Registers ----------

export function RegistersReport({ rs }: { rs: ReportState }) {
  const m = useM();
  const u = useUnit();
  const money = useMoney();
  const { shop } = useSession();
  type D = ReportResponse<'registers'>;
  type Row = D['rows'][number];
  const stamp = (iso: string | null, who: { name: string; active: boolean } | null) => (iso ? `${formatDateTime(iso, shop)}${who ? ` · ${reportPersonLabel(who)}` : ''}` : '—');
  const cols = (d: D): ReportColumn<Row>[] => [
    { key: 'session', header: 'Session', render: (r) => <Link href={`/sales/register/sessions/${encodeURIComponent(r.sessionId)}`}>{`#${r.number}`}</Link> },
    { key: 'register', header: 'Register', render: (r) => r.registerName },
    { key: 'opened', header: 'Opened', render: (r) => stamp(r.openedAt, r.openedBy) },
    { key: 'closed', header: 'Closed', render: (r) => stamp(r.closedAt, r.closedBy) },
    { key: 'expected', header: u('Expected'), numeric: true, render: (r) => m(r.expectedCashMinor) },
    { key: 'counted', header: u('Counted'), numeric: true, render: (r) => m(r.countedCashMinor) },
    {
      key: 'os',
      header: u('Over / short'),
      numeric: true,
      render: (r) =>
        r.overShortMinor === null ? (
          '—'
        ) : r.beyondThreshold ? (
          <Badge variant="warning" icon={<Icon icon={r.overShortMinor < 0 ? MinusCircleIcon : PlusCircleIcon} size="xsm" />} label={overShortText(r.overShortMinor, money)} />
        ) : (
          overShortText(r.overShortMinor, money)
        ),
      total: m(d.totals.netMinor),
    },
    { key: 'opening', header: u('Opening variance'), numeric: true, optional: true, render: (r) => m(r.openingVarianceMinor) },
    { key: 'card', header: u('Card difference'), numeric: true, optional: true, render: (r) => m(r.cardTerminalDifferenceMinor) },
    {
      key: 'notes',
      header: 'Notes',
      render: (r) => (r.notesCount ? (r.closeNote ? <Tooltip content={r.closeNote}><Text>{plural(r.notesCount, 'note')}</Text></Tooltip> : plural(r.notesCount, 'note')) : '—'),
    },
  ];
  return (
    <ReportPage
      reportKey="registers"
      rs={rs}
      filters={
        <>
          <RegisterFilter rs={rs} />
          <StaffFilter rs={rs} param="closerUserId" label="Closed by" />
        </>
      }
      notices={(d) =>
        d.openSessions.map((s) => {
          const hours = Math.floor((Date.now() - Date.parse(s.openedAt)) / 3_600_000);
          return (
            <Banner
              key={s.sessionId}
              status={hours > 18 ? 'warning' : 'info'}
              title={`${s.registerName} open since ${formatDateTime(s.openedAt, shop)} · ${reportPersonLabel(s.openedBy)}${hours > 18 ? ` · Open for ${hours} h` : ''}`}
              endContent={<Link href="/sales/register">Register page</Link>}
            />
          );
        })
      }
      totals={(d) => [
        { label: 'Sessions', value: d.totals.sessions },
        { label: 'Total over', value: m(d.totals.overMinor) },
        { label: 'Total short', value: m(d.totals.shortMinor) },
        { label: 'Net', value: m(d.totals.netMinor) },
        {
          label: 'Beyond threshold',
          value: d.totals.beyondThreshold,
          note:
            d.totals.beyondThreshold > 0 ? (
              <HStack gap={1} vAlign="center">
                <Icon icon={ExclamationTriangleIcon} size="xsm" color="warning" />
                {`${plural(d.totals.beyondThreshold, 'session')} over ${money(d.thresholdMinor)}`}
              </HStack>
            ) : (
              `All within ${money(d.thresholdMinor)}`
            ),
        },
      ]}
      isEmpty={(d) => d.rows.length === 0}
      empty={{ title: 'No register closes in this period', description: 'Closed sessions and their over/short show here.', noResultsTitle: 'No sessions match these filters' }}
      body={(d, ctx) => (
        <>
          <ReportTable caption={ctx.caption} columns={cols(d)} rows={d.rows} rowKey={(r) => r.sessionId} hasCost={false} settingsId="registers" onVisibleCountChange={ctx.setColumnCount} />
          <VStack gap={2} as="section" aria-labelledby="r-closer">
            <Heading level={2} id="r-closer">
              By closer
            </Heading>
            <ReportTable
              caption="By closer"
              showTotals={false}
              columns={[
                { key: 'closer', header: 'Closer', render: (r: D['byCloser'][number]) => reportPersonLabel(r.person) },
                { key: 'sessions', header: 'Sessions', numeric: true, render: (r) => r.sessions },
                { key: 'net', header: u('Net over/short'), numeric: true, render: (r) => m(r.netMinor) },
                { key: 'beyond', header: 'Beyond threshold', numeric: true, render: (r) => r.beyondThreshold },
              ]}
              rows={d.byCloser}
              rowKey={(r) => r.person.userId}
              hasCost={false}
            />
          </VStack>
        </>
      )}
    />
  );
}

export const REPORT_COMPONENTS: Record<ReportKey, (p: { rs: ReportState }) => ReactNode> = {
  sales: SalesReport,
  payments: PaymentsReport,
  tax: TaxReport,
  items: ItemsReport,
  staff: StaffReport,
  refunds: RefundsReport,
  owed: OwedReport,
  tickets: TicketsReport,
  technicians: TechniciansReport,
  'inventory-value': InventoryValueReport,
  'low-stock': LowStockReport,
  registers: RegistersReport,
};


