/**
 * Register session reads shared by the registers, sessions and dashboard code (and exported for the sales module and
 * print-data): first names, the Z/X-report input from a session's own rows, DTO builders (full vs operator view).
 */
import {
  type CashMovementDto,
  type CashMovementKind,
  type CashMovementReason,
  type DenominationCounts,
  type MethodActivity,
  type PaymentKind,
  type PaymentMethod,
  type RegisterSessionDto,
  type RegisterSessionRef,
  SESSION_OPEN_WARNING_HOURS,
  type UserRef,
  varianceNeedsNote,
  type ZReportInput,
  type ZReportSummary,
  zReportSummary,
} from '@repairos/contracts';
import type { RegisterSession, ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { hasPermission } from '@repairos/contracts';

export const FORMER_MEMBER = 'Former member';

/** "Sara Khan" → "Sara" (G23: receipts and lists show the first name). */
export function firstName(name: string | null | undefined): string {
  const n = (name ?? '').trim();
  if (!n) return FORMER_MEMBER;
  return n.split(/\s+/)[0]!;
}

export interface Person {
  ref: UserRef;
  first: string;
}

/** userId → { UserRef, first name } for members of this shop (any status); unknown ids → "Former member". */
export async function people(
  tx: ScopedTx,
  ids: Iterable<string | null | undefined>,
): Promise<Map<string, Person>> {
  const unique = [...new Set([...ids].filter((x): x is string => !!x))];
  const out = new Map<string, Person>();
  if (unique.length === 0) return out;
  const members = await tx.membership.findMany({
    where: { userId: { in: unique } },
    select: { userId: true, status: true, user: { select: { name: true } } },
  });
  for (const m of members)
    out.set(m.userId, {
      ref: { userId: m.userId, name: m.user.name, active: m.status === 'ACTIVE' },
      first: firstName(m.user.name),
    });
  for (const id of unique)
    if (!out.has(id))
      out.set(id, {
        ref: { userId: id, name: FORMER_MEMBER, active: false },
        first: FORMER_MEMBER,
      });
  return out;
}

export const personOf = (m: Map<string, Person>, id: string): Person =>
  m.get(id) ?? { ref: { userId: id, name: FORMER_MEMBER, active: false }, first: FORMER_MEMBER };

/** Open longer than `SESSION_OPEN_WARNING_HOURS` (E10: warning colour, never closed automatically). */
export function isStaleSession(s: { status: string; openedAt: Date }, now = new Date()): boolean {
  return (
    s.status === 'OPEN' &&
    now.getTime() - s.openedAt.getTime() > SESSION_OPEN_WARNING_HOURS * 3_600_000
  );
}

export function sessionRef(
  s: Pick<RegisterSession, 'id' | 'number' | 'openedAt' | 'openedByUserId' | 'status'>,
  names: Map<string, Person>,
  now = new Date(),
): RegisterSessionRef {
  return {
    id: s.id,
    number: s.number,
    openedAt: s.openedAt.toISOString(),
    openedByName: personOf(names, s.openedByUserId).first,
    isStale: isStaleSession(s, now),
  };
}

/** "YYYY-MM-DD" → the Date stored in a `@db.Date` column. */
export const dateColumn = (local: string) => new Date(`${local}T00:00:00Z`);
export const dateOfColumn = (d: Date) => d.toISOString().slice(0, 10);

interface SessionPaymentRow {
  id: string;
  kind: string;
  method: string;
  otherMethodId: string | null;
  methodLabel: string;
  amountMinor: number;
  roundingMinor: number;
  createdByUserId: string;
  voided: boolean;
}

export interface SessionRows {
  payments: SessionPaymentRow[];
  movements: {
    id: string;
    kind: string;
    amountMinor: number;
    reason: string;
    note: string | null;
    createdByUserId: string;
    createdAt: Date;
  }[];
  input: ZReportInput;
}

/**
 * The Z-report input from the session's own rows (E13): invoices issued in it, their lines, refunds and refund lines
 * recorded in it, every payment row and cash movement. A SALE payment of a voided invoice is `voided` (its cash went
 * back, VR1.3). No locks: callers that need a stable snapshot hold the session `FOR UPDATE` (close, check).
 */
export async function loadSessionRows(
  tx: ScopedTx,
  session: RegisterSession,
  close: ZReportInput['close'],
): Promise<SessionRows> {
  const sessionId = session.id;
  const [invoices, payments, refunds, movements] = await Promise.all([
    tx.invoice.findMany({
      where: { sessionId },
      select: {
        id: true,
        totalMinor: true,
        lineDiscountMinor: true,
        orderDiscountMinor: true,
        balanceDueMinor: true,
        voidedAt: true,
      },
    }),
    tx.payment.findMany({
      where: { sessionId },
      select: {
        id: true,
        kind: true,
        method: true,
        otherMethodId: true,
        methodLabel: true,
        amountMinor: true,
        roundingMinor: true,
        invoiceId: true,
        createdByUserId: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    tx.refund.findMany({
      where: { sessionId },
      select: { id: true, kind: true, totalMinor: true },
    }),
    tx.cashMovement.findMany({
      where: { sessionId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const liveIds = invoices.filter((i) => !i.voidedAt).map((i) => i.id);
  const invoiceRefundIds = refunds.filter((r) => r.kind === 'INVOICE').map((r) => r.id);
  // Payments in this session can belong to an invoice of another session (a later payment on a balance due).
  const paidInvoiceIds = [
    ...new Set(payments.map((p) => p.invoiceId).filter((x): x is string => !!x)),
  ];
  const [lines, refundLines, paidInvoices] = await Promise.all([
    liveIds.length
      ? tx.invoiceLine.findMany({
          where: { invoiceId: { in: liveIds } },
          select: {
            taxClass: true,
            taxRateName: true,
            rateMilliPct: true,
            netMinor: true,
            taxMinor: true,
          },
        })
      : [],
    invoiceRefundIds.length
      ? tx.refundLine.findMany({
          where: { refundId: { in: invoiceRefundIds } },
          select: { taxRateName: true, rateMilliPct: true, netMinor: true, taxMinor: true },
        })
      : [],
    paidInvoiceIds.length
      ? tx.invoice.findMany({
          where: { id: { in: paidInvoiceIds }, voidedAt: { not: null } },
          select: { id: true },
        })
      : [],
  ]);
  const voided = new Set(paidInvoices.map((i) => i.id));
  const paymentRows: SessionPaymentRow[] = payments.map((p) => ({
    id: p.id,
    kind: p.kind,
    method: p.method,
    otherMethodId: p.otherMethodId,
    methodLabel: p.methodLabel,
    amountMinor: p.amountMinor,
    roundingMinor: p.roundingMinor,
    createdByUserId: p.createdByUserId,
    voided: p.kind === 'SALE' && !!p.invoiceId && voided.has(p.invoiceId),
  }));
  return {
    payments: paymentRows,
    movements,
    input: {
      openingFloatMinor: session.openingFloatMinor,
      openingVarianceMinor: session.openingVarianceMinor,
      invoices: invoices.map((i) => ({
        totalMinor: i.totalMinor,
        lineDiscountMinor: i.lineDiscountMinor,
        orderDiscountMinor: i.orderDiscountMinor,
        balanceDueMinor: i.balanceDueMinor,
        voided: !!i.voidedAt,
      })),
      invoiceLines: lines.map((l) => ({
        taxClass: l.taxClass,
        taxRateName: l.taxRateName,
        rateMilliPct: l.rateMilliPct,
        netMinor: l.netMinor,
        taxMinor: l.taxMinor,
      })),
      refunds: refunds.map((r) => ({
        kind: r.kind as 'INVOICE' | 'DEPOSIT',
        totalMinor: r.totalMinor,
      })),
      refundLines: refundLines.map((l) => ({
        taxRateName: l.taxRateName,
        rateMilliPct: l.rateMilliPct,
        netMinor: l.netMinor,
        taxMinor: l.taxMinor,
      })),
      payments: paymentRows.map((p) => ({
        kind: p.kind as PaymentKind,
        method: p.method as PaymentMethod,
        amountMinor: p.amountMinor,
        roundingMinor: p.roundingMinor,
        voided: p.voided,
        otherMethodId: p.otherMethodId,
        methodLabel: p.methodLabel,
      })),
      cashMovements: movements.map((m) => ({
        kind: m.kind as CashMovementKind,
        amountMinor: m.amountMinor,
        reason: m.reason,
      })),
      close,
    },
  };
}

/**
 * The live X-report of an OPEN session, or the stored Z-report of a CLOSED one (E13). Exported for print-data
 * (`GET /api/register-sessions/:id/print-data?live=1`).
 */
export async function sessionReport(
  tx: ScopedTx,
  session: RegisterSession,
): Promise<{ report: ZReportSummary; rows: SessionRows | null }> {
  if (session.status === 'CLOSED' && session.zReport)
    return { report: session.zReport as unknown as ZReportSummary, rows: null };
  const rows = await loadSessionRows(tx, session, null);
  return { report: zReportSummary(rows.input), rows };
}

/** G4: payments the caller took in this session, per method (voided sale payments net to nothing). */
export function myActivity(
  rows: SessionRows,
  userId: string,
): { count: number; byMethod: MethodActivity[] } {
  const mine = rows.payments.filter((p) => p.createdByUserId === userId);
  const map = new Map<string, MethodActivity>();
  for (const p of mine) {
    const k = `${p.method}:${p.otherMethodId ?? ''}`;
    const m = map.get(k) ?? {
      method: p.method as PaymentMethod,
      otherMethodId: p.otherMethodId,
      label: p.methodLabel,
      count: 0,
      netMinor: 0,
    };
    m.count += 1;
    if (!p.voided) m.netMinor += p.amountMinor;
    map.set(k, m);
  }
  const order = { CASH: 0, CARD: 1, OTHER: 2 } as const;
  return {
    count: mine.length,
    byMethod: [...map.values()].sort(
      (a, b) => order[a.method] - order[b.method] || a.label.localeCompare(b.label),
    ),
  };
}

export function cashMovementDto(
  m: SessionRows['movements'][number],
  names: Map<string, Person>,
): CashMovementDto {
  return {
    id: m.id,
    kind: m.kind as CashMovementKind,
    amountMinor: m.amountMinor,
    reason: m.reason as CashMovementReason,
    note: m.note,
    createdByName: personOf(names, m.createdByUserId).first,
    createdAt: m.createdAt.toISOString(),
  };
}

interface CountAttemptRow {
  countedMinor: number;
  at: string;
  userId: string;
}

/**
 * GET /api/register-sessions/:id DTO (contract ask 9). `reports.view` → `view: 'full'` (expected cash, X/Z-report,
 * count attempts, notes); otherwise `view: 'operator'` (never expected cash; the Z-report only of a session the caller
 * closed, RG3.6).
 */
export async function sessionDto(
  tx: ScopedTx,
  actor: Actor,
  sessionId: string,
  now = new Date(),
): Promise<RegisterSessionDto | null> {
  const session = await tx.registerSession.findFirst({ where: { id: sessionId } });
  if (!session) return null;
  const register = await tx.register.findFirst({
    where: { id: session.registerId },
    select: { id: true, name: true, archivedAt: true },
  });
  const rows = await loadSessionRows(tx, session, null);
  const full = hasPermission(actor.role, 'reports.view');
  const attempts = (session.countAttempts as unknown as CountAttemptRow[] | null) ?? [];
  const notes = full
    ? await tx.registerSessionNote.findMany({
        where: { sessionId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
    : [];
  const names = await people(tx, [
    session.openedByUserId,
    session.closedByUserId,
    ...rows.movements.map((m) => m.createdByUserId),
    ...attempts.map((a) => a.userId),
    ...notes.map((n) => n.createdByUserId),
  ]);
  const base = {
    id: session.id,
    register: {
      id: session.registerId,
      name: register?.name ?? '',
      archived: !!register?.archivedAt,
    },
    number: session.number,
    status: session.status as 'OPEN' | 'CLOSED',
    openedBy: personOf(names, session.openedByUserId).ref,
    openedByName: personOf(names, session.openedByUserId).first,
    openedAt: session.openedAt.toISOString(),
    isStale: isStaleSession(session, now),
    closedBy: session.closedByUserId ? personOf(names, session.closedByUserId).ref : null,
    closedByName: session.closedByUserId ? personOf(names, session.closedByUserId).first : null,
    closedAt: session.closedAt?.toISOString() ?? null,
    businessDateOpened: dateOfColumn(session.businessDateOpened),
    myActivity: myActivity(rows, actor.userId),
    version: session.version,
  };
  const stored =
    session.status === 'CLOSED' && session.zReport
      ? (session.zReport as unknown as ZReportSummary)
      : null;
  if (!full) {
    return {
      ...base,
      view: 'operator',
      zReport: stored && session.closedByUserId === actor.userId ? stored : null,
    };
  }
  const report = stored ?? zReportSummary(rows.input);
  const settings = await tx.shopSalesSettings.findFirst({
    select: { cashVarianceNoteThresholdMinor: true },
  });
  const threshold = settings?.cashVarianceNoteThresholdMinor ?? 0;
  return {
    ...base,
    view: 'full',
    openingFloatMinor: session.openingFloatMinor,
    openingVarianceMinor: session.openingVarianceMinor,
    openingDenominations: (session.openingDenominations as DenominationCounts | null) ?? null,
    expectedCashMinor: session.expectedCashMinor ?? report.drawer.expectedMinor,
    countedCashMinor: session.countedCashMinor,
    overShortMinor: session.overShortMinor,
    cardTerminalTotalMinor: session.cardTerminalTotalMinor,
    leftInDrawerMinor: session.leftInDrawerMinor,
    closingDenominations: (session.closingDenominations as DenominationCounts | null) ?? null,
    closeNote: session.closeNote,
    countAttempts: attempts.map((a) => ({
      countedMinor: a.countedMinor,
      at: a.at,
      byName: personOf(names, a.userId).first,
    })),
    report,
    cashMovements: rows.movements.map((m) => cashMovementDto(m, names)),
    notes: notes.map((n) => ({
      id: n.id,
      body: n.body,
      createdByName: personOf(names, n.createdByUserId).first,
      createdAt: n.createdAt.toISOString(),
    })),
    varianceNeedsNote:
      session.overShortMinor === null ? null : varianceNeedsNote(session.overShortMinor, threshold),
    cashVarianceNoteThresholdMinor: threshold,
  };
}
