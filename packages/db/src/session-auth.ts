import type { MembershipStatus, PrismaClient, Role } from '@prisma/client';

/** The session row fields the API's auth guard needs. */
export interface SessionAuthSession {
  id: string;
  userId: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  activeShopId: string | null;
}

export interface SessionAuthUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
}

export interface SessionAuthMembership {
  shopId: string;
  role: Role;
  status: MembershipStatus;
  createdAt: Date;
  deactivatedAt: Date | null;
}

export interface SessionAuth {
  session: SessionAuthSession;
  user: SessionAuthUser;
  /** Every membership of the user (any status), oldest first: what `membershipsOf` returns. */
  memberships: SessionAuthMembership[];
}

interface SessionUserRow extends SessionAuthSession {
  name: string;
  email: string;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
}

/**
 * PERF-01: the session, its user and the user's memberships in ONE batch transaction (one pool checkout):
 *
 *   BEGIN
 *   SELECT <session + user>, set_config('app.shop_id', '', true), set_config('app.user_id', s."userId", true) ... WHERE token = $1
 *   SELECT <memberships> WHERE "userId" = app_current_user_id()
 *   COMMIT
 *
 * Tenant isolation is the same as `userTx(userId)`: the memberships are read under RLS with only `app.user_id` set
 * (SET LOCAL, so it ends with the transaction), and that user id comes from the session row itself, so a token only
 * ever reads its own user's memberships. With no matching session `set_config` never runs, `app_current_user_id()` is
 * NULL and the second statement sees no rows. `sessions` and `users` are auth tables (no RLS), as for Better Auth.
 *
 * `token` must already be verified (the signed cookie); this function does not check expiry (the caller does).
 */
export async function sessionWithMemberships(base: PrismaClient, token: string): Promise<SessionAuth | null> {
  const [rows, memberships] = await base.$transaction([
    base.$queryRaw<(SessionUserRow & { _shop: string; _user: string })[]>`
      SELECT s."id", s."userId", s."expiresAt", s."createdAt", s."updatedAt", s."activeShopId",
             u."name", u."email", u."emailVerified", u."twoFactorEnabled",
             set_config('app.shop_id', '', true) AS "_shop", set_config('app.user_id', s."userId", true) AS "_user"
        FROM "sessions" s
        JOIN "users" u ON u."id" = s."userId"
       WHERE s."token" = ${token}`,
    base.$queryRaw<SessionAuthMembership[]>`
      SELECT m."shopId", m."role"::text AS "role", m."status"::text AS "status", m."createdAt", m."deactivatedAt"
        FROM "memberships" m
       WHERE m."userId" = app_current_user_id()
       ORDER BY m."createdAt" ASC, m."id" ASC`,
  ]);
  const row = rows[0];
  if (!row) return null;
  return {
    session: {
      id: row.id,
      userId: row.userId,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      activeShopId: row.activeShopId,
    },
    user: { id: row.userId, name: row.name, email: row.email, emailVerified: row.emailVerified, twoFactorEnabled: row.twoFactorEnabled },
    memberships,
  };
}
