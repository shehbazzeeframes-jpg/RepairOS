import { Inject, Injectable } from '@nestjs/common';
import {
  type AddRegisterSessionNoteInput,
  CASH_DENOMINATIONS,
  type CashMovementResponse,
  type CloseCheckInput,
  type CloseCheckResponse,
  type CloseRegisterSessionInput,
  CreateCashMovementInput,
  type CurrencyCode,
  defaultLeftInDrawer,
  type DenominationCounts,
  type DrawerCheckResponse,
  hasPermission,
  MAX_COUNT_ATTEMPTS,
  type OpenRegisterSessionInput,
  type RegisterSessionDto,
  type RegisterSessionListQuery,
  type RegisterSessionListResponse,
  varianceNeedsNote,
  WHOLE_UNIT_CURRENCIES,
  zReportSummary,
} from '@repairos/contracts';
import {
  nextRegisterSessionNumber,
  Prisma,
  type RegisterSession,
  type ScopedTx,
  sessionExpectedCash,
} from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { isUniqueViolation, writeAudit } from '../common/audit';
import { decodeKeyset, encodeKeyset } from '../common/cursor';
import {
  ApiException,
  apiError,
  type ApiIssue,
  forbidden,
  notFound,
  validationFailed,
} from '../common/errors';
import { localDateOf, localTimeOf } from '../common/time';
import { PrismaService } from '../prisma/prisma.service';
import { lockRegisterSession, lockRegisters } from '../repair/locks';
import { loadShopInfo } from '../repair/read';
import { runIdempotent } from './idempotency';
import { loadSalesSettingsRow } from './sales-settings.service';
import {
  cashMovementDto,
  dateColumn,
  loadSessionRows,
  people,
  personOf,
  sessionDto,
} from './session-read';
import { hasAnyRows } from '../common/has-any';

/** The parsed cash-movement body (contracts schema output). */
export type CashMovementData = ReturnType<typeof CreateCashMovementInput.parse>;

type RegisterSessionListItem = RegisterSessionListResponse['items'][number];

const SESSION_NOT_FOUND = "This session doesn't exist.";
const WHOLE_RUPEES = 'Use whole rupees';

interface CountAttemptRow {
  countedMinor: number;
  at: string;
  userId: string;
}

function wholeUnitIssues(
  currency: CurrencyCode,
  values: Record<string, number | null | undefined>,
): ApiIssue[] {
  if (!WHOLE_UNIT_CURRENCIES.includes(currency)) return [];
  return Object.entries(values)
    .filter(([, v]) => v !== null && v !== undefined && v % 100 !== 0)
    .map(([k]) => ({ path: [k], message: WHOLE_RUPEES }));
}

/** Denomination counts must use the currency's notes and coins and add up to the amount entered (§4.5). */
function denominationIssues(
  d: DenominationCounts | undefined,
  currency: CurrencyCode,
  totalMinor: number,
  field: string,
): ApiIssue[] {
  if (!d) return [];
  const allowed = new Set(
    [...CASH_DENOMINATIONS[currency].notes, ...CASH_DENOMINATIONS[currency].coins].map(String),
  );
  const issues: ApiIssue[] = [];
  let sum = 0;
  for (const [value, count] of Object.entries(d)) {
    if (!allowed.has(value))
      issues.push({
        path: ['denominations', value],
        message: 'Not a note or coin of this currency',
      });
    else sum += Number(value) * count;
  }
  if (issues.length === 0 && sum !== totalMinor)
    issues.push({
      path: ['denominations'],
      message: `The notes and coins don't add up to the ${field}`,
    });
  return issues;
}

/** Story §2: register sessions, cash movements, the blind close and the Z-report (RG1–RG5, E8–E13). */
@Injectable()
export class RegisterSessionsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private replayDto(tx: ScopedTx, actor: Actor, id: string | null): Promise<RegisterSessionDto> {
    if (!id) throw new Error('register idempotency key without a result id');
    return this.dtoOrThrow(tx, actor, id);
  }

  private async dtoOrThrow(tx: ScopedTx, actor: Actor, id: string): Promise<RegisterSessionDto> {
    const dto = await sessionDto(tx, actor, id);
    if (!dto) throw apiError('NOT_FOUND', undefined, SESSION_NOT_FOUND);
    return dto;
  }

  /** 409 REGISTER_SESSION_CLOSED "Main register was just closed" with who/when (§4.3 banner). */
  private async closedError(tx: ScopedTx, sessionId: string): Promise<ApiException> {
    const s = await tx.registerSession.findFirst({
      where: { id: sessionId },
      select: { registerId: true, closedAt: true, closedByUserId: true },
    });
    const reg = s
      ? await tx.register.findFirst({ where: { id: s.registerId }, select: { name: true } })
      : null;
    const names = await people(tx, [s?.closedByUserId]);
    return apiError(
      'REGISTER_SESSION_CLOSED',
      { register: reg?.name ?? 'The register' },
      undefined,
      {
        sessionId,
        closedAt: s?.closedAt?.toISOString() ?? null,
        closedByName: s?.closedByUserId ? personOf(names, s.closedByUserId).first : null,
      },
    );
  }

  /** Lock level 1d and the OPEN check under the lock. */
  private async lockOpen(
    tx: ScopedTx,
    sessionId: string,
    mode: 'share' | 'update',
  ): Promise<RegisterSession> {
    const locked = await lockRegisterSession(tx, sessionId, mode);
    if (!locked) throw apiError('NOT_FOUND', undefined, SESSION_NOT_FOUND);
    if (locked.status !== 'OPEN') throw await this.closedError(tx, sessionId);
    return (await tx.registerSession.findFirst({ where: { id: sessionId } }))!;
  }

  // ---------- Open (RG1) ----------

  async open(
    actor: Actor,
    registerId: string,
    input: OpenRegisterSessionInput,
    key: string,
    now = new Date(),
  ): Promise<RegisterSessionDto> {
    try {
      return await this.db(actor).tx(async (tx) => {
        const r = await runIdempotent(
          tx,
          {
            shopId: actor.shopId,
            userId: actor.userId,
            scope: 'register.open',
            key,
            request: { registerId, ...input },
          },
          async () => {
            const shop = await loadShopInfo(tx);
            const issues = [
              ...wholeUnitIssues(shop.currency, { openingFloatMinor: input.openingFloatMinor }),
              ...denominationIssues(
                input.denominations,
                shop.currency,
                input.openingFloatMinor,
                'opening float',
              ),
            ];
            if (issues.length) throw validationFailed(issues);
            // Level 1c: the register row serialises opens (one OPEN session; number = max + 1).
            await lockRegisters(tx, [registerId]);
            const reg = await tx.register.findFirst({ where: { id: registerId } });
            if (!reg) throw apiError('NOT_FOUND', undefined, 'This register does not exist.');
            if (reg.archivedAt) throw apiError('REGISTER_ARCHIVED');
            const open = await tx.registerSession.findFirst({
              where: { registerId, status: 'OPEN' },
            });
            if (open) {
              const names = await people(tx, [open.openedByUserId]);
              const by = personOf(names, open.openedByUserId).first;
              throw apiError(
                'REGISTER_SESSION_OPEN',
                { register: reg.name, name: by, time: localTimeOf(open.openedAt, shop.timezone) },
                undefined,
                {
                  sessionId: open.id,
                  openedAt: open.openedAt.toISOString(),
                  openedByName: by,
                },
              );
            }
            const last = await tx.registerSession.findFirst({
              where: { registerId, status: 'CLOSED' },
              orderBy: { number: 'desc' },
              select: { leftInDrawerMinor: true },
            });
            const openingVarianceMinor =
              last?.leftInDrawerMinor !== null && last?.leftInDrawerMinor !== undefined
                ? input.openingFloatMinor - last.leftInDrawerMinor
                : null;
            const number = await nextRegisterSessionNumber(tx, actor.shopId, registerId);
            const session = await tx.registerSession.create({
              data: {
                shopId: actor.shopId,
                registerId,
                number,
                openedByUserId: actor.userId,
                openedAt: now,
                openingFloatMinor: input.openingFloatMinor,
                openingDenominations: input.denominations ?? Prisma.JsonNull,
                openingVarianceMinor,
                businessDateOpened: dateColumn(localDateOf(now, shop.timezone)),
              },
            });
            await writeAudit(tx, {
              shopId: actor.shopId,
              actorUserId: actor.userId,
              action: 'register_session.opened',
              entityId: session.id,
              after: {
                registerId,
                number,
                openingFloatMinor: input.openingFloatMinor,
                openingVarianceMinor,
              },
            });
            return {
              status: 201,
              body: await this.dtoOrThrow(tx, actor, session.id),
              resultId: session.id,
            };
          },
          // A replay answers for the caller (re-rendered from the session id, never the first caller's view).
          (id) => this.replayDto(tx, actor, id),
        );
        return r.body;
      });
    } catch (err) {
      // Belt and braces: the partial unique index (one OPEN session per register) behind the register lock.
      if (
        isUniqueViolation(err) ||
        (err instanceof Error && /register_sessions_one_open_key/.test(err.message))
      ) {
        throw apiError('REGISTER_SESSION_OPEN', undefined, 'This register is already open.');
      }
      throw err;
    }
  }

  // ---------- Read ----------

  get(actor: Actor, id: string): Promise<RegisterSessionDto> {
    return this.db(actor).tx((tx) => this.dtoOrThrow(tx, actor, id));
  }

  async list(actor: Actor, q: RegisterSessionListQuery): Promise<RegisterSessionListResponse> {
    const full = hasPermission(actor.role, 'reports.view');
    const mine = q.mine === 'true';
    if (!full && !mine) throw forbidden('Only owners and managers can see the session history.');
    const after = decodeKeyset(q.cursor, ['date', 'string']) as [Date, string] | null;
    return this.db(actor).tx(async (tx) => {
      const where: Prisma.RegisterSessionWhereInput = {
        ...(q.registerId ? { registerId: q.registerId } : {}),
        ...(q.from || q.to
          ? {
              businessDateOpened: {
                ...(q.from ? { gte: dateColumn(q.from) } : {}),
                ...(q.to ? { lte: dateColumn(q.to) } : {}),
              },
            }
          : {}),
        ...(mine ? { status: 'CLOSED', closedByUserId: actor.userId } : {}),
        ...(after
          ? { OR: [{ openedAt: { lt: after[0] } }, { openedAt: after[0], id: { lt: after[1] } }] }
          : {}),
      };
      const rows = await tx.registerSession.findMany({
        where,
        orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      });
      const page = rows.slice(0, q.limit);
      const ids = page.map((s) => s.id);
      const [registers, noteCounts, settings] = await Promise.all([
        tx.register.findMany({
          where: { id: { in: [...new Set(page.map((s) => s.registerId))] } },
          select: { id: true, name: true, archivedAt: true },
        }),
        ids.length
          ? tx.registerSessionNote.groupBy({
              by: ['sessionId'],
              where: { sessionId: { in: ids } },
              _count: { _all: true },
            })
          : [],
        loadSalesSettingsRow(tx),
      ]);
      const names = await people(
        tx,
        page.flatMap((s) => [s.openedByUserId, s.closedByUserId]),
      );
      const regs = new Map(registers.map((r) => [r.id, r]));
      const notes = new Map(noteCounts.map((n) => [n.sessionId, n._count._all]));
      const items: RegisterSessionListItem[] = page.map((s) => {
        const reg = regs.get(s.registerId);
        const item: RegisterSessionListItem = {
          id: s.id,
          register: { id: s.registerId, name: reg?.name ?? '', archived: !!reg?.archivedAt },
          number: s.number,
          status: s.status as 'OPEN' | 'CLOSED',
          openedAt: s.openedAt.toISOString(),
          openedByName: personOf(names, s.openedByUserId).first,
          closedAt: s.closedAt?.toISOString() ?? null,
          closedByName: s.closedByUserId ? personOf(names, s.closedByUserId).first : null,
          countedCashMinor: s.countedCashMinor,
          closeNote: s.closeNote,
          noteCount: notes.get(s.id) ?? 0,
        };
        if (full) {
          item.expectedCashMinor = s.expectedCashMinor;
          item.overShortMinor = s.overShortMinor;
          item.beyondThreshold =
            s.overShortMinor === null
              ? false
              : varianceNeedsNote(s.overShortMinor, settings.cashVarianceNoteThresholdMinor);
        }
        return item;
      });
      const last = page[page.length - 1];
      return {
        items,
        nextCursor:
          rows.length > q.limit && last
            ? encodeKeyset([last.openedAt.toISOString(), last.id])
            : null,
        // Sprint 6 (G17): any session this viewer may list (Front desk "mine": sessions they closed).
        hasAny: await hasAnyRows({ itemCount: items.length, cursor: q.cursor }, () =>
          tx.registerSession.findFirst({ where: mine ? { status: 'CLOSED', closedByUserId: actor.userId } : {}, select: { id: true } }),
        ),
      };
    });
  }

  // ---------- Pay in / pay out (RG2) ----------

  async cashMovement(
    actor: Actor,
    sessionId: string,
    input: CashMovementData,
    key: string,
    now = new Date(),
  ): Promise<CashMovementResponse> {
    const body = await this.db(actor).tx(async (tx) => {
      const r = await runIdempotent(
        tx,
        {
          shopId: actor.shopId,
          userId: actor.userId,
          scope: 'register.cash_movement',
          key,
          request: { sessionId, ...input },
        },
        async () => {
          // Level 1d FOR SHARE: many money writes at once, none while the session closes.
          await this.lockOpen(tx, sessionId, 'share');
          const shop = await loadShopInfo(tx);
          const issues = wholeUnitIssues(shop.currency, { amountMinor: input.amountMinor });
          if (issues.length) throw validationFailed(issues);
          const expected = await sessionExpectedCash(tx, sessionId);
          const m = await tx.cashMovement.create({
            data: {
              shopId: actor.shopId,
              sessionId,
              kind: input.kind,
              amountMinor: input.amountMinor,
              reason: input.reason,
              note: input.note,
              createdByUserId: actor.userId,
              createdAt: now,
              businessDate: dateColumn(localDateOf(now, shop.timezone)),
            },
          });
          await writeAudit(tx, {
            shopId: actor.shopId,
            actorUserId: actor.userId,
            action: input.kind === 'PAY_IN' ? 'cash.paid_in' : 'cash.paid_out',
            entityId: sessionId,
            after: { cashMovementId: m.id, amountMinor: m.amountMinor, reason: m.reason },
          });
          const names = await people(tx, [actor.userId]);
          const facts = {
            // RG2.3 / G5: a pay-out above the drawer's expected cash is allowed with a warning.
            exceedsExpectedCash: input.kind === 'PAY_OUT' && input.amountMinor > expected,
            expectedCashMinor: expected,
          };
          const res: CashMovementResponse = { movement: cashMovementDto(m, names), ...facts };
          return { status: 201, body: res, resultId: m.id, stored: facts };
        },
        // A replay re-renders the movement; `blind` below strips expected cash for the replaying actor.
        async (id, stored) => {
          const m = id ? await tx.cashMovement.findFirst({ where: { id } }) : null;
          if (!m) throw notFound();
          const names = await people(tx, [m.createdByUserId]);
          return {
            movement: cashMovementDto(m, names),
            exceedsExpectedCash: stored.exceedsExpectedCash === true,
            ...(typeof stored.expectedCashMinor === 'number' ? { expectedCashMinor: stored.expectedCashMinor } : {}),
          } as CashMovementResponse;
        },
      );
      return r.body;
    });
    return this.blind(actor, body);
  }

  /** Expected cash only for `reports.view` (E11, G5). */
  private blind<T extends { expectedCashMinor?: number }>(actor: Actor, body: T): T {
    if (hasPermission(actor.role, 'reports.view')) return body;
    const { expectedCashMinor: _hidden, ...rest } = body;
    return rest as T;
  }

  /** G5: would taking `amountMinor` out of the drawer exceed expected cash? (pay-out / cash refund warning, no write). */
  async drawerCheck(
    actor: Actor,
    sessionId: string,
    amountMinor: number,
  ): Promise<DrawerCheckResponse> {
    const body = await this.db(actor).tx(async (tx) => {
      const s = await tx.registerSession.findFirst({
        where: { id: sessionId },
        select: { status: true },
      });
      if (!s) throw apiError('NOT_FOUND', undefined, SESSION_NOT_FOUND);
      if (s.status !== 'OPEN') throw await this.closedError(tx, sessionId);
      const expected = await sessionExpectedCash(tx, sessionId);
      return { exceedsExpectedCash: amountMinor > expected, expectedCashMinor: expected };
    });
    return this.blind(actor, body);
  }

  // ---------- Close (RG3) ----------

  /**
   * Count check (E12, G17): records the attempt (append-only, max 20) and returns expected and over/short. No
   * Idempotency-Key: one attempt per call. FOR UPDATE on the session, so no money write commits during the check.
   */
  closeCheck(
    actor: Actor,
    sessionId: string,
    input: CloseCheckInput,
    now = new Date(),
  ): Promise<CloseCheckResponse> {
    return this.db(actor).tx(async (tx) => {
      const session = await this.lockOpen(tx, sessionId, 'update');
      const shop = await loadShopInfo(tx);
      const issues = wholeUnitIssues(shop.currency, { countedCashMinor: input.countedCashMinor });
      if (issues.length) throw validationFailed(issues);
      const attempts = (session.countAttempts as unknown as CountAttemptRow[] | null) ?? [];
      if (attempts.length >= MAX_COUNT_ATTEMPTS) {
        throw new ApiException(
          409,
          'VALIDATION_FAILED',
          `The count was checked ${MAX_COUNT_ATTEMPTS} times. Close the register with your count.`,
        );
      }
      const settings = await loadSalesSettingsRow(tx);
      const rows = await loadSessionRows(tx, session, {
        countedCashMinor: input.countedCashMinor,
        cardTerminalTotalMinor: input.cardTerminalTotalMinor ?? null,
        leftInDrawerMinor: 0,
      });
      const report = zReportSummary(rows.input);
      const next = [
        ...attempts,
        { countedMinor: input.countedCashMinor, at: now.toISOString(), userId: actor.userId },
      ];
      await tx.registerSession.update({
        where: { id: sessionId },
        data: {
          countAttempts: next as unknown as Prisma.InputJsonValue,
          version: { increment: 1 },
        },
      });
      const overShort = input.countedCashMinor - report.drawer.expectedMinor;
      return {
        expectedCashMinor: report.drawer.expectedMinor,
        countedCashMinor: input.countedCashMinor,
        overShortMinor: overShort,
        noteRequired: varianceNeedsNote(overShort, settings.cashVarianceNoteThresholdMinor),
        thresholdMinor: settings.cashVarianceNoteThresholdMinor,
        card: report.card,
        attempts: next.length,
        defaultLeftInDrawerMinor: defaultLeftInDrawer(
          input.countedCashMinor,
          settings.defaultOpeningFloatMinor,
        ),
      };
    });
  }

  /**
   * RG3.5: OPEN → CLOSED with expected / counted / over-short and the stored Z-report (E13). Holds the session FOR
   * UPDATE: writers hold it FOR SHARE, so every money row is either committed before (and in the report) or refused
   * with REGISTER_SESSION_CLOSED after.
   */
  async close(
    actor: Actor,
    sessionId: string,
    input: CloseRegisterSessionInput,
    key: string,
    now = new Date(),
  ): Promise<RegisterSessionDto> {
    return this.db(actor).tx(async (tx) => {
      const r = await runIdempotent(
        tx,
        {
          shopId: actor.shopId,
          userId: actor.userId,
          scope: 'register.close',
          key,
          request: { sessionId, ...input },
        },
        async () => {
          const session = await this.lockOpen(tx, sessionId, 'update');
          const shop = await loadShopInfo(tx);
          const issues = [
            ...wholeUnitIssues(shop.currency, {
              countedCashMinor: input.countedCashMinor,
              leftInDrawerMinor: input.leftInDrawerMinor,
            }),
            ...denominationIssues(
              input.denominations,
              shop.currency,
              input.countedCashMinor,
              'counted cash',
            ),
          ];
          if (issues.length) throw validationFailed(issues);
          const settings = await loadSalesSettingsRow(tx);
          const close = {
            countedCashMinor: input.countedCashMinor,
            cardTerminalTotalMinor: input.cardTerminalTotalMinor ?? null,
            leftInDrawerMinor: input.leftInDrawerMinor,
          };
          const rows = await loadSessionRows(tx, session, close);
          const report = zReportSummary(rows.input);
          // Stored as computed here; the register_sessions guard trigger recomputes it in SQL at OPEN → CLOSED
          // (`app_session_expected_cash`, under this FOR UPDATE lock) and refuses a close that disagrees.
          const expected = report.drawer.expectedMinor;
          const overShort = input.countedCashMinor - expected;
          if (
            varianceNeedsNote(overShort, settings.cashVarianceNoteThresholdMinor) &&
            !input.note
          ) {
            throw apiError('CASH_VARIANCE_NOTE_REQUIRED', undefined, undefined, {
              thresholdMinor: settings.cashVarianceNoteThresholdMinor,
            });
          }
          // E12: the final count is an attempt too (unless it repeats the last check, or the 20 are used up).
          const attempts = (session.countAttempts as unknown as CountAttemptRow[] | null) ?? [];
          const lastAttempt = attempts[attempts.length - 1];
          const nextAttempts =
            lastAttempt?.countedMinor === input.countedCashMinor ||
            attempts.length >= MAX_COUNT_ATTEMPTS
              ? attempts
              : [
                  ...attempts,
                  {
                    countedMinor: input.countedCashMinor,
                    at: now.toISOString(),
                    userId: actor.userId,
                  },
                ];
          await tx.registerSession.update({
            where: { id: sessionId },
            data: {
              status: 'CLOSED',
              closedByUserId: actor.userId,
              closedAt: now,
              expectedCashMinor: expected,
              countedCashMinor: input.countedCashMinor,
              closingDenominations: input.denominations ?? Prisma.JsonNull,
              overShortMinor: overShort,
              cardTerminalTotalMinor: input.cardTerminalTotalMinor ?? null,
              leftInDrawerMinor: input.leftInDrawerMinor,
              closeNote: input.note ?? null,
              countAttempts: nextAttempts as unknown as Prisma.InputJsonValue,
              zReport: report as unknown as Prisma.InputJsonValue,
              version: { increment: 1 },
            },
          });
          await writeAudit(tx, {
            shopId: actor.shopId,
            actorUserId: actor.userId,
            action: 'register_session.closed',
            entityId: sessionId,
            after: {
              expectedCashMinor: expected,
              countedCashMinor: input.countedCashMinor,
              overShortMinor: overShort,
              countAttempts: nextAttempts.length,
            },
          });
          return {
            status: 200,
            body: await this.dtoOrThrow(tx, actor, sessionId),
            resultId: sessionId,
          };
        },
        (id) => this.replayDto(tx, actor, id),
      );
      return r.body;
    });
  }

  // ---------- Notes (edge case "a closed session can't be edited") ----------

  addNote(
    actor: Actor,
    sessionId: string,
    input: AddRegisterSessionNoteInput,
  ): Promise<RegisterSessionDto> {
    return this.db(actor).tx(async (tx) => {
      const locked = await lockRegisterSession(tx, sessionId, 'update');
      if (!locked) throw notFound(SESSION_NOT_FOUND);
      const note = await tx.registerSessionNote.create({
        data: { shopId: actor.shopId, sessionId, body: input.body, createdByUserId: actor.userId },
      });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'register_session.note_added',
        entityId: sessionId,
        after: { noteId: note.id },
      });
      return this.dtoOrThrow(tx, actor, sessionId);
    });
  }
}
