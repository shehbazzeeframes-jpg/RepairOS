import { hasPermission, type TicketMessage } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import { ApiLikeError, type DtoContext, type MessageDtoRow, statusNames, toTicketMessage } from '@repairos/notifications';
import type { Actor } from '../auth/auth-context';
import { ApiException, apiError, notFound } from '../common/errors';
import { userRefs } from '../repair/read';

/** Engine errors → the contracts ApiError (status from API_ERROR_STATUS). */
export function toApiException(err: unknown): unknown {
  if (!(err instanceof ApiLikeError)) return err;
  if (err.code === 'NOT_FOUND') return notFound();
  const e = apiError(err.code);
  return new ApiException(e.getStatus(), err.code, err.message);
}

export async function rethrowApi<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    throw toApiException(err);
  }
}

export async function dtoContext(tx: ScopedTx, actor: Pick<Actor, 'role'> | null, rows: readonly MessageDtoRow[], extra: Partial<DtoContext> = {}): Promise<DtoContext> {
  const shop = await tx.shop.findFirstOrThrow({ select: { country: true } });
  const [names, users] = await Promise.all([statusNames(tx), userRefs(tx, rows.map((r) => r.sentByUserId))]);
  return { country: shop.country, statusNames: names, users, canAct: actor ? hasPermission(actor.role, 'tickets.edit') : false, ...extra };
}

export async function messageDtos(tx: ScopedTx, actor: Pick<Actor, 'role'> | null, rows: readonly MessageDtoRow[], extra: Partial<DtoContext> = {}): Promise<TicketMessage[]> {
  if (rows.length === 0) return [];
  const ctx = await dtoContext(tx, actor, rows, extra);
  return rows.map((r) => toTicketMessage(r, ctx));
}

export async function messageDto(tx: ScopedTx, actor: Pick<Actor, 'role'> | null, id: string): Promise<TicketMessage> {
  const row = await tx.message.findFirst({ where: { id } });
  if (!row) throw notFound();
  const [dto] = await messageDtos(tx, actor, [row]);
  return dto!;
}
