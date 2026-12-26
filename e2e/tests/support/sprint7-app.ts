import type { Page, Route } from '@playwright/test';
import {
  ChangelogFile,
  DataImportPreviewResponse,
  DataImportPreviewRowsResponse,
  ImportBatchDetail,
  MeResponse,
  SessionListResponse,
  TicketStatusListResponse,
  type ChangelogEntry,
  type ImportBatchStatus,
} from '@repairos/contracts';
import { SHOP_SETTINGS } from './fixtures';
import { ME_WITH_SHOP, apiError } from './mock-api';
import { statusList } from './sprint2';
import { meBillingFor, mockSprint6, meWith, type BillingState, type Sprint6Options } from './sprint6';

/*
 * Sprint 7 fake (mocked web e2e): account security (Better Auth two-factor + RepairOS session routes), imports (a small
 * state machine: read → dry run → commit → running → done → undo), onboarding, support, help data and the changelog.
 * Every response is parsed with the shared contracts (or the web's help schema shape), so a contract change breaks loudly.
 */

export const TOTP_URI = 'otpauth://totp/RepairOS:alex%40fixitphones.co.uk?secret=JBSWY3DPEHPK3PXP&issuer=RepairOS&digits=6&period=30';
export const BACKUP_CODES = ['a1b2-c3d4', 'e5f6-g7h8', 'i9j0-k1l2', 'm3n4-o5p6', 'q7r8-s9t0', 'u1v2-w3x4', 'y5z6-a7b8', 'c9d0-e1f2', 'g3h4-i5j6', 'k7l8-m9n0'];
export const GOOD_CODE = '123456';

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

export interface Sprint7World {
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  backupCodesLeft: number;
  /** false: the session is older than an hour, so revoking needs the password (SESSION_NOT_FRESH). */
  sessionFresh: boolean;
  twoFactorPromptDismissedAt: string | null;
  lastSeenChangelogAt: string | null;
  welcomeSeenAt: string | null;
  isOwner: boolean;
  flags: Record<string, boolean>;
  dismissed: string[];
  runningImport: MeResponse['runningImport'];
  billing: BillingState;
  sessions: SessionListResponse['items'];
  batches: ImportBatchDetail[];
  /** GETs of the running batch before it completes. */
  pollsToFinish: number;
  usageAnalytics: boolean;
  /** false: GET /api/me answers 401 until sign-in (+ 2FA) completes. */
  signedIn: boolean;
  /** Review B1: wrong session-side 2FA codes (generate-backup-codes, disable); 5 → locked (429 + Retry-After). */
  twoFactorFailures: number;
  /** Review B1: two-step codes are locked until this time (ms), shared with the sign-in step. */
  twoFactorLockedUntil: number | null;
  /** Review S7: the password re-check before revoking sessions answers 429 with this Retry-After (seconds). */
  recheckRateLimitedFor: number | null;
}

/** The default statuses (Sprint 2): st_parts is 'Waiting for parts', st_in_repair 'In repair'. */
export const STATUSES = TicketStatusListResponse.parse({ items: statusList() });

const HELP_ARTICLES = [
  { slug: 'import-customers-and-devices', title: 'Import customers and devices', summary: 'Bring your customer list across.', area: 'imports', routes: ['/customers/import', '/settings/imports'], status: 'published' },
  { slug: 'two-step-verification-and-sessions', title: 'Two-step verification and sessions', summary: 'Protect your account with a code.', area: 'account', routes: ['/profile/security'], status: 'published' },
  { slug: 'check-in-a-device', title: 'Check in a device', summary: 'Book a repair in under a minute.', area: 'tickets', routes: ['/tickets', '/tickets/new'], status: 'published' },
  { slug: 'find-a-ticket', title: 'Find a ticket', summary: 'Search by name, phone or IMEI.', area: 'tickets', routes: ['/tickets'], status: 'published' },
];

/** `/help-data/index.json` (apps/web/src/app/help-data): article metadata plus the route-template → slugs map. */
export const HELP_INDEX = {
  articles: HELP_ARTICLES,
  routes: HELP_ARTICLES.reduce<Record<string, string[]>>((m, a) => {
    for (const r of a.routes) (m[r] ??= []).push(a.slug);
    return m;
  }, {}),
};

export function helpArticle(slug: string) {
  const entry = HELP_INDEX.articles.find((a) => a.slug === slug) ?? { slug, title: 'Article', summary: 'Summary', area: 'x', routes: [] };
  return {
    ...entry,
    body: [
      '## Before you start',
      'Export your customers from your old system as CSV.',
      ':::market GB',
      'Phone numbers are read as UK numbers.',
      ':::',
      ':::market US',
      'Phone numbers are read as US numbers.',
      ':::',
      '## Steps',
      '1. Download the template.',
      '2. Upload your file.',
    ].join('\n'),
    video: { provider: 'none', title: `${entry.title} video` },
    related: slug === 'import-customers-and-devices' ? [{ slug: 'two-step-verification-and-sessions', title: 'Two-step verification and sessions', summary: 'Protect your account with a code.' }] : [],
  };
}

export const CHANGELOG: ChangelogEntry[] = ChangelogFile.parse({
  entries: [
    { id: '2026-12-26-imports', date: '2026-12-26', title: 'Import customers and open repairs', summary: 'Bring your customers and repairs across from your old system.', body: 'Go to **Customers → Import**.', help: 'import-customers-and-devices' },
    { id: '2026-12-20-two-step', date: '2026-12-20', title: 'Two-step verification', summary: 'Protect your account with a code from your phone.', body: 'Turn it on in **Profile → Security**.' },
    {
      id: '2026-12-26-maintenance',
      date: '2026-12-26',
      title: 'Planned maintenance',
      summary: 'RepairOS may be unavailable for up to 30 minutes.',
      body: 'We are upgrading the database.',
      banner: true,
      severity: 'warning',
      startsAt: iso(3_600_000),
      endsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    },
  ],
}).entries;

export function sessionsFixture(): SessionListResponse['items'] {
  return SessionListResponse.parse({
    items: [
      { id: 'ses_1', isCurrent: true, userAgent: 'x', browser: 'Chrome 131', os: 'macOS', deviceKind: 'desktop', ipAddress: '81.2.69.160', createdAt: iso(86_400_000 * 3), lastActiveAt: iso(1_000) },
      { id: 'ses_2', isCurrent: false, userAgent: 'x', browser: 'Safari 18', os: 'iPadOS', deviceKind: 'tablet', ipAddress: '81.2.69.161', createdAt: iso(86_400_000 * 10), lastActiveAt: iso(3_600_000) },
      { id: 'ses_3', isCurrent: false, userAgent: 'x', browser: 'Edge 131', os: 'Windows', deviceKind: 'desktop', ipAddress: '81.2.69.162', createdAt: iso(86_400_000 * 20), lastActiveAt: iso(86_400_000 * 2) },
    ],
  }).items;
}

export function batchFixture(o: Partial<ImportBatchDetail> = {}): ImportBatchDetail {
  const createdAt = o.createdAt ?? iso(3_600_000);
  const completedAt = o.completedAt === undefined ? iso(3_000_000) : o.completedAt;
  const until = completedAt ? new Date(Date.parse(completedAt) + 7 * 86_400_000).toISOString() : null;
  return ImportBatchDetail.parse({
    id: 'imp_1',
    kind: 'customers',
    status: 'COMPLETED_WITH_ERRORS',
    fileName: 'customers.csv',
    rowCount: 120,
    progressRows: 120,
    createdCount: 104,
    updatedCount: 0,
    skippedCount: 11,
    errorCount: 5,
    warningCount: 3,
    mergedCount: 0,
    devicesCreatedCount: 30,
    customersCreatedCount: 0,
    existingMode: 'SKIP',
    ticketNumbers: null,
    createdBy: { userId: 'usr_1', name: 'Alex Morgan' },
    createdByName: 'Alex Morgan',
    createdAt,
    startedAt: createdAt,
    completedAt,
    undoneAt: null,
    undoneBy: null,
    undoUntil: until,
    errorCsvUrl: null,
    version: 1,
    mapping: [
      { index: 0, header: 'Name', field: 'Full name' },
      { index: 1, header: 'Mobile', field: 'Phone' },
      { index: 4, header: 'Passcode', field: null },
    ],
    statusMapping: null,
    canResume: false,
    undo: { allowed: !!completedAt, until, blockers: [], deletes: { customers: 104, devices: 30, tickets: 0 } },
    ...o,
  });
}

const col = (index: number, header: string, samples: string[], field: string | null, neverImported = false) => ({
  index,
  header,
  samples,
  field,
  suggestedField: field,
  autoMatched: field !== null,
  neverImported,
});

const COLUMNS = {
  customers: [
    col(0, 'Name', ['Jane Smith', 'Ali Khan', 'Mary Ann Jones'], 'full_name'),
    col(1, 'Mobile', ['07700 900123', '07700 900456'], 'phone'),
    col(2, 'Email', ['jane@example.com'], 'email'),
    col(3, 'Device', ['iPhone 13'], 'device_model'),
    col(4, 'Passcode', ['1234'], null, true),
  ],
  tickets: [
    col(0, 'Ticket #', ['4512', '4513'], 'external_ref'),
    col(1, 'Customer', ['Jane Smith'], 'customer_name'),
    col(2, 'Phone', ['07700 900123'], 'customer_phone'),
    col(3, 'Issue', ['Cracked screen'], 'problem'),
    col(4, 'Status', ['Awaiting parts', 'Completed'], 'status'),
  ],
};

let previewSeq = 0;

/** A dry run as the API answers it (auto-matched on upload; `mapping` / `statusMapping` echo a check). */
function previewResponse(kind: 'customers' | 'tickets', input: { mapping?: { index: number; header: string; field: string }[]; statusMapping?: Record<string, string> } = {}) {
  previewSeq += 1;
  const columns = COLUMNS[kind].map((c) => {
    const m = input.mapping?.find((x) => x.index === c.index);
    return m ? { ...c, field: m.field === 'IGNORE' ? null : m.field } : c;
  });
  const mapping = columns.map((c) => ({ index: c.index, header: c.header, field: c.field ?? 'IGNORE' }));
  const sm = input.statusMapping ?? {};
  const statusValues =
    kind === 'tickets'
      ? [
          { value: 'Awaiting parts', key: 'awaiting parts', rowCount: 14, suggestedStatusId: 'st_parts', mappedTo: sm['awaiting parts'] ?? 'st_parts', closedOnly: false },
          { value: 'Completed', key: 'completed', rowCount: 4, suggestedStatusId: null, mappedTo: 'SKIP', closedOnly: true },
          { value: 'In repair', key: 'in repair', rowCount: 2, suggestedStatusId: 'st_in_repair', mappedTo: sm['in repair'] ?? 'st_in_repair', closedOnly: false },
        ]
      : undefined;
  const customers = kind === 'customers';
  return DataImportPreviewResponse.parse({
    previewId: `prv_${kind}_${previewSeq}`,
    kind,
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    fileName: `${kind}.csv`,
    separator: ',',
    encodingConverted: false,
    rowCount: customers ? 120 : 20,
    columns,
    mapping,
    mappingProblems: [],
    notices: customers
      ? [
          { code: 'PASSCODE_IGNORED', level: 'info', text: "“Passcode” looks like device passcodes. It's never imported." },
          { code: 'PHONE_REGION', level: 'info', text: 'Phone numbers without a country code are read as UK numbers.' },
        ]
      : [
          { code: 'DATE_ORDER', level: 'info', text: "Dates are read as DD/MM/YYYY, your shop's format. 2025-03-04 also works." },
          { code: 'DEPOSIT_NOTE', level: 'info', text: 'Deposits paid before aren\'t recorded as payments. Record them at checkout as “Paid before RepairOS”.' },
        ],
    existingMode: 'SKIP',
    statusValues,
    dateOrder: 'DMY',
    counts: customers
      ? { create: 104, addDevice: 30, fill: 0, skip: 11, merge: 0, error: 5, warning: 3, createWithCustomer: 0, devices: 30, importable: 115 }
      : { create: 14, addDevice: 0, fill: 0, skip: 4, merge: 0, error: 0, warning: 1, createWithCustomer: 2, devices: 0, importable: 16 },
    ticketNumberPreview: customers ? null : { from: 1043, to: 1058, fromLabel: 'T-1043', toLabel: 'T-1058' },
    canCommit: true,
  });
}

const display = (o: Partial<Record<'name' | 'phone' | 'email' | 'device' | 'externalRef' | 'statusName', string | null>>) => ({
  name: null,
  phone: null,
  email: null,
  device: null,
  externalRef: null,
  statusName: null,
  ...o,
});
const row = (rowNumber: number, outcome: string, d: ReturnType<typeof display>, messages: { field: string | null; level: 'error' | 'warning'; code: string; text: string }[] = []) => ({
  rowNumber,
  outcome,
  skipReason: null,
  mergeWithRow: null,
  existingCustomer: null,
  existingTicket: null,
  addsDevice: false,
  display: d,
  messages,
});

function previewRows(show: string, q: string) {
  const all = [
    row(3, 'ERROR', display({ name: 'Bob' }), [{ field: 'phone', level: 'error', code: 'PHONE_INVALID', text: "Phone: isn't a valid number for the UK" }]),
    row(7, 'CREATE', display({ name: 'Jane Smith', phone: '+44 7700 900123', email: 'jane@example.com', device: 'iPhone 13 · IMEI …4521' }), [
      { field: 'imei', level: 'warning', code: 'IMEI_EXCEL', text: 'IMEI: Excel shortened this number. Format the column as text.' },
    ]),
    row(8, 'CREATE', display({ name: 'Ali Khan', phone: '+44 7700 900456' })),
  ];
  const rows = all.filter((r) => {
    if (q && !`${r.rowNumber} ${r.display.name} ${r.display.phone ?? ''}`.toLowerCase().includes(q.toLowerCase())) return false;
    if (show === 'errors') return r.messages.some((m) => m.level === 'error');
    if (show === 'warnings') return r.messages.some((m) => m.level === 'warning');
    if (show === 'problems') return r.messages.length > 0;
    return true;
  });
  return DataImportPreviewRowsResponse.parse({ rows, nextCursor: null, total: rows.length });
}

export interface Sprint7Options extends Omit<Sprint6Options, 'me'> {
  me?: MeResponse;
  world?: Partial<Sprint7World>;
  /** Serve help data (default true). */
  help?: boolean;
}

export interface Sprint7Api {
  world: Sprint7World;
  calls: (method: string, path: string) => { method: string; path: string; search: string; body: unknown }[];
  meNow: () => MeResponse;
}

export async function mockSprint7(page: Page, opts: Sprint7Options = {}): Promise<Sprint7Api> {
  // Preview ids restart per test: the upload is prv_<kind>_1, the first check prv_<kind>_2.
  previewSeq = 0;
  const base = opts.me ?? ME_WITH_SHOP;
  const world: Sprint7World = {
    emailVerified: true,
    twoFactorEnabled: false,
    backupCodesLeft: 0,
    sessionFresh: true,
    twoFactorPromptDismissedAt: null,
    lastSeenChangelogAt: '2026-12-21T00:00:00.000Z',
    welcomeSeenAt: '2026-12-01T00:00:00.000Z',
    isOwner: base.role === 'OWNER',
    flags: { 'import.openTickets': true, 'help.videos': true, 'security.2faPrompt': true, 'site.earlyAccess': false },
    dismissed: [],
    runningImport: undefined,
    billing: 'active',
    sessions: sessionsFixture(),
    batches: [],
    pollsToFinish: 1,
    usageAnalytics: true,
    signedIn: true,
    twoFactorFailures: 0,
    twoFactorLockedUntil: null,
    recheckRateLimitedFor: null,
    ...opts.world,
  };
  const isOwnerBilling = base.permissions.includes('billing.manage');
  const meNow = () =>
    meWith(
      {
        user: {
          ...base.user,
          emailVerified: world.emailVerified,
          twoFactorEnabled: world.twoFactorEnabled,
          backupCodesLeft: world.backupCodesLeft,
          twoFactorPromptDismissedAt: world.twoFactorPromptDismissedAt,
          // The API's `shouldPromptTwoFactor` (owner, 2FA off, flag on, not dismissed in the last 14 days).
          showTwoFactorPrompt:
            world.isOwner &&
            !world.twoFactorEnabled &&
            world.flags['security.2faPrompt'] === true &&
            (!world.twoFactorPromptDismissedAt || Date.now() - Date.parse(world.twoFactorPromptDismissedAt) >= 14 * 86_400_000),
          lastSeenChangelogAt: world.lastSeenChangelogAt,
        },
        memberships: base.memberships.map((m) => (m.shopId === base.activeShop?.id ? { ...m, isOwner: world.isOwner, welcomeSeenAt: world.welcomeSeenAt } : m)),
        flags: world.flags,
        dismissedAnnouncementIds: world.dismissed,
        runningImport: world.runningImport,
        billing: meBillingFor(world.billing, isOwnerBilling),
        deployment: { staging: true, billingProvider: 'stripe' },
      },
      base,
    );
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body });
  const polls = new Map<string, number>();

  if (opts.help !== false) {
    await page.route('**/help-data/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/help-data/index.json') return json(route, HELP_INDEX);
      if (path === '/help-data/changelog.json') return json(route, { entries: CHANGELOG });
      const m = /^\/help-data\/articles\/([^/]+)$/.exec(path);
      if (m) return json(route, helpArticle(decodeURIComponent(m[1]!)));
      return route.fulfill({ status: 404, body: 'not found' });
    });
  }

  /** Revoke routes (ask 8): an old session needs `{ password }`; the wrong one is 400 PASSWORD_INCORRECT. */
  const freshness = (r: Route) => {
    if (world.sessionFresh) return null;
    const body = (r.request().postDataJSON() ?? {}) as { password?: string };
    // Review S7: over the per-user / per-IP re-check budget → 429 with Retry-After, before the password is looked at.
    if (body.password !== undefined && world.recheckRateLimitedFor !== null) {
      return r.fulfill({ status: 429, json: apiError(429, 'RATE_LIMITED', 'Too many wrong passwords. Try again later.'), headers: { 'retry-after': String(world.recheckRateLimitedFor) } });
    }
    if (body.password === undefined) return json(r, apiError(403, 'SESSION_NOT_FRESH', 'Enter your password to continue'), 403);
    if (body.password !== 'correct horse') return json(r, apiError(400, 'PASSWORD_INCORRECT', 'Password incorrect'), 400);
    return null;
  };
  const batchById = (id: string) => world.batches.find((b) => b.id === id);
  /**
   * Review B1 (apps/api auth-front `verifySessionCode`): a code typed while signed in. Locked → 429 + Retry-After; a
   * wrong code → 400 VALIDATION_FAILED on `code` (+1 failure, 5 → locked for 15 minutes); a right one clears the count.
   */
  const sessionCode = (r: Route, code: string, ok: boolean) => {
    const now = Date.now();
    if (world.twoFactorLockedUntil && world.twoFactorLockedUntil > now) {
      return r.fulfill({
        status: 429,
        json: apiError(429, 'RATE_LIMITED', 'Too many wrong codes. Try again in 15 minutes.'),
        headers: { 'retry-after': String(Math.ceil((world.twoFactorLockedUntil - now) / 1000)) },
      });
    }
    if (ok) {
      world.twoFactorFailures = 0;
      return null;
    }
    world.twoFactorFailures += 1;
    if (world.twoFactorFailures >= 5) world.twoFactorLockedUntil = now + 15 * 60_000;
    return json(r, { ...apiError(400, 'VALIDATION_FAILED', "That code isn't right. Try the current code from your app."), issues: [{ path: ['code'], message: "That code isn't right" }] }, 400);
  };
  const handlers: Record<string, (route: Route) => Promise<void> | void> = {
    'GET /api/me': (r) => (world.signedIn ? json(r, meNow()) : json(r, apiError(401, 'UNAUTHENTICATED', 'Sign in to continue'), 401)),
    'GET /api/shop': (r) => json(r, { ...SHOP_SETTINGS, shop: { ...SHOP_SETTINGS.shop, usageAnalytics: world.usageAnalytics } }),
    'POST /api/auth/sign-in/email': (r) => {
      if (world.twoFactorEnabled) return json(r, { twoFactorRedirect: true });
      world.signedIn = true;
      return json(r, { redirect: false, token: 'x', user: base.user });
    },
    // ---------- account security ----------
    'POST /api/auth/two-factor/enable': (r) => {
      // Review B1: refused while 2FA is on (turn it off first).
      if (world.twoFactorEnabled) return json(r, apiError(409, 'CONFLICT', 'Two-step verification is already on. Turn it off first to set it up again.'), 409);
      const body = r.request().postDataJSON() as { password?: string };
      if (body.password !== 'correct horse') return json(r, { code: 'INVALID_PASSWORD', message: 'Invalid password' }, 400);
      return json(r, { totpURI: TOTP_URI, backupCodes: BACKUP_CODES });
    },
    'POST /api/auth/two-factor/verify-totp': (r) => {
      const body = r.request().postDataJSON() as { code?: string };
      if (body.code !== GOOD_CODE) return json(r, { code: 'INVALID_TWO_FACTOR_CODE', message: 'Invalid code' }, 401);
      if (!world.signedIn) world.signedIn = true;
      else {
        world.twoFactorEnabled = true;
        world.backupCodesLeft = 10;
      }
      return json(r, { token: 'x', user: base.user });
    },
    'POST /api/auth/two-factor/verify-backup-code': (r) => {
      const body = r.request().postDataJSON() as { code?: string };
      if (!BACKUP_CODES.includes(body.code ?? '')) return json(r, { code: 'INVALID_BACKUP_CODE', message: 'Invalid backup code' }, 401);
      world.backupCodesLeft = Math.max(0, (world.backupCodesLeft || 10) - 1);
      world.signedIn = true;
      return json(r, { token: 'x', user: base.user });
    },
    'POST /api/auth/two-factor/disable': (r) => {
      world.twoFactorEnabled = false;
      world.backupCodesLeft = 0;
      return json(r, { status: true });
    },
    'POST /api/auth/two-factor/generate-backup-codes': (r) => {
      // Review B1: `TwoFactorBackupCodesInput` { password, code }: a current authenticator code; backup codes refused.
      const body = (r.request().postDataJSON() ?? {}) as { password?: string; code?: string };
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!/^\d{6}$/.test(code)) {
        return json(r, { ...apiError(400, 'VALIDATION_FAILED', 'Enter the 6-digit code from your authenticator app'), issues: [{ path: ['code'], message: 'Enter the 6-digit code' }] }, 400);
      }
      const refused = sessionCode(r, code, code === GOOD_CODE);
      if (refused) return refused;
      if (body.password !== 'correct horse') return json(r, { code: 'INVALID_PASSWORD', message: 'Invalid password' }, 400);
      world.backupCodesLeft = 10;
      return json(r, { status: true, backupCodes: BACKUP_CODES });
    },
    'POST /api/auth/change-password': (r) => {
      const body = r.request().postDataJSON() as { currentPassword?: string };
      if (body.currentPassword !== 'correct horse') return json(r, { code: 'INVALID_PASSWORD', message: 'Invalid password' }, 400);
      world.sessions = world.sessions.filter((s) => s.isCurrent);
      return json(r, { token: null });
    },
    'POST /api/auth/send-verification-email': (r) => json(r, { status: true }),
    'GET /api/me/sessions': (r) => json(r, SessionListResponse.parse({ items: world.sessions })),
    'DELETE /api/me/sessions/:id': (r) => {
      const stale = freshness(r);
      if (stale) return stale;
      const id = new URL(r.request().url()).pathname.split('/').pop()!;
      world.sessions = world.sessions.filter((s) => s.id !== id);
      return r.fulfill({ status: 204 });
    },
    'POST /api/me/sessions/revoke-others': (r) => {
      const stale = freshness(r);
      if (stale) return stale;
      const n = world.sessions.filter((s) => !s.isCurrent).length;
      world.sessions = world.sessions.filter((s) => s.isCurrent);
      return json(r, { revoked: n });
    },
    'POST /api/me/2fa-prompt-dismiss': (r) => {
      world.twoFactorPromptDismissedAt = new Date().toISOString();
      return r.fulfill({ status: 204 });
    },
    // ---------- onboarding / help / announcements ----------
    'POST /api/me/welcome-seen': (r) => {
      world.welcomeSeenAt = new Date().toISOString();
      return r.fulfill({ status: 204 });
    },
    'POST /api/onboarding/tour-opened': (r) => r.fulfill({ status: 204 }),
    'POST /api/onboarding/skips': (r) => r.fulfill({ status: 204 }),
    'DELETE /api/onboarding/skips/:key': (r) => r.fulfill({ status: 204 }),
    'POST /api/me/changelog-seen': (r) => {
      world.lastSeenChangelogAt = new Date().toISOString();
      return r.fulfill({ status: 204 });
    },
    'POST /api/me/announcements/:id/dismiss': (r) => {
      world.dismissed.push(decodeURIComponent(new URL(r.request().url()).pathname.split('/')[4]!));
      return r.fulfill({ status: 204 });
    },
    'POST /api/support/requests': (r) => json(r, { id: 'sup_1' }, 201),
    // ---------- imports ----------
    'GET /api/ticket-statuses': (r) => json(r, STATUSES),
    'GET /api/imports/:kind/template.csv': (r) =>
      r.fulfill({ status: 200, body: 'first_name,last_name,phone\r\nJane,Smith,07700 900123\r\n', headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="repairos-customers-template.csv"' } }),
    'POST /api/imports/:kind/preview': (r) => {
      const kind = new URL(r.request().url()).pathname.split('/')[3] as 'customers' | 'tickets';
      if (kind === 'tickets' && !world.flags['import.openTickets']) return json(r, apiError(404, 'NOT_FOUND', 'Not found'), 404);
      return json(r, previewResponse(kind));
    },
    'POST /api/imports/previews/:id/check': (r) => {
      const previewId = new URL(r.request().url()).pathname.split('/')[4]!;
      const body = r.request().postDataJSON() as { mapping?: { index: number; header: string; field: string }[]; statusMapping?: Record<string, string> };
      return json(r, previewResponse(previewId.includes('tickets') ? 'tickets' : 'customers', body));
    },
    'GET /api/imports/previews/:id/rows': (r) => {
      const s = new URL(r.request().url()).searchParams;
      return json(r, previewRows(s.get('show') ?? 'problems', s.get('q') ?? ''));
    },
    'GET /api/imports/previews/:id/result.csv': (r) =>
      r.fulfill({ status: 200, body: 'row,outcome,messages\r\n3,ERROR,Phone invalid\r\n', headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="repairos-customers-dry-run-2026-12-26.csv"' } }),
    'POST /api/imports/previews/:id/commit': (r) => {
      if (world.runningImport) return json(r, { ...apiError(409, 'CONFLICT', 'An import is running'), code: 'IMPORT_IN_PROGRESS', details: { batchId: world.runningImport.batchId } }, 409);
      const previewId = new URL(r.request().url()).pathname.split('/')[4]!;
      const isTickets = previewId.includes('tickets');
      const id = `imp_${world.batches.length + 1}`;
      world.batches.unshift(
        batchFixture({
          id,
          kind: isTickets ? 'tickets' : 'customers',
          fileName: isTickets ? 'tickets.csv' : 'customers.csv',
          status: 'RUNNING',
          rowCount: isTickets ? 20 : 120,
          progressRows: isTickets ? 8 : 60,
          createdCount: isTickets ? 16 : 104,
          devicesCreatedCount: isTickets ? 0 : 30,
          customersCreatedCount: isTickets ? 2 : 0,
          errorCount: isTickets ? 0 : 5,
          ticketNumbers: isTickets ? { from: 1043, to: 1058, fromLabel: 'T-1043', toLabel: 'T-1058' } : null,
          completedAt: null,
          createdAt: new Date().toISOString(),
        }),
      );
      return json(r, { batchId: id, status: 'QUEUED' }, 202);
    },
    'GET /api/imports': (r) => json(r, { items: world.batches, nextCursor: null }),
    'GET /api/imports/:id': (r) => {
      const id = new URL(r.request().url()).pathname.split('/').pop()!;
      const b = batchById(id);
      if (!b) return json(r, apiError(404, 'NOT_FOUND', "This import doesn't exist"), 404);
      const n = (polls.get(id) ?? 0) + 1;
      polls.set(id, n);
      if ((b.status === 'RUNNING' || b.status === 'QUEUED') && n > world.pollsToFinish) {
        const done: ImportBatchStatus = b.errorCount ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
        const completedAt = new Date().toISOString();
        const until = new Date(Date.now() + 7 * 86_400_000).toISOString();
        Object.assign(b, {
          status: done,
          progressRows: b.rowCount,
          completedAt,
          undoUntil: until,
          errorCsvUrl: b.errorCount ? `/api/imports/${id}/errors.csv` : null,
          undo: { allowed: true, until, blockers: [], deletes: { customers: b.kind === 'tickets' ? b.customersCreatedCount : b.createdCount, devices: b.devicesCreatedCount, tickets: b.kind === 'tickets' ? b.createdCount : 0 } },
        });
        if (world.runningImport?.batchId === id) world.runningImport = undefined;
      } else if (b.status === 'UNDOING' && n > world.pollsToFinish) {
        Object.assign(b, {
          status: 'UNDONE',
          undoneAt: new Date().toISOString(),
          undoneBy: { userId: 'usr_1', name: 'Alex Morgan' },
          undoUntil: null,
          undo: { allowed: false, until: null, blockers: [], deletes: b.undo.deletes },
          version: b.version + 1,
        });
      }
      return json(r, ImportBatchDetail.parse(b));
    },
    'GET /api/imports/:id/errors.csv': (r) =>
      batchById(new URL(r.request().url()).pathname.split('/')[3]!)?.errorsPurged
        ? json(r, { ...apiError(410, 'NOT_FOUND', 'Error details are no longer available.'), code: 'IMPORT_ERRORS_PURGED', details: { purgedAt: new Date().toISOString() } }, 410)
        : r.fulfill({ status: 200, body: 'row,outcome,field,problem\r\n3,ERROR,phone,Phone invalid\r\n', headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="repairos-customers-import-errors-2026-12-26.csv"' } }),
    'POST /api/imports/:id/resume': (r) => {
      const id = new URL(r.request().url()).pathname.split('/')[3]!;
      const b = batchById(id);
      if (!b) return json(r, apiError(404, 'NOT_FOUND', 'x'), 404);
      Object.assign(b, { status: 'QUEUED', canResume: false });
      polls.set(id, 0);
      return json(r, ImportBatchDetail.parse(b), 202);
    },
    // Review S5: stuck batches (detail `stuck`, `canRetry`, `canCancel`).
    'POST /api/imports/:id/retry': (r) => {
      const id = new URL(r.request().url()).pathname.split('/')[3]!;
      const b = batchById(id);
      if (!b) return json(r, apiError(404, 'NOT_FOUND', 'x'), 404);
      if (!b.stuck) return json(r, { ...apiError(409, 'CONFLICT', 'Not stuck'), code: 'IMPORT_NOT_STUCK', details: { batchId: id, stuckAfterMinutes: 10 } }, 409);
      Object.assign(b, { stuck: false, canRetry: false, canCancel: false });
      polls.set(id, 0);
      return json(r, ImportBatchDetail.parse(b), 202);
    },
    'POST /api/imports/:id/cancel': (r) => {
      const id = new URL(r.request().url()).pathname.split('/')[3]!;
      const b = batchById(id);
      if (!b) return json(r, apiError(404, 'NOT_FOUND', 'x'), 404);
      if (!b.stuck) return json(r, { ...apiError(409, 'CONFLICT', 'Not stuck'), code: 'IMPORT_NOT_STUCK', details: { batchId: id, stuckAfterMinutes: 10 } }, 409);
      // QUEUED / RUNNING → FAILED (what was applied stays; Resume continues). UNDOING before deleting → back to completed.
      if (b.status === 'UNDOING') Object.assign(b, { status: b.errorCount ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED', lastError: 'Undo was cancelled before anything was deleted. You can try again.' });
      else Object.assign(b, { status: 'FAILED', canResume: true, lastError: `Cancelled at row ${b.progressRows}. Resume to continue.` });
      Object.assign(b, { stuck: false, canRetry: false, canCancel: false, version: b.version + 1 });
      if (world.runningImport?.batchId === id) world.runningImport = undefined;
      return json(r, ImportBatchDetail.parse(b), 202);
    },
    'POST /api/imports/:id/undo': (r) => {
      const id = new URL(r.request().url()).pathname.split('/')[3]!;
      const b = batchById(id);
      if (!b) return json(r, apiError(404, 'NOT_FOUND', 'x'), 404);
      if (!b.undo.allowed) return json(r, { ...apiError(409, 'CONFLICT', 'Blocked'), code: 'IMPORT_UNDO_BLOCKED', details: { blockers: b.undo.blockers } }, 409);
      Object.assign(b, { status: 'UNDOING' });
      polls.set(id, 0);
      return json(r, ImportBatchDetail.parse(b), 202);
    },
    ...opts.handlers,
  };
  const api = await mockSprint6(page, { ...opts, me: base, billing: { state: world.billing, ...opts.billing }, handlers });
  return { world, calls: api.calls, meNow };
}
