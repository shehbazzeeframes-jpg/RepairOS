/**
 * PERF-01: the user-level part of GET /api/me in the caller's transaction, as raw SQL so the same reads work in a
 * `userTx` (only app.user_id set) and in the active shop's scoped transaction (app.shop_id and app.user_id set):
 *
 * - memberships: `memberships_self_read` (the user's own rows) plus `shops_member_read` for the shop names, the
 *   policies `userTx` relies on. Filtering by `app_current_user_id()` and ACTIVE keeps the rows identical in both
 *   transactions (in a shop transaction the tenant policy would also show the shop's other members: not selected).
 * - owned shops' billing: `app_owned_shops_billing()` (DEFINER, by app.user_id).
 * - users, two_factors, user_announcement_dismissals: auth tables without RLS, filtered by the user id.
 *
 * Statements run one after another on the transaction's connection; they are issued together (Promise.all) so the
 * connection never waits on the event loop between them.
 */
import { ANNOUNCEMENT_DISMISSAL_WINDOW_DAYS } from '@repairos/contracts';
import { type MembershipStatus, ownedShopsBilling, type RawSqlTx, type Role } from '@repairos/db';

export interface MeMembershipRow {
  id: string;
  shopId: string;
  shopName: string;
  role: Role;
  status: MembershipStatus;
  lowStockDigest: boolean;
  welcomeSeenAt: Date | null;
}

export interface MeUserRow {
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  twoFactorPromptDismissedAt: Date | null;
  lastSeenChangelogAt: Date | null;
}

export async function meUserData(tx: RawSqlTx, userId: string, now: Date) {
  // timestamp(3) column holding UTC: bind a UTC `timestamp`, not a timestamptz (same rule as `utcTs`).
  const since = new Date(now.getTime() - ANNOUNCEMENT_DISMISSAL_WINDOW_DAYS * 86_400_000);
  const [memberships, owned, users, twoFactors, dismissals] = await Promise.all([
    tx.$queryRaw<MeMembershipRow[]>`
      SELECT m."id", m."shopId", s."name" AS "shopName", m."role"::text AS "role", m."status"::text AS "status",
             m."lowStockDigest", m."welcomeSeenAt"
        FROM "memberships" m
        JOIN "shops" s ON s."id" = m."shopId"
       WHERE m."userId" = app_current_user_id() AND m."userId" = ${userId} AND m."status" = 'ACTIVE'
       ORDER BY m."createdAt" ASC, m."id" ASC`,
    ownedShopsBilling(tx),
    tx.$queryRaw<MeUserRow[]>`
      SELECT "emailVerified", "twoFactorEnabled", "twoFactorPromptDismissedAt", "lastSeenChangelogAt"
        FROM "users" WHERE "id" = ${userId}`,
    tx.$queryRaw<{ backupCodes: string; verified: boolean }[]>`
      SELECT "backupCodes", "verified" FROM "two_factors" WHERE "userId" = ${userId} LIMIT 1`,
    tx.$queryRaw<{ announcementId: string }[]>`
      SELECT "announcementId" FROM "user_announcement_dismissals"
       WHERE "userId" = ${userId} AND "dismissedAt" >= ${since.toISOString()}::timestamp
       ORDER BY "dismissedAt" ASC`,
  ]);
  return {
    memberships,
    owned,
    userRow: users[0] ?? null,
    twoFactor: twoFactors[0] ?? null,
    dismissedAnnouncementIds: dismissals.map((d) => d.announcementId),
  };
}
