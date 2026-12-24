import { Inject, Injectable } from '@nestjs/common';
import {
  CHECKLIST_ITEMS_BY_DEVICE_TYPE,
  type ChecklistResult,
  type DeviceLabelData,
  type DeviceType,
  formatTicketNumber,
  identifierLast4,
  INTAKE_RECEIPT_TITLE,
  type IntakeReceiptData,
  labelCustomerName,
  LOGO_MAX_INPUT_BYTES,
  lockSummaryLabel,
  type LockType,
  type PrintData,
  type TicketPrintDocument as PrintDocument,
  type PrintLogInput,
  type PrintLogResponse,
  type PrintSettings,
  printSettingsSchema,
  type PublishTermsInput,
  quoteSource,
  type ReceiptFormat,
  type TermsVersion as TermsVersionDto,
  type TermsVersionListResponse,
  ACCESSORY_LABELS,
  type PaperSize,
  type LabelSize,
  type AfterCheckInPrint,
  type AccessoryCode,
  formatPhone,
} from '@repairos/contracts';
import type { ScopedTx, ShopPrintSettings, TermsVersion } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { changedFields, writeAudit } from '../common/audit';
import { ApiException, notFound } from '../common/errors';
import { ZodValidationPipe } from '../common/zod';
import { FileStorageService } from '../files/storage.service';
import { processLogo } from '../files/upload';
import { PrismaService } from '../prisma/prisma.service';
import { PUBLIC_LINKS, type PublicLinkProvider } from '../quotes/public-links';
import { snapshotLine, ticketItems, totalsOf } from '../quotes/quote-read';
import { lockTickets } from '../repair/locks';
import { loadShopInfo, type ShopInfo, userRefs } from '../repair/read';
import { currentTerms, ensurePrintSettings } from './print-defaults';

const iso = (d: Date) => d.toISOString();
const STALE = 'These settings were changed by someone else. Reload and try again.';

/** Receipts & printing (story §4): print data for `@repairos/print`, print log, settings, logo, terms. */
@Injectable()
export class PrintService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FileStorageService) private readonly storage: FileStorageService,
    @Inject(PUBLIC_LINKS) private readonly links: PublicLinkProvider,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  // ---------- Settings ----------

  private async settingsDto(tx: ScopedTx, actor: Actor, shop: ShopInfo, s: ShopPrintSettings): Promise<PrintSettings> {
    const terms = await currentTerms(tx, shop);
    const logo = s.logoAttachmentId ? await tx.attachment.findFirst({ where: { id: s.logoAttachmentId, deletedAt: null } }) : null;
    return {
      logo: logo ? await this.storage.signedUrl(actor.shopId, logo.storageKey) : null,
      logoAttachmentId: logo?.id ?? null,
      receiptFooter: s.receiptFooter,
      paperSize: s.paperSize as PaperSize,
      defaultReceiptFormat: s.defaultReceiptFormat as ReceiptFormat,
      labelSize: s.labelSize as LabelSize,
      afterCheckIn: s.afterCheckIn as AfterCheckInPrint,
      showQrCode: s.showQrCode,
      vatNumber: shop.country === 'GB' ? s.vatNumber : null,
      ntn: shop.country === 'PK' ? s.ntn : null,
      strn: shop.country === 'PK' ? s.strn : null,
      terms: { id: terms.id, number: terms.number, isSample: terms.createdByUserId === null, createdAt: iso(terms.createdAt) },
      version: s.version,
      updatedAt: iso(s.updatedAt),
    };
  }

  async getSettings(actor: Actor): Promise<PrintSettings> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      return this.settingsDto(tx, actor, shop, await ensurePrintSettings(tx, shop));
    });
  }

  async updateSettings(actor: Actor, body: unknown): Promise<PrintSettings> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const input = new ZodValidationPipe(printSettingsSchema(shop.country)).transform(body ?? {});
      const s = await ensurePrintSettings(tx, shop);
      if (s.version !== input.version) throw new ApiException(409, 'STALE_RECORD', STALE);
      const { version, ...changes } = input;
      const data = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
      const updated = await tx.shopPrintSettings.updateMany({ where: { id: s.id, version }, data: { ...data, version: { increment: 1 } } });
      if (updated.count !== 1) throw new ApiException(409, 'STALE_RECORD', STALE);
      const diff = changedFields(s as unknown as Record<string, unknown>, data);
      if (diff) await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'shop.print_settings_updated', entityId: actor.shopId, ...diff });
      return this.settingsDto(tx, actor, shop, (await tx.shopPrintSettings.findFirst({ where: { id: s.id } }))!);
    });
  }

  /** PR4.1 logo: re-encoded PNG ≤ 1024 px (metadata stripped); the previous logo's files are deleted after commit. */
  async uploadLogo(actor: Actor, file: Buffer): Promise<PrintSettings> {
    const logo = await processLogo(file, LOGO_MAX_INPUT_BYTES);
    const key = `shops/${actor.shopId}/logo/${crypto.randomUUID()}.png`;
    await this.storage.guard(actor.shopId, actor.userId, [key]);
    await this.storage.put(actor.shopId, key, logo.data, logo.contentType);
    try {
      return await this.db(actor).tx(async (tx) => {
        const shop = await loadShopInfo(tx);
        const s = await ensurePrintSettings(tx, shop);
        const row = await tx.attachment.create({
          data: {
            shopId: actor.shopId,
            ticketId: null,
            kind: 'LOGO',
            storageKey: key,
            contentType: 'image/png',
            width: logo.width,
            height: logo.height,
            byteSize: logo.bytes,
            sha256: logo.sha256,
            uploadedByUserId: actor.userId,
          },
        });
        await this.storage.release(tx, [key]);
        await this.dropLogo(tx, actor, s.logoAttachmentId);
        const updated = await tx.shopPrintSettings.update({ where: { id: s.id }, data: { logoAttachmentId: row.id, version: { increment: 1 } } });
        await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'shop.logo_updated', entityId: actor.shopId, after: { logoAttachmentId: row.id } });
        return this.settingsDto(tx, actor, shop, updated);
      });
    } catch (err) {
      await this.storage.deleteNow([key]);
      throw err;
    }
  }

  private async dropLogo(tx: ScopedTx, actor: Actor, id: string | null) {
    if (!id) return;
    const old = await tx.attachment.findFirst({ where: { id, deletedAt: null } });
    if (!old) return;
    await tx.attachment.update({ where: { id }, data: { deletedAt: new Date(), deletedByUserId: actor.userId, deleteReason: 'OTHER' } });
    await this.storage.scheduleDelete(tx, actor.shopId, actor.userId, [old.storageKey]);
  }

  async removeLogo(actor: Actor): Promise<PrintSettings> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const s = await ensurePrintSettings(tx, shop);
      if (!s.logoAttachmentId) return this.settingsDto(tx, actor, shop, s);
      await this.dropLogo(tx, actor, s.logoAttachmentId);
      const updated = await tx.shopPrintSettings.update({ where: { id: s.id }, data: { logoAttachmentId: null, version: { increment: 1 } } });
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'shop.logo_updated', entityId: actor.shopId, before: { logoAttachmentId: s.logoAttachmentId }, after: { logoAttachmentId: null } });
      return this.settingsDto(tx, actor, shop, updated);
    });
  }

  // ---------- Terms ----------

  private async termsDto(tx: ScopedTx, rows: TermsVersion[]): Promise<TermsVersionDto[]> {
    const users = await userRefs(tx, rows.map((r) => r.createdByUserId));
    return rows.map((t) => {
      const u = t.createdByUserId ? users.get(t.createdByUserId) : undefined;
      return { id: t.id, number: t.number, body: t.body, isSample: t.createdByUserId === null, createdBy: u ? { userId: u.userId, name: u.name } : null, createdAt: iso(t.createdAt) };
    });
  }

  async terms(actor: Actor): Promise<TermsVersionDto> {
    return this.db(actor).tx(async (tx) => (await this.termsDto(tx, [await currentTerms(tx, await loadShopInfo(tx))]))[0]!);
  }

  async termsVersions(actor: Actor): Promise<TermsVersionListResponse> {
    return this.db(actor).tx(async (tx) => {
      await currentTerms(tx, await loadShopInfo(tx));
      return { items: await this.termsDto(tx, await tx.termsVersion.findMany({ orderBy: { number: 'desc' } })) };
    });
  }

  /** New immutable version (number + 1); identical text → the current version, `created: false`. */
  async publishTerms(actor: Actor, input: PublishTermsInput): Promise<{ terms: TermsVersionDto; created: boolean }> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      // Serialises publishers of this shop (the print settings row is the shop's printing lock).
      await tx.$queryRaw`SELECT "id" FROM "shop_print_settings" WHERE "id" = ${(await ensurePrintSettings(tx, shop)).id} FOR UPDATE`;
      const current = await currentTerms(tx, shop);
      if (current.body === input.body) return { terms: (await this.termsDto(tx, [current]))[0]!, created: false };
      const t = await tx.termsVersion.create({ data: { shopId: actor.shopId, number: current.number + 1, body: input.body, createdByUserId: actor.userId } });
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'terms.published', entityId: actor.shopId, after: { termsVersionId: t.id, number: t.number } });
      return { terms: (await this.termsDto(tx, [t]))[0]!, created: true };
    });
  }

  // ---------- Print data ----------

  async printData(actor: Actor, ticketId: string, document: PrintDocument, now = new Date()): Promise<PrintData> {
    return this.db(actor).tx((tx) => this.buildPrintData(tx, actor, ticketId, document, now));
  }

  private async buildPrintData(tx: ScopedTx, actor: Actor, ticketId: string, document: PrintDocument, now: Date): Promise<PrintData> {
    const shop = await loadShopInfo(tx);
    const t = await tx.ticket.findFirst({ where: { id: ticketId } });
    if (!t) throw notFound();
    const [settings, customer, phone, device, shopRow] = await Promise.all([
      ensurePrintSettings(tx, shop),
      tx.customer.findFirstOrThrow({ where: { id: t.customerId } }),
      tx.customerPhone.findFirst({ where: { customerId: t.customerId, isPrimary: true } }),
      tx.device.findFirstOrThrow({ where: { id: t.deviceId }, select: { type: true, brand: true, model: true, colour: true, imei: true, serial: true, lockType: true } }),
      tx.shop.findFirstOrThrow({ where: { id: actor.shopId } }),
    ]);
    const numberLabel = formatTicketNumber(shop.prefix, t.number);
    const header = { id: t.id, numberLabel, barcodeValue: numberLabel, dueAt: iso(t.dueAt), dueHasTime: t.dueHasTime, priority: t.priority };
    const erased = customer.erasedAt !== null;
    if (document === 'device_label') {
      const data: DeviceLabelData = {
        document,
        generatedAt: iso(now),
        labelSize: settings.labelSize as LabelSize,
        shop: { name: shop.name, locale: shop.locale, timezone: shop.timezone },
        ticket: header,
        customerShortName: labelCustomerName({ firstName: customer.firstName, lastName: customer.lastName, displayName: customer.businessName ?? customer.displayName, erased }),
        deviceLabel: `${device.brand} ${device.model}`.trim(),
      };
      return data;
    }
    const [issues, checklist, accessories, items, sig, creator] = await Promise.all([
      tx.ticketIssue.findMany({ where: { ticketId }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
      tx.ticketChecklistItem.findMany({ where: { ticketId } }),
      tx.ticketAccessory.findMany({ where: { ticketId } }),
      ticketItems(tx, ticketId),
      tx.attachment.findFirst({ where: { ticketId, kind: 'SIGNATURE', signatureContext: 'INTAKE', deletedAt: null } }),
      t.createdByUserId ? userRefs(tx, [t.createdByUserId]) : Promise.resolve(new Map()),
    ]);
    const terms = await currentTerms(tx, shop);
    const logo = settings.logoAttachmentId ? await tx.attachment.findFirst({ where: { id: settings.logoAttachmentId, deletedAt: null } }) : null;
    const results = new Map(checklist.map((c) => [c.itemKey, c.result as ChecklistResult]));
    const itemLabels = new Map(CHECKLIST_ITEMS_BY_DEVICE_TYPE[device.type as DeviceType].map((i) => [i.key as string, i.label]));
    const labelOf = (k: string) => itemLabels.get(k) ?? k;
    const deviceItems = [...itemLabels.keys()];
    const failed = deviceItems.filter((k) => results.get(k) === 'FAIL').map(labelOf);
    const passed = deviceItems.filter((k) => results.get(k) === 'PASS').length;
    const untested = deviceItems.length - failed.length - passed;
    const sigTerms = sig?.termsVersionId ? await tx.termsVersion.findFirst({ where: { id: sig.termsVersionId }, select: { number: true } }) : null;
    const staffName = t.createdByUserId ? (creator.get(t.createdByUserId)?.name ?? null) : null;
    const statusUrl = settings.showQrCode && !erased ? await this.links.statusUrl(tx, ticketId, { create: true }) : null;
    const addressLines = [shopRow.addressLine1, shopRow.addressLine2, [shopRow.city, shopRow.region, shopRow.postcode].filter(Boolean).join(' ')].filter(
      (x): x is string => !!x && x.trim() !== '',
    );
    const data: IntakeReceiptData = {
      document,
      generatedAt: iso(now),
      title: INTAKE_RECEIPT_TITLE,
      shop: {
        name: shop.name,
        country: shop.country,
        currency: shop.currency,
        locale: shop.locale,
        timezone: shop.timezone,
        logo: logo ? await this.storage.signedUrl(actor.shopId, logo.storageKey) : null,
        addressLines,
        phone: shopRow.phone ? formatPhone(shopRow.phone, shop.country) : null,
        vatNumber: shop.country === 'GB' ? settings.vatNumber : null,
        ntn: shop.country === 'PK' ? settings.ntn : null,
        strn: shop.country === 'PK' ? settings.strn : null,
      },
      settings: { paperSize: settings.paperSize as PaperSize, defaultReceiptFormat: settings.defaultReceiptFormat as ReceiptFormat, receiptFooter: settings.receiptFooter, showQrCode: settings.showQrCode },
      ticket: { ...header, checkedInAt: iso(t.createdAt), staffFirstName: staffName ? staffName.split(/\s+/)[0]! : null },
      customer: { displayName: customer.displayName, primaryPhone: erased || !phone ? null : formatPhone(phone.e164, shop.country), erased },
      device: {
        type: device.type,
        brand: device.brand,
        model: device.model,
        colour: device.colour,
        identifierLast4: identifierLast4(device.imei ?? device.serial),
        identifierKind: device.imei ? 'IMEI' : device.serial ? 'SERIAL' : null,
        lockSummary: lockSummaryLabel(device.lockType as LockType),
      },
      issues: issues.map((i) => i.label),
      description: t.description,
      checklist: { failed, passedCount: passed, untestedCount: untested, allPassed: failed.length === 0 && untested === 0 },
      conditionNotes: t.conditionNotes,
      accessories: [
        ...accessories.filter((a) => a.code !== 'OTHER').map((a) => ACCESSORY_LABELS[a.code as AccessoryCode] ?? a.code),
        ...(t.accessoriesOther ? [t.accessoriesOther] : []),
      ],
      quote: {
        source: quoteSource({ lineCount: items.length, estimateMinor: t.estimateMinor }),
        lines: items.map(snapshotLine),
        totals: items.length ? totalsOf(items, t.currency, t.pricesIncludeTax) : null,
        estimate: t.estimateMinor === null ? null : { amountMinor: t.estimateMinor, currency: t.currency },
      },
      terms: { id: terms.id, number: terms.number, body: terms.body },
      signature: sig
        ? { image: await this.storage.signedUrl(actor.shopId, sig.storageKey), signerName: sig.signerName, signedAt: iso(sig.createdAt), termsVersionNumber: sigTerms?.number ?? null }
        : null,
      statusUrl,
    };
    return data;
  }

  /** PR1.5: `printed` with copy n (1 = first print of this document; reprints count up), under the ticket lock. */
  async log(actor: Actor, ticketId: string, input: ReturnType<typeof import('@repairos/contracts').PrintLogInput.parse>, now = new Date()): Promise<PrintLogResponse> {
    return this.db(actor).tx(async (tx) => {
      await lockTickets(tx, [ticketId], 'update');
      const t = await tx.ticket.findFirst({ where: { id: ticketId }, select: { id: true } });
      if (!t) throw notFound();
      const prior = await tx.ticketEvent.count({ where: { ticketId, type: 'printed', data: { path: ['document'], equals: input.document } } });
      const e = await tx.ticketEvent.create({
        data: { shopId: actor.shopId, ticketId, actorUserId: actor.userId, type: 'printed', data: { document: input.document, format: input.format, copy: prior + 1, copies: input.copies }, createdAt: now },
      });
      return { copy: prior + 1, eventId: e.id };
    });
  }

  /** Settings → Receipts & printing → Preview: the newest ticket of the shop (or a fixed sample when none). */
  async preview(actor: Actor, document: PrintDocument, now = new Date()): Promise<PrintData> {
    return this.db(actor).tx(async (tx) => {
      const t = await tx.ticket.findFirst({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
      if (!t) throw notFound('Check in a ticket first to preview the paperwork');
      return this.buildPrintData(tx, actor, t.id, document, now);
    });
  }
}

export type { PrintLogInput };
