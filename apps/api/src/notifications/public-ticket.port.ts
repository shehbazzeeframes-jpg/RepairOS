import { Injectable } from '@nestjs/common';
import type { PublicQuote, PublicStatusPage, QuoteDecisionValue, QuoteDecisionVia, QuoteRevisionState, QuoteTotals, SignedFileUrl } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';

/**
 * What the public status page needs from phase A (quotes, photos, logo) — those tables belong to backend engineer A
 * (Sprint 3 §2.3, §3, §4) and are not on this branch. The public module talks to this port only.
 *
 * TODO(tech lead, merge with phase A): bind `PublicTicketPort` to A's implementation (QuoteRevision / QuoteDecision /
 * Attachment / ShopPrintSettings): `latestRevision` reads the newest revision of the ticket; `decideByLink` inserts the
 * QuoteDecision (channel LINK, via, signer name, reason, IP, user agent), sets the revision state, clears/sets
 * `quoteDeclinedAt`, applies `quoteStatusTarget` (A's status change) and writes `approval_decided` (actor null). Both
 * run in the caller's transaction, which already holds the ticket row lock (lock level 4).
 */
export interface PublicRevision {
  id: string;
  number: number;
  /** Stored state (PENDING / APPROVED / DECLINED / SUPERSEDED / EXPIRED). */
  state: QuoteRevisionState;
  expiresAt: Date;
  lines: PublicQuote['lines'];
  totals: QuoteTotals;
  terms: { number: number; body: string } | null;
  decision: { decision: QuoteDecisionValue; decidedAt: Date } | null;
}

export interface LinkDecisionInput {
  ticketId: string;
  revisionId: string;
  decision: QuoteDecisionValue;
  signerName: string | null;
  reason: string | null;
  ip: string | null;
  userAgent: string | null;
  via: QuoteDecisionVia | null;
  now: Date;
}

export abstract class PublicTicketPort {
  /** Newest revision of the ticket, or null when no quote was ever sent. */
  abstract latestRevision(tx: ScopedTx, ticketId: string): Promise<PublicRevision | null>;
  /** Whether `revisionId` is any revision of this ticket (an older one → 409 QUOTE_REVISION_SUPERSEDED, else 404). */
  abstract revisionBelongsTo(tx: ScopedTx, ticketId: string, revisionId: string): Promise<boolean>;
  /** Records the customer's decision on the (pending, latest) revision; applies the status rule and the timeline. */
  abstract decideByLink(tx: ScopedTx, input: LinkDecisionInput): Promise<void>;
  /** CUSTOMER-visible, non-deleted photos with fresh signed URLs. */
  abstract customerPhotos(tx: ScopedTx, ticketId: string): Promise<PublicStatusPage['photos']>;
  /** Shop logo (signed URL), or null. */
  abstract shopLogo(tx: ScopedTx): Promise<SignedFileUrl | null>;
}

/** Default until phase A is merged: no quotes, no photos, no logo. */
@Injectable()
export class NoPhaseAPublicTicketPort extends PublicTicketPort {
  async latestRevision(): Promise<PublicRevision | null> {
    return null;
  }
  async revisionBelongsTo(): Promise<boolean> {
    return false;
  }
  async decideByLink(): Promise<void> {
    throw new Error('Quote decisions need the phase A quote tables');
  }
  async customerPhotos(): Promise<PublicStatusPage['photos']> {
    return [];
  }
  async shopLogo(): Promise<SignedFileUrl | null> {
    return null;
  }
}
