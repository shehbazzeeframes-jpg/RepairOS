/**
 * Sprint 3 A demo data (dev seed, table owner): a realistic price list and parts per demo shop (US $, UK £ incl. VAT,
 * PK Rs whole rupees), quote settings, print settings, sample terms v1, and lines on some open demo tickets (amounts
 * from the contracts tax engine, exactly as the API stores them) with one sent quote awaiting approval.
 * Re-running replaces the price list, parts and lines of these shops.
 */
import { type CountryCode, type Prisma, type PrismaClient } from '@prisma/client';
import {
  buildSearchText,
  computeLine,
  computeTicketTotals,
  defaultPaperSize,
  normaliseModelKey,
  pickLineRate,
  quoteRevisionLabel,
  SAMPLE_TERMS,
  type TaxClass,
} from '@repairos/contracts';

type Currency = 'USD' | 'GBP' | 'PKR';

interface SeedPart {
  sku: string;
  name: string;
  price: number;
  cost: number;
  brand?: string;
  model?: string;
}
interface SeedService {
  code: string;
  name: string;
  type?: 'PHONE' | 'TABLET' | 'LAPTOP' | 'CONSOLE';
  brand?: string;
  model?: string;
  price: number;
  minutes?: number;
  warranty?: number;
  issue?: string;
  taxClass?: TaxClass;
  parts?: { sku: string; qty?: number; mode?: 'INCLUDED' | 'SEPARATE' }[];
}

/** Prices in MAJOR units of the shop currency, as a shop would type them (US/PK excl. tax, UK incl. VAT). */
const CATALOGUE: Record<CountryCode, { parts: SeedPart[]; services: SeedService[] }> = {
  US: {
    parts: [
      { sku: 'LCD-IP13', name: 'iPhone 13 OLED screen assembly', price: 129, cost: 72, brand: 'Apple', model: 'iPhone 13' },
      { sku: 'LCD-IP14P', name: 'iPhone 14 Pro OLED screen assembly', price: 229, cost: 138, brand: 'Apple', model: 'iPhone 14 Pro' },
      { sku: 'BAT-IP13', name: 'iPhone 13 battery', price: 39, cost: 14, brand: 'Apple', model: 'iPhone 13' },
      { sku: 'ADH-KIT', name: 'Display adhesive kit', price: 5, cost: 1 },
      { sku: 'TG-UNIV', name: 'Tempered glass screen protector', price: 19.99, cost: 2 },
      { sku: 'PORT-USBC', name: 'USB-C charging port flex', price: 24, cost: 7 },
    ],
    services: [
      { code: 'SCR-IP13', name: 'Screen replacement', type: 'PHONE', brand: 'Apple', model: 'iPhone 13', price: 199, minutes: 60, issue: 'SCREEN_CRACKED', parts: [{ sku: 'LCD-IP13' }, { sku: 'ADH-KIT' }] },
      { code: 'SCR-IP14P', name: 'Screen replacement', type: 'PHONE', brand: 'Apple', model: 'iPhone 14 Pro', price: 329, minutes: 75, issue: 'SCREEN_CRACKED', parts: [{ sku: 'LCD-IP14P' }, { sku: 'ADH-KIT' }] },
      { code: 'SCR-IP15', name: 'Screen replacement', type: 'PHONE', brand: 'Apple', model: 'iPhone 15', price: 279, minutes: 60, issue: 'SCREEN_CRACKED' },
      { code: 'SCR-S23', name: 'Screen replacement', type: 'PHONE', brand: 'Samsung', model: 'Galaxy S23', price: 229, minutes: 90, issue: 'SCREEN_CRACKED' },
      { code: 'BAT-IPH', name: 'Battery replacement', type: 'PHONE', brand: 'Apple', price: 89, minutes: 45, issue: 'BATTERY' },
      { code: 'BAT-PH', name: 'Battery replacement', type: 'PHONE', price: 79, minutes: 45, issue: 'BATTERY' },
      { code: 'PORT-PH', name: 'Charging port repair', type: 'PHONE', price: 69, minutes: 45, issue: 'CHARGING_PORT', parts: [{ sku: 'PORT-USBC', mode: 'SEPARATE' }] },
      { code: 'BG-IP13', name: 'Back glass replacement', type: 'PHONE', brand: 'Apple', model: 'iPhone 13', price: 149, minutes: 120, issue: 'BACK_GLASS' },
      { code: 'WATER', name: 'Water damage treatment', type: 'PHONE', price: 99, minutes: 240, warranty: 30, issue: 'WATER_DAMAGE' },
      { code: 'DATA', name: 'Data recovery', price: 149, minutes: 480, warranty: 0, issue: 'DATA_RECOVERY' },
      { code: 'KB-MBA', name: 'Keyboard replacement', type: 'LAPTOP', brand: 'Apple', model: 'MacBook Air M2', price: 249, minutes: 180, issue: 'KEYBOARD' },
      { code: 'HDMI-PS5', name: 'HDMI port replacement', type: 'CONSOLE', brand: 'Sony', model: 'PlayStation 5', price: 149, minutes: 120, issue: 'HDMI_PORT' },
      { code: 'DIAG', name: 'Free diagnostic', price: 0, warranty: 0, taxClass: 'EXEMPT' },
    ],
  },
  GB: {
    parts: [
      { sku: 'LCD-IP13', name: 'iPhone 13 OLED screen assembly', price: 119, cost: 64, brand: 'Apple', model: 'iPhone 13' },
      { sku: 'BAT-IP13', name: 'iPhone 13 battery', price: 35, cost: 12, brand: 'Apple', model: 'iPhone 13' },
      { sku: 'ADH-KIT', name: 'Display adhesive kit', price: 4, cost: 1 },
      { sku: 'TG-UNIV', name: 'Tempered glass screen protector', price: 14.99, cost: 1.5 },
    ],
    services: [
      { code: 'SCR-IP13', name: 'Screen replacement', type: 'PHONE', brand: 'Apple', model: 'iPhone 13', price: 179, minutes: 60, issue: 'SCREEN_CRACKED', parts: [{ sku: 'LCD-IP13' }, { sku: 'ADH-KIT' }] },
      { code: 'SCR-IP14P', name: 'Screen replacement', type: 'PHONE', brand: 'Apple', model: 'iPhone 14 Pro', price: 299, minutes: 75, issue: 'SCREEN_CRACKED' },
      { code: 'SCR-S23', name: 'Screen replacement', type: 'PHONE', brand: 'Samsung', model: 'Galaxy S23', price: 199, minutes: 90, issue: 'SCREEN_CRACKED' },
      { code: 'BAT-IPH', name: 'Battery replacement', type: 'PHONE', brand: 'Apple', price: 79, minutes: 45, issue: 'BATTERY' },
      { code: 'BAT-PH', name: 'Battery replacement', type: 'PHONE', price: 69, minutes: 45, issue: 'BATTERY' },
      { code: 'PORT-PH', name: 'Charging port repair', type: 'PHONE', price: 59, minutes: 45, issue: 'CHARGING_PORT' },
      { code: 'KB-MBA', name: 'Keyboard replacement', type: 'LAPTOP', brand: 'Apple', model: 'MacBook Air M2', price: 229, minutes: 180, issue: 'KEYBOARD' },
      { code: 'DIAG', name: 'Free diagnostic', price: 0, warranty: 0 },
    ],
  },
  PK: {
    parts: [
      { sku: 'LCD-IP13', name: 'iPhone 13 screen (OLED)', price: 17500, cost: 13000, brand: 'Apple', model: 'iPhone 13' },
      { sku: 'LCD-IP11', name: 'iPhone 11 screen (LCD)', price: 9500, cost: 6500, brand: 'Apple', model: 'iPhone 11' },
      { sku: 'BAT-A34', name: 'Galaxy A34 battery', price: 3500, cost: 2200, brand: 'Samsung', model: 'Galaxy A34' },
      { sku: 'TG-UNIV', name: 'Tempered glass protector', price: 500, cost: 150 },
    ],
    services: [
      { code: 'SCR-IP13', name: 'Screen replacement', type: 'PHONE', brand: 'Apple', model: 'iPhone 13', price: 24999, minutes: 60, issue: 'SCREEN_CRACKED', parts: [{ sku: 'LCD-IP13' }] },
      { code: 'SCR-IP11', name: 'Screen replacement', type: 'PHONE', brand: 'Apple', model: 'iPhone 11', price: 13999, minutes: 60, issue: 'SCREEN_CRACKED', parts: [{ sku: 'LCD-IP11' }] },
      { code: 'SCR-NOTE12', name: 'Screen replacement', type: 'PHONE', brand: 'Xiaomi', model: 'Redmi Note 12', price: 8999, minutes: 60, issue: 'SCREEN_CRACKED' },
      { code: 'SCR-HOT30', name: 'Screen replacement', type: 'PHONE', brand: 'Infinix', model: 'Hot 30', price: 5999, minutes: 45, issue: 'SCREEN_CRACKED' },
      { code: 'BAT-A34', name: 'Battery replacement', type: 'PHONE', brand: 'Samsung', model: 'Galaxy A34', price: 4999, minutes: 45, issue: 'BATTERY', parts: [{ sku: 'BAT-A34' }] },
      { code: 'BAT-PH', name: 'Battery replacement', type: 'PHONE', price: 3999, minutes: 45, issue: 'BATTERY' },
      { code: 'PORT-PH', name: 'Charging port repair', type: 'PHONE', price: 2499, minutes: 45, issue: 'CHARGING_PORT' },
      { code: 'SW', name: 'Software flashing', type: 'PHONE', price: 1500, minutes: 60, warranty: 7, issue: 'SOFTWARE' },
      { code: 'DIAG', name: 'Diagnostic', price: 500, warranty: 0 },
    ],
  },
};

const minor = (major: number, currency: Currency) => (currency === 'PKR' ? Math.round(major) * 100 : Math.round(major * 100));

export interface SeedPricingShop {
  id: string;
  name: string;
  country: CountryCode;
  currency: Currency;
  ownerId: string;
}

export async function seedPricing(prisma: PrismaClient, shop: SeedPricingShop): Promise<void> {
  const cat = CATALOGUE[shop.country];
  await prisma.$transaction(
    async (tx) => {
      // Replace this shop's Sprint 3 A demo data (lines first: they reference services and parts).
      await tx.quoteDecision.deleteMany({ where: { shopId: shop.id } });
      await tx.quoteRevision.deleteMany({ where: { shopId: shop.id } });
      await tx.ticketItem.deleteMany({ where: { shopId: shop.id } });
      await tx.servicePart.deleteMany({ where: { shopId: shop.id } });
      await tx.service.deleteMany({ where: { shopId: shop.id } });
      // Sprint 4 rows that reference products (owner role: the ledger is deletable here, never by the app).
      await tx.stockMovement.deleteMany({ where: { shopId: shop.id } });
      await tx.stockLevel.deleteMany({ where: { shopId: shop.id } });
      await tx.stockCountLine.deleteMany({ where: { shopId: shop.id } });
      await tx.stockCount.deleteMany({ where: { shopId: shop.id } });
      await tx.purchaseOrderReceipt.deleteMany({ where: { shopId: shop.id } });
      await tx.purchaseOrderLine.deleteMany({ where: { shopId: shop.id } });
      await tx.purchaseOrder.deleteMany({ where: { shopId: shop.id } });
      await tx.product.deleteMany({ where: { shopId: shop.id } });
      await tx.$executeRaw`SELECT app_ensure_inventory_defaults(${shop.id})`;

      // Settings: quote status targets (seeded statuses), print settings, sample terms v1.
      await tx.$executeRaw`SELECT app_ensure_quote_defaults(${shop.id})`;
      await tx.shopPrintSettings.upsert({
        where: { shopId: shop.id },
        update: {},
        create: { shopId: shop.id, paperSize: defaultPaperSize(shop.country), receiptFooter: 'Thank you for choosing us!' },
      });
      if ((await tx.termsVersion.count({ where: { shopId: shop.id } })) === 0) {
        await tx.termsVersion.create({ data: { shopId: shop.id, number: 1, body: SAMPLE_TERMS[shop.country].replaceAll('{shop}', shop.name) } });
      }
      const terms = await tx.termsVersion.findFirstOrThrow({ where: { shopId: shop.id }, orderBy: { number: 'desc' } });

      const productBySku = new Map<string, { id: string; name: string; priceMinor: number }>();
      for (const p of cat.parts) {
        const row = await tx.product.create({
          data: {
            shopId: shop.id,
            name: p.name,
            sku: p.sku,
            priceMinor: minor(p.price, shop.currency),
            costMinor: minor(p.cost, shop.currency),
            taxClass: 'GOODS',
            deviceType: p.model ? 'PHONE' : null,
            brand: p.brand ?? null,
            model: p.model ?? null,
            modelKey: normaliseModelKey(p.model),
            createdByUserId: shop.ownerId,
            searchText: buildSearchText([p.name, p.sku, p.brand, p.model]),
            // Like the Sprint 4 migration's backfill: Sprint 3 parts start untracked (C19).
            trackStock: false,
          },
        });
        if (p.model) {
          await tx.productCompatibleModel.create({
            data: { shopId: shop.id, productId: row.id, deviceType: 'PHONE', brand: p.brand ?? null, model: p.model, modelKey: normaliseModelKey(p.model), position: 0 },
          });
        }
        productBySku.set(p.sku, row);
      }
      const services = new Map<string, { id: string; name: string; priceMinor: number; taxClass: TaxClass; warrantyDays: number; parts: SeedService['parts'] }>();
      for (const s of cat.services) {
        const row = await tx.service.create({
          data: {
            shopId: shop.id,
            code: s.code,
            name: s.name,
            deviceType: s.type ?? null,
            brand: s.brand ?? null,
            model: s.model ?? null,
            modelKey: normaliseModelKey(s.model),
            issueCode: s.issue ?? null,
            priceMinor: minor(s.price, shop.currency),
            taxClass: s.taxClass ?? 'SERVICES',
            durationMinutes: s.minutes ?? null,
            warrantyDays: s.warranty ?? 90,
            createdByUserId: shop.ownerId,
            searchText: buildSearchText([s.name, s.code, s.brand, s.model]),
          },
        });
        for (const [position, p] of (s.parts ?? []).entries()) {
          await tx.servicePart.create({
            data: { shopId: shop.id, serviceId: row.id, productId: productBySku.get(p.sku)!.id, quantity: p.qty ?? 1, chargeMode: p.mode ?? 'INCLUDED', position },
          });
        }
        services.set(`${s.brand ?? ''}|${s.model ?? ''}|${s.issue ?? ''}`, { ...row, taxClass: row.taxClass as TaxClass, parts: s.parts });
      }
      await tx.shopCounter.upsert({ where: { shopId_name: { shopId: shop.id, name: 'pricelist' } }, update: { value: { increment: 1 } }, create: { shopId: shop.id, name: 'pricelist', value: 1 } });

      // Lines on the first open tickets whose device has a matching model service (else a generic battery line).
      const rates = await tx.taxRate.findMany({ where: { shopId: shop.id } });
      const shopRow = await tx.shop.findUniqueOrThrow({ where: { id: shop.id } });
      const open = await tx.ticket.findMany({
        where: { shopId: shop.id, statusCategory: { in: ['OPEN', 'WAITING', 'READY'] } },
        orderBy: { number: 'asc' },
        take: 14,
        include: { device: { select: { brand: true, model: true, type: true } }, status: { select: { name: true } } },
      });
      let quoted = false;
      for (const t of open) {
        const svc =
          services.get(`${t.device.brand}|${t.device.model}|SCREEN_CRACKED`) ??
          services.get(`${t.device.brand}||BATTERY`) ??
          (t.device.type === 'PHONE' ? services.get('||BATTERY') : undefined);
        if (!svc) continue;
        const opts = { pricesIncludeTax: t.pricesIncludeTax, currency: shop.currency };
        const lines: { kind: 'SERVICE' | 'PART'; serviceId?: string; productId?: string; description: string; quantity: number; unit: number; taxClass: TaxClass; chargeMode?: 'INCLUDED' | 'SEPARATE'; warrantyDays?: number }[] = [
          { kind: 'SERVICE', serviceId: svc.id, description: svc.name, quantity: 1, unit: svc.priceMinor, taxClass: svc.taxClass, warrantyDays: svc.warrantyDays },
          ...(svc.parts ?? []).map((p) => {
            const prod = productBySku.get(p.sku)!;
            const mode = p.mode ?? 'INCLUDED';
            return { kind: 'PART' as const, productId: prod.id, description: prod.name, quantity: p.qty ?? 1, unit: mode === 'INCLUDED' ? 0 : prod.priceMinor, taxClass: 'GOODS' as TaxClass, chargeMode: mode };
          }),
        ];
        let parentId: string | null = null;
        const stored = [];
        for (const [position, l] of lines.entries()) {
          const rate = pickLineRate(l.taxClass, rates)!;
          const a = computeLine({ quantity: l.quantity, unitPriceMinor: l.unit, taxClass: l.taxClass, rateMilliPct: rate.rateMilliPct }, opts);
          const item: Awaited<ReturnType<typeof tx.ticketItem.create>> = await tx.ticketItem.create({
            data: {
              shopId: shop.id,
              ticketId: t.id,
              position,
              kind: l.kind,
              serviceId: l.serviceId ?? null,
              productId: l.productId ?? null,
              parentItemId: l.kind === 'PART' ? parentId : null,
              chargeMode: l.chargeMode ?? null,
              description: l.description.slice(0, 120),
              quantity: l.quantity,
              listUnitPriceMinor: l.unit,
              unitPriceMinor: l.unit,
              taxClass: l.taxClass,
              taxRateId: rate.taxRateId,
              taxRateName: rate.taxRateName,
              rateMilliPct: a.rateMilliPct,
              grossMinor: a.grossMinor,
              discountMinor: a.discountMinor,
              netMinor: a.netMinor,
              taxMinor: a.taxMinor,
              totalMinor: a.totalMinor,
              warrantyDays: l.warrantyDays ?? null,
              createdByUserId: t.createdByUserId,
              createdAt: new Date(t.createdAt.getTime() + 60_000),
            },
          });
          if (l.kind === 'SERVICE') parentId = item.id;
          stored.push(item);
          await tx.ticketEvent.create({
            data: {
              shopId: shop.id,
              ticketId: t.id,
              actorUserId: t.createdByUserId,
              type: 'item_added',
              data: {
                itemId: item.id,
                kind: item.kind,
                description: item.description,
                quantity: item.quantity,
                total: { amountMinor: item.totalMinor, currency: shop.currency },
                parentItemId: item.parentItemId,
                isCustom: false,
              },
              createdAt: item.createdAt,
            },
          });
        }
        const totals = computeTicketTotals(stored.map((s) => ({ ...s, taxClass: s.taxClass as TaxClass })));
        await tx.ticket.update({ where: { id: t.id }, data: { itemsVersion: stored.length, quoteTotalMinor: totals.totalMinor, estimateMinor: null } });

        // One quote sent and waiting for approval (the ticket in "Awaiting approval", if any).
        if (!quoted && t.status.name === 'Awaiting approval') {
          quoted = true;
          const snapshot = {
            lines: stored.map((s) => ({
              id: s.id,
              kind: s.kind,
              parentItemId: s.parentItemId,
              chargeMode: s.chargeMode,
              description: s.description,
              quantity: s.quantity,
              listUnitPriceMinor: s.listUnitPriceMinor,
              unitPriceMinor: s.unitPriceMinor,
              discountMinor: s.discountMinor,
              discountPercentBp: s.discountPercentBp,
              taxClass: s.taxClass,
              taxRateName: s.taxRateName,
              rateMilliPct: s.rateMilliPct,
              grossMinor: s.grossMinor,
              netMinor: s.netMinor,
              taxMinor: s.taxMinor,
              totalMinor: s.totalMinor,
              warrantyDays: s.warrantyDays,
            })),
            totals: { currency: shop.currency, pricesIncludeTax: t.pricesIncludeTax, ...totals },
          };
          const sentAt = new Date(Date.now() - 3 * 3600_000);
          const rev = await tx.quoteRevision.create({
            data: {
              shopId: shop.id,
              ticketId: t.id,
              number: 1,
              snapshot: snapshot as unknown as Prisma.InputJsonValue,
              totalMinor: totals.totalMinor,
              currency: shopRow.currency,
              pricesIncludeTax: t.pricesIncludeTax,
              termsVersionId: terms.id,
              sentVia: 'COPIED',
              sentAt,
              expiresAt: new Date(sentAt.getTime() + 14 * 86_400_000),
              createdByUserId: t.createdByUserId,
              createdAt: sentAt,
            },
          });
          await tx.ticketEvent.create({
            data: {
              shopId: shop.id,
              ticketId: t.id,
              actorUserId: t.createdByUserId,
              type: 'approval_requested',
              data: {
                revisionId: rev.id,
                revisionNumber: 1,
                total: { amountMinor: totals.totalMinor, currency: shop.currency },
                sentVia: 'COPIED',
                channel: null,
                messageId: null,
                expiresAt: rev.expiresAt.toISOString(),
                copyOnly: true,
                sendAt: 'now',
              },
              createdAt: sentAt,
            },
          });
          console.log(`[seed]   ${quoteRevisionLabel(1)} sent on ticket ${t.number} (awaiting approval)`);
        }
      }
      console.log(`[seed]   price list: ${cat.services.length} services, ${cat.parts.length} parts; lines on ${open.length} open tickets; terms v${terms.number}`);
    },
    { timeout: 60_000 },
  );
}
