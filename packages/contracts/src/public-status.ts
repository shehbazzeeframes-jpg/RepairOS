import { z } from 'zod';
import { IsoDateTime } from './common';
import { SignedFileUrl } from './attachments';
import { CurrencyCode } from './markets';
import { Money } from './money';
import { QuoteTotals } from './tax-engine';
import { QuoteDecisionValue, QuoteLineSnapshot, QuoteRevisionState } from './ticket-items';
import type { StatusCategory, StatusSystemRole } from './ticket-statuses';
import { StatusColour } from './ticket-statuses';

/**
 * Public ticket status page and quote approval by token (Sprint 3 story §6.10, QA2, §7 SEC1–SEC2; decision B31, B34).
 *
 * - One link per ticket `{APP_URL}/s/{token}`; 128-bit CSPRNG token, base64url (22 chars). Only SHA-256(token) is
 *   used for lookup; the token is kept AES-256-GCM encrypted solely to rebuild the link for messages/receipts.
 * - Valid while the ticket is non-closed and for 30 days after closing; revoked by Reset link and by customer erase.
 *   Invalid, revoked and expired tokens get the SAME 404 `PUBLIC_LINK_NOT_FOUND` (same body, same timing).
 * - The shop is resolved FROM the token; data is then read with the scoped client of that shop only.
 * - No PII: first name only; never last name, phone, email, address, IMEI/serial, passcode or internal data.
 * - Every response: `PUBLIC_RESPONSE_HEADERS`; the web page adds a nonce CSP without inline scripts.
 * - Tokens never reach logs: the paths in `PUBLIC_TOKEN_PATH_PATTERNS` are scrubbed by `log-redact.ts`.
 */

/** base64url of 16 random bytes, no padding. */
export const PublicToken = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
export type PublicToken = z.infer<typeof PublicToken>;

export const PUBLIC_LINK_VALID_DAYS_AFTER_CLOSE = 30;

/** Paths whose token segment must be redacted from every log line (SEC1.6). */
export const PUBLIC_TOKEN_PATH_PATTERNS: readonly RegExp[] = [/\/s\/[A-Za-z0-9_-]+/g, /\/api\/public\/s\/[A-Za-z0-9_-]+/g, /\/api\/public\/unsubscribe\/[A-Za-z0-9_-]+/g, /\/u\/[A-Za-z0-9_-]+/g];

/** Replaces tokens in a URL/path with `[token]` (for log scrubbers). */
export function redactPublicTokens(s: string): string {
  return PUBLIC_TOKEN_PATH_PATTERNS.reduce((acc, re) => acc.replace(re, (m) => `${m.slice(0, m.lastIndexOf('/') + 1)}[token]`), s);
}

/**
 * SEC1.5 headers on every public API response. The web page sends the same plus its own nonce-based CSP (no inline
 * scripts) that keeps `frame-ancestors 'none'`.
 */
export const PUBLIC_RESPONSE_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

/** SEC2.2 limits (Redis store, all API instances). Exceeded → 429 RATE_LIMITED with Retry-After. */
export const PUBLIC_RATE_LIMITS = {
  pagePerIp: { max: 60, windowSeconds: 60 },
  pagePerToken: { max: 30, windowSeconds: 60 },
  decisionPerToken: { max: 5, windowSeconds: 60 },
  /** 20 invalid tokens per IP per 10 min → blocked for 15 min (enumeration guard). */
  invalidTokensPerIp: { max: 20, windowSeconds: 600, blockSeconds: 900 },
  unsubscribePerIp: { max: 10, windowSeconds: 60 },
} as const;

/** Pure link validity (SEC1.3). All non-VALID states are answered with the same 404. */
export function publicLinkState(
  link: { revokedAt: string | Date | null; purpose?: 'STATUS' | 'EMAIL_OPT_OUT' },
  ticket: { closedAt: string | Date | null } | null,
  now: Date,
): 'VALID' | 'REVOKED' | 'EXPIRED' {
  if (link.revokedAt) return 'REVOKED';
  if (link.purpose === 'EMAIL_OPT_OUT' || !ticket?.closedAt) return 'VALID';
  const closed = typeof ticket.closedAt === 'string' ? Date.parse(ticket.closedAt) : ticket.closedAt.getTime();
  return now.getTime() < closed + PUBLIC_LINK_VALID_DAYS_AFTER_CLOSE * 86_400_000 ? 'VALID' : 'EXPIRED';
}

/** `?v=` on links we send, so a decision can record how the link arrived (QA2.3). Not PII. */
export const PUBLIC_LINK_VIA_PARAM = 'v';
export const PUBLIC_LINK_VIA_CODES = { s: 'SMS', w: 'WHATSAPP', e: 'EMAIL', p: 'PRINT', c: 'COPIED' } as const;

/** `?q=` on quote links: the revision NUMBER the message announced (R8: detect an old link). Not PII. */
export const PUBLIC_LINK_REVISION_PARAM = 'q';

/** `{appUrl}/s/{token}` (+ `?v=` channel hint, `?q=` revision number, + `#quote` for the approval link). */
export function publicStatusUrl(
  appUrl: string,
  token: string,
  opts: { via?: keyof typeof PUBLIC_LINK_VIA_CODES; quote?: boolean; revisionNumber?: number } = {},
): string {
  const base = `${appUrl.replace(/\/+$/, '')}/s/${token}`;
  const params = [
    opts.via ? `${PUBLIC_LINK_VIA_PARAM}=${opts.via}` : null,
    opts.revisionNumber ? `${PUBLIC_LINK_REVISION_PARAM}=${opts.revisionNumber}` : null,
  ].filter(Boolean);
  return `${base}${params.length ? `?${params.join('&')}` : ''}${opts.quote ? '#quote' : ''}`;
}

/** Query of the public page (both optional; bad values are ignored, never an error). */
export const PublicStatusQuery = z.object({
  v: z.enum(['s', 'w', 'e', 'p', 'c']).optional().catch(undefined),
  q: z.coerce.number().int().min(1).optional().catch(undefined),
});
export type PublicStatusQuery = z.infer<typeof PublicStatusQuery>;

/** R8: true when the link announced an older revision than the latest one. */
export function linkedRevisionSuperseded(linkedNumber: number | undefined, latestNumber: number | null): boolean {
  return linkedNumber !== undefined && latestNumber !== null && linkedNumber < latestNumber;
}

/** Simple progress line (PS1.2): Received → In progress → Ready → Collected (or Cancelled). */
export const PublicProgressStep = z.enum(['RECEIVED', 'IN_PROGRESS', 'READY', 'COLLECTED', 'CANCELLED']);
export type PublicProgressStep = z.infer<typeof PublicProgressStep>;
export const PUBLIC_PROGRESS_STEPS: readonly PublicProgressStep[] = ['RECEIVED', 'IN_PROGRESS', 'READY', 'COLLECTED'];

/** 0–3 position on the progress line; CANCELLED ends the line at 3. */
export function publicProgressIndex(step: PublicProgressStep): number {
  return step === 'CANCELLED' ? 3 : PUBLIC_PROGRESS_STEPS.indexOf(step);
}

export function publicProgressStep(category: StatusCategory, systemRole: StatusSystemRole | null): PublicProgressStep {
  switch (category) {
    case 'OPEN':
      return systemRole === 'INITIAL' ? 'RECEIVED' : 'IN_PROGRESS';
    case 'WAITING':
      return 'IN_PROGRESS';
    case 'READY':
      return 'READY';
    case 'CLOSED':
      return systemRole === 'COLLECTED' ? 'COLLECTED' : 'CANCELLED';
  }
}

/** A quote as the customer sees it (no internal ids beyond the revision; no list price or tax-rate ids). */
export const PublicQuote = z.object({
  revisionId: z.string(),
  label: z.string(),
  /** Always the LATEST revision (R8). PENDING → Approve/Decline; EXPIRED → state message; decided → the decision. */
  state: QuoteRevisionState,
  lines: z.array(
    QuoteLineSnapshot.pick({ description: true, quantity: true, unitPriceMinor: true, discountMinor: true, discountPercentBp: true, totalMinor: true, warrantyDays: true, chargeMode: true }),
  ),
  totals: QuoteTotals,
  expiresAt: IsoDateTime,
  terms: z.object({ number: z.number().int(), body: z.string() }).nullable(),
  decision: z.object({ decision: QuoteDecisionValue, decidedAt: IsoDateTime }).nullable(),
  /**
   * R8: the link announced an older revision (`?q=` < latest number): banner "{shop} updated your quote" / "This is
   * quote 2, the latest. The earlier one can no longer be approved." The latest stays approvable.
   */
  linkedRevisionSuperseded: z.boolean(),
});
export type PublicQuote = z.infer<typeof PublicQuote>;

/**
 * GET /api/public/s/:token?v&q (`PublicStatusQuery`) · no auth (token) → 200 `PublicStatusPage` (also server-rendered at `/s/[token]`, readable
 * without JS). Increments `viewCount`/`lastViewedAt`. Rate limits `PUBLIC_RATE_LIMITS`.
 * Errors: 404 PUBLIC_LINK_NOT_FOUND (invalid, revoked, expired — identical), 429 RATE_LIMITED.
 */
export const PublicStatusPage = z.object({
  shop: z.object({
    name: z.string(),
    logo: SignedFileUrl.nullable(),
    /** National format, tap to call. */
    phone: z.string().nullable(),
    /** `tel:` href. */
    phoneHref: z.string().nullable(),
    addressLines: z.array(z.string()),
    /** "9:00–18:00" / "closed today", plus the week for the hours list. */
    hoursToday: z.string(),
    hours: z.array(z.object({ weekday: z.number().int().min(0).max(6), label: z.string() })),
    /** PK: WhatsApp button (`https://wa.me/...`); null elsewhere or without a number. */
    whatsappUrl: z.string().nullable(),
    locale: z.enum(['en-US', 'en-GB']),
    currency: CurrencyCode,
    timezone: z.string(),
  }),
  /** First name only ("Hi Ali"); null for business customers without a contact first name. */
  greetingName: z.string().nullable(),
  ticket: z.object({
    numberLabel: z.string(),
    /** "Apple iPhone 13" */
    deviceLabel: z.string(),
    /** `progressIndex` 0–3 = `publicProgressIndex(step)` (Cancelled sits at 3, labelled "Cancelled"). */
    status: z.object({
      name: z.string(),
      colour: StatusColour,
      changedAt: IsoDateTime,
      step: PublicProgressStep,
      progressIndex: z.number().int().min(0).max(3),
    }),
    /** OPEN/WAITING only. */
    due: z.object({ dueAt: IsoDateTime, dueHasTime: z.boolean() }).nullable(),
    /** "Collected on {date}" / "Cancelled". */
    closed: z.object({ step: z.enum(['COLLECTED', 'CANCELLED']), at: IsoDateTime }).nullable(),
  }),
  /** CUSTOMER-visible notes, newest first. */
  notes: z.array(z.object({ body: z.string(), createdAt: IsoDateTime })),
  /** CUSTOMER-visible photos (5-minute signed URLs; the page refetches on expiry). */
  photos: z.array(z.object({ id: z.string(), caption: z.string().nullable(), thumb: SignedFileUrl, full: SignedFileUrl, createdAt: IsoDateTime })),
  /** Latest revision; null when no quote was ever sent. When only an estimate exists: `estimate`. */
  quote: PublicQuote.nullable(),
  estimate: Money.nullable(),
  /** When the link stops working (closedAt + 30 days); null while open. */
  linkExpiresAt: IsoDateTime.nullable(),
});
export type PublicStatusPage = z.infer<typeof PublicStatusPage>;

/**
 * POST /api/public/s/:token/quote/:revisionId/decision · no auth (token) · POST only, `Origin`/`Sec-Fetch-Site`
 * must be same-origin (else 403 FORBIDDEN, CSRF); also accepts `application/x-www-form-urlencoded` (no-JS form
 * fallback, then 303 to `/s/{token}#quote`) → 200 `PublicDecisionResponse`.
 * Records once per revision (idempotent: a repeat returns the same result with `alreadyDecided`): decision, server
 * time, IP, user agent (≤ 300), channel LINK, `via` from `?v=` when known, typed name (≤ 80), reason (≤ 500).
 * Applies `quoteStatusTarget`; timeline `approval_decided` (actor null). Rate limit 5/min per token.
 * Errors: 400 VALIDATION_FAILED (approve without `accept: true`), 403 FORBIDDEN (cross-origin), 404
 * PUBLIC_LINK_NOT_FOUND, 409 QUOTE_REVISION_SUPERSEDED (`revisionId` is not the latest revision, R8 — the page
 * reloads to the latest), 409 QUOTE_NOT_PENDING (latest revision decided meanwhile / expired / ticket closed), 429.
 */
export const PublicDecisionInput = z
  .object({
    decision: QuoteDecisionValue,
    /** "I approve this repair for {total} and accept the terms" (required to approve). */
    accept: z.boolean().optional(),
    name: z.string().trim().max(80, 'Use 80 characters or fewer').nullish().transform((v) => v || null),
    reason: z.string().trim().max(500, 'Use 500 characters or fewer').nullish().transform((v) => v || null),
    /** From the link's `?v=` (PUBLIC_LINK_VIA_CODES key). */
    via: z.enum(['s', 'w', 'e', 'p', 'c']).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.decision === 'APPROVED' && v.accept !== true) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['accept'], message: 'Tick the box to approve the quote' });
    }
    if (v.decision === 'APPROVED' && v.reason) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: 'A reason is only for declining' });
    }
  });
export type PublicDecisionInput = z.input<typeof PublicDecisionInput>;

export const PublicDecisionResponse = z.object({
  decision: QuoteDecisionValue,
  decidedAt: IsoDateTime,
  alreadyDecided: z.boolean(),
  /** "Thanks – {shop} has been told." */
  message: z.string(),
});
export type PublicDecisionResponse = z.infer<typeof PublicDecisionResponse>;

/**
 * Email one-click unsubscribe (OP1.5, RFC 8058). Token = `PublicTicketLink` with purpose EMAIL_OPT_OUT (no expiry,
 * does one thing). Emails carry `List-Unsubscribe: <{API}/api/public/unsubscribe/{token}>` and
 * `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, plus a footer link to the web page `/u/{token}`.
 * GET /api/public/unsubscribe/:token → 200 `UnsubscribeInfo` (for the confirmation page; changes nothing).
 * POST /api/public/unsubscribe/:token (body `List-Unsubscribe=One-Click` or empty) → 200 `UnsubscribeInfo` with
 * `unsubscribed: true`: sets `serviceOptOutEmail` + consent event (EMAIL, SERVICE, WITHDRAWN, EMAIL_UNSUBSCRIBE).
 * Idempotent. Rate limit 10/min per IP. Errors: 404 PUBLIC_LINK_NOT_FOUND, 429.
 */
export const UnsubscribeInfo = z.object({ shopName: z.string(), channel: z.literal('EMAIL'), unsubscribed: z.boolean() });
export type UnsubscribeInfo = z.infer<typeof UnsubscribeInfo>;
export const LIST_UNSUBSCRIBE_POST_VALUE = 'List-Unsubscribe=One-Click';

/**
 * POST /api/tickets/:id/public-link/copy · permission `tickets.view` → 200 `PublicLinkResponse`: creates the link if
 * none is active (first use), returns it, timeline `public_link_shared` (via COPIED).
 * POST /api/tickets/:id/public-link/reset · permission `customers.manage` → 200 `{ revoked: boolean }`: revokes the
 * active token (old link → 404 "This link is no longer valid"); a new one is created on next use. Timeline
 * `public_link_revoked`, audit `public_link.revoked`. Errors: 404.
 */
export const PublicLinkResponse = z.object({ url: z.string().url(), createdNew: z.boolean(), expiresAt: IsoDateTime.nullable() });
export type PublicLinkResponse = z.infer<typeof PublicLinkResponse>;
export const ResetPublicLinkResponse = z.object({ revoked: z.boolean() });
export type ResetPublicLinkResponse = z.infer<typeof ResetPublicLinkResponse>;

export const PUBLIC_PATHS = {
  page: '/api/public/s/:token',
  decision: '/api/public/s/:token/quote/:revisionId/decision',
  unsubscribe: '/api/public/unsubscribe/:token',
  copyLink: '/api/tickets/:id/public-link/copy',
  resetLink: '/api/tickets/:id/public-link/reset',
  /** Web routes (server-rendered, no login). */
  webStatusPage: '/s/:token',
  webUnsubscribe: '/u/:token',
} as const;
