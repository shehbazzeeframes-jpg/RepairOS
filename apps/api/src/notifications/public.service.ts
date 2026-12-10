import { Inject, Injectable } from '@nestjs/common';
import {
  canDecideRevision,
  type CountryCode,
  formatPhone,
  linkedRevisionSuperseded,
  PUBLIC_LINK_VIA_CODES,
  PUBLIC_RATE_LIMITS,
  PublicDecisionInput,
  type PublicDecisionResponse,
  publicLinkState,
  publicProgressIndex,
  publicProgressStep,
  type PublicStatusPage,
  type PublicStatusQuery,
  PublicToken,
  quoteRevisionLabel,
  revisionState,
  type StatusCategory,
  type StatusColour,
  type StatusSystemRole,
  type UnsubscribeInfo,
  whatsappLink,
} from '@repairos/contracts';
import { type ScopedTx, tenantDb } from '@repairos/db';
import { hashToken, hoursToday, linkExpiresAt, loadShopCtx } from '@repairos/notifications';
import type { Response } from 'express';
import { ApiException } from '../common/errors';
import { RateLimitStore, tooMany } from '../common/rate-limit-store';
import { ZodValidationPipe } from '../common/zod';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { lockCustomers } from '../repair/locks';
import { NotifyService } from './notify.service';
import { PublicTicketPort } from './public-ticket.port';

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** One answer for invalid, revoked and expired tokens (SEC1.2): same status, same body. */
function linkNotFound(): ApiException {
  return new ApiException(404, 'PUBLIC_LINK_NOT_FOUND', 'This link is no longer valid.');
}

interface ResolvedLink {
  id: string;
  shopId: string;
  purpose: string;
  ticketId: string | null;
  customerId: string | null;
}

/**
 * Public status page, quote approval by link and the email one-click unsubscribe (§6.10, QA2, OP1.5, SEC1–SEC2).
 * The shop is resolved FROM the token (SECURITY DEFINER lookup by SHA-256 hash), then everything is read through that
 * shop's scoped client. Nothing here returns last names, phones, emails, addresses, IMEI/serial, passcodes or
 * internal notes/photos.
 */
@Injectable()
export class PublicService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
    @Inject(NotifyService) private readonly notify: NotifyService,
    @Inject(PublicTicketPort) private readonly port: PublicTicketPort,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Enumeration guard: 20 invalid tokens per IP per 10 min → 429 for 15 min. */
  private async guardIp(res: Response, ip: string): Promise<void> {
    const blocked = await this.limits.blockedFor('public-invalid', ip);
    if (blocked > 0) throw tooMany(res, blocked);
  }

  private async invalid(res: Response, ip: string): Promise<ApiException> {
    const g = PUBLIC_RATE_LIMITS.invalidTokensPerIp;
    const r = await this.limits.hit('public-invalid-count', ip, g.max, g.windowSeconds);
    if (r.count >= g.max) await this.limits.block('public-invalid', ip, g.blockSeconds);
    return linkNotFound();
  }

  /** Token → link row (any state) or a counted 404. */
  private async resolve(res: Response, ip: string, token: string, purpose: 'STATUS' | 'EMAIL_OPT_OUT'): Promise<ResolvedLink> {
    if (!PublicToken.safeParse(token).success) throw await this.invalid(res, ip);
    const found = await this.prisma.base.$queryRaw<{ id: string; shopId: string }[]>`SELECT * FROM app_public_link_by_token_hash(${hashToken(token)})`;
    const ref = found[0];
    if (!ref) throw await this.invalid(res, ip);
    const link = await tenantDb(this.prisma.base, { shopId: ref.shopId }).client.publicTicketLink.findFirst({
      where: { id: ref.id },
      select: { id: true, shopId: true, purpose: true, ticketId: true, customerId: true, revokedAt: true },
    });
    if (!link || link.purpose !== purpose) throw await this.invalid(res, ip);
    if (purpose === 'EMAIL_OPT_OUT') {
      if (link.revokedAt) throw await this.invalid(res, ip);
      return link;
    }
    const ticket = link.ticketId
      ? await tenantDb(this.prisma.base, { shopId: link.shopId }).client.ticket.findFirst({ where: { id: link.ticketId }, select: { closedAt: true } })
      : null;
    if (!ticket || publicLinkState({ revokedAt: link.revokedAt, purpose: 'STATUS' }, ticket, new Date()) !== 'VALID') throw await this.invalid(res, ip);
    return link;
  }

  // ---------- Page ----------

  async page(token: string, q: PublicStatusQuery, ip: string, res: Response, now = new Date()): Promise<PublicStatusPage> {
    await this.guardIp(res, ip);
    await this.limits.enforce(res, 'public-page-ip', ip, PUBLIC_RATE_LIMITS.pagePerIp.max, PUBLIC_RATE_LIMITS.pagePerIp.windowSeconds);
    await this.limits.enforce(res, 'public-page-token', hashToken(token), PUBLIC_RATE_LIMITS.pagePerToken.max, PUBLIC_RATE_LIMITS.pagePerToken.windowSeconds);
    const link = await this.resolve(res, ip, token, 'STATUS');
    return tenantDb(this.prisma.base, { shopId: link.shopId }).tx(async (tx) => {
      await tx.publicTicketLink.update({ where: { id: link.id }, data: { viewCount: { increment: 1 }, lastViewedAt: now } });
      return this.buildPage(tx, link.ticketId as string, q, now);
    });
  }

  private async buildPage(tx: ScopedTx, ticketId: string, q: PublicStatusQuery, now: Date): Promise<PublicStatusPage> {
    const shop = await loadShopCtx(tx, this.config.notify);
    const t = await tx.ticket.findFirstOrThrow({ where: { id: ticketId } });
    const [status, device, customer, notes, photos, logo, revision] = await Promise.all([
      tx.ticketStatus.findFirstOrThrow({ where: { id: t.statusId }, select: { name: true, colour: true, category: true, systemRole: true } }),
      tx.device.findFirstOrThrow({ where: { id: t.deviceId }, select: { type: true, brand: true, model: true } }),
      tx.customer.findFirstOrThrow({ where: { id: t.customerId }, select: { kind: true, firstName: true, businessContactName: true, erasedAt: true } }),
      tx.ticketNote.findMany({ where: { ticketId, visibility: 'CUSTOMER' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { body: true, createdAt: true } }),
      this.port.customerPhotos(tx, ticketId),
      this.port.shopLogo(tx),
      this.port.latestRevision(tx, ticketId),
    ]);
    const step = publicProgressStep(status.category as StatusCategory, (status.systemRole as StatusSystemRole | null) ?? null);
    const first = (s: string | null) => (s ? (s.trim().split(/\s+/)[0] ?? null) : null);
    const greetingName = customer.erasedAt ? null : customer.kind === 'PERSON' ? first(customer.firstName) : first(customer.businessContactName);
    const open = t.statusCategory === 'OPEN' || t.statusCategory === 'WAITING';
    const quote: PublicStatusPage['quote'] = revision
      ? {
          revisionId: revision.id,
          label: quoteRevisionLabel(revision.number),
          state: t.statusCategory === 'CLOSED' && revision.state === 'PENDING' ? 'EXPIRED' : revisionState(revision, now),
          lines: revision.lines,
          totals: revision.totals,
          expiresAt: revision.expiresAt.toISOString(),
          terms: revision.terms,
          decision: revision.decision ? { decision: revision.decision.decision, decidedAt: revision.decision.decidedAt.toISOString() } : null,
          linkedRevisionSuperseded: linkedRevisionSuperseded(q.q, revision.number),
        }
      : null;
    return {
      shop: {
        name: shop.name,
        logo,
        phone: shop.phone ? formatPhone(shop.phone, shop.country) : null,
        phoneHref: shop.phone ? `tel:${shop.phone}` : null,
        addressLines: shop.addressLines,
        hoursToday: hoursToday(shop, now),
        hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => {
          const h = shop.hours.find((x) => x.weekday === weekday);
          return { weekday, label: h && h.isOpen && h.opensAt && h.closesAt ? `${WEEKDAY[weekday]} ${h.opensAt}–${h.closesAt}` : `${WEEKDAY[weekday]} closed` };
        }),
        whatsappUrl: shop.country === 'PK' && shop.phone ? whatsappLink(shop.phone) : null,
        locale: localeOf(shop.country),
        currency: shop.currency,
        timezone: shop.timezone,
      },
      greetingName,
      ticket: {
        numberLabel: `${shop.prefix}${t.number}`,
        deviceLabel: [device.brand, device.model].filter((x) => x && x.trim()).join(' ') || device.type.toLowerCase(),
        status: { name: status.name, colour: status.colour as StatusColour, changedAt: t.statusChangedAt.toISOString(), step, progressIndex: publicProgressIndex(step) },
        due: open ? { dueAt: t.dueAt.toISOString(), dueHasTime: t.dueHasTime } : null,
        closed: t.closedAt ? { step: step === 'COLLECTED' ? 'COLLECTED' : 'CANCELLED', at: t.closedAt.toISOString() } : null,
      },
      notes: notes.map((n) => ({ body: n.body, createdAt: n.createdAt.toISOString() })),
      photos,
      quote,
      estimate: !quote && t.estimateMinor !== null ? { amountMinor: t.estimateMinor, currency: t.currency } : null,
      linkExpiresAt: linkExpiresAt(t.closedAt)?.toISOString() ?? null,
    };
  }

  // ---------- Quote decision (QA2) ----------

  /** SEC1.7 CSRF: POST only from the web app's origin (Origin, else Sec-Fetch-Site). */
  assertSameOrigin(origin: string | undefined, secFetchSite: string | undefined): void {
    const app = new URL(this.config.appUrl).origin;
    if (origin !== undefined) {
      if (origin !== app) throw new ApiException(403, 'FORBIDDEN', 'Cross-site request refused');
      return;
    }
    if (secFetchSite !== 'same-origin') throw new ApiException(403, 'FORBIDDEN', 'Cross-site request refused');
  }

  async decide(
    token: string,
    revisionId: string,
    body: unknown,
    form: boolean,
    meta: { ip: string; userAgent: string | null },
    res: Response,
    now = new Date(),
  ): Promise<PublicDecisionResponse> {
    await this.guardIp(res, meta.ip);
    await this.limits.enforce(res, 'public-decision', hashToken(token), PUBLIC_RATE_LIMITS.decisionPerToken.max, PUBLIC_RATE_LIMITS.decisionPerToken.windowSeconds);
    const raw = form ? formToDecision(body) : body;
    const input = new ZodValidationPipe(PublicDecisionInput).transform(raw ?? {});
    const link = await this.resolve(res, meta.ip, token, 'STATUS');
    const ticketId = link.ticketId as string;
    return tenantDb(this.prisma.base, { shopId: link.shopId }).tx(async (tx) => {
      const ticket = await this.port.lockForDecision(tx, ticketId, input.decision);
      const shop = await tx.shop.findFirstOrThrow({ select: { name: true } });
      const latest = await this.port.latestRevision(tx, ticketId);
      if (!latest || latest.id !== revisionId) {
        if (latest && (await this.port.revisionBelongsTo(tx, ticketId, revisionId))) {
          throw new ApiException(409, 'QUOTE_REVISION_SUPERSEDED', 'This quote was updated. See the latest quote.');
        }
        throw linkNotFound();
      }
      const thanks = `Thanks – ${shop.name} has been told.`;
      if (latest.decision) return { decision: latest.decision.decision, decidedAt: latest.decision.decidedAt.toISOString(), alreadyDecided: true, message: thanks };
      if (!canDecideRevision(latest, { statusCategory: ticket.statusCategory as StatusCategory }, now)) {
        throw new ApiException(409, 'QUOTE_NOT_PENDING', 'This quote can no longer be approved or declined.');
      }
      await this.port.decideByLink(tx, {
        ticketId,
        revisionId,
        decision: input.decision,
        signerName: input.name,
        reason: input.decision === 'DECLINED' ? input.reason : null,
        ip: meta.ip || null,
        userAgent: meta.userAgent ? meta.userAgent.slice(0, 300) : null,
        via: input.via ? PUBLIC_LINK_VIA_CODES[input.via] : null,
        now,
      });
      return { decision: input.decision, decidedAt: now.toISOString(), alreadyDecided: false, message: thanks };
    });
  }

  /**
   * Where the no-JS form's 303 goes. Review H2: a relative reference (resolved by the browser against the web app's
   * origin, which proxies /api), so no absolute URL carrying the token is built or logged.
   */
  publicPageUrl(token: string): string {
    return `/s/${token}#quote`;
  }

  // ---------- Email one-click unsubscribe (OP1.5) ----------

  async unsubscribe(token: string, ip: string, res: Response, apply: boolean, now = new Date()): Promise<UnsubscribeInfo> {
    await this.guardIp(res, ip);
    await this.limits.enforce(res, 'public-unsubscribe', ip, PUBLIC_RATE_LIMITS.unsubscribePerIp.max, PUBLIC_RATE_LIMITS.unsubscribePerIp.windowSeconds);
    const link = await this.resolve(res, ip, token, 'EMAIL_OPT_OUT');
    const customerId = link.customerId as string;
    return tenantDb(this.prisma.base, { shopId: link.shopId }).tx(async (tx) => {
      const shop = await tx.shop.findFirstOrThrow({ select: { name: true } });
      if (apply) await lockCustomers(tx, [customerId]);
      const c = await tx.customer.findFirst({ where: { id: customerId }, select: { serviceOptOutEmail: true, erasedAt: true } });
      if (!c || c.erasedAt) throw linkNotFound();
      if (apply && !c.serviceOptOutEmail) {
        await this.notify.engine.applyOptOutToCustomers(tx, link.shopId, [customerId], { kind: 'email_unsubscribe' }, now);
      }
      return { shopName: shop.name, channel: 'EMAIL', unsubscribed: apply || c.serviceOptOutEmail };
    });
  }
}

export function localeOf(country: CountryCode): 'en-US' | 'en-GB' {
  return country === 'US' ? 'en-US' : 'en-GB';
}

function formToDecision(body: unknown): unknown {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const out: Record<string, unknown> = { decision: str(b.decision) };
  if (b.accept !== undefined) out.accept = b.accept === 'on' || b.accept === 'true' || b.accept === true;
  if (str(b.name)) out.name = str(b.name);
  if (str(b.reason)) out.reason = str(b.reason);
  if (str(b.via)) out.via = str(b.via);
  return out;
}

