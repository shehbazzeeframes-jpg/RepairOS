/**
 * Per-shop defaults of Sprint 3 A, created on first use (and by shop creation and the seed): the print settings row
 * (paper per country, B19) and sample terms v1 (PR4.3, B23). Idempotent; safe under concurrency (unique keys).
 */
import { type CountryCode, defaultPaperSize, SAMPLE_TERMS } from '@repairos/contracts';
import type { ScopedTx, ShopPrintSettings, TermsVersion } from '@repairos/db';

export function sampleTerms(country: CountryCode, shopName: string): string {
  return SAMPLE_TERMS[country].replaceAll('{shop}', shopName);
}

export async function ensurePrintSettings(tx: ScopedTx, shop: { id: string; country: CountryCode }): Promise<ShopPrintSettings> {
  await tx.$executeRaw`
    INSERT INTO "shop_print_settings" ("id", "shopId", "paperSize", "updatedAt")
    VALUES (gen_random_uuid()::text, ${shop.id}, ${defaultPaperSize(shop.country)}, CURRENT_TIMESTAMP)
    ON CONFLICT ("shopId") DO NOTHING`;
  return (await tx.shopPrintSettings.findFirst({ where: { shopId: shop.id } }))!;
}

/** Current terms (highest number); seeds the country sample as v1 when the shop has none. */
export async function currentTerms(tx: ScopedTx, shop: { id: string; country: CountryCode; name: string }): Promise<TermsVersion> {
  const current = await tx.termsVersion.findFirst({ orderBy: { number: 'desc' } });
  if (current) return current;
  await tx.$executeRaw`
    INSERT INTO "terms_versions" ("id", "shopId", "number", "body")
    VALUES (gen_random_uuid()::text, ${shop.id}, 1, ${sampleTerms(shop.country, shop.name)})
    ON CONFLICT ("shopId", "number") DO NOTHING`;
  return (await tx.termsVersion.findFirst({ orderBy: { number: 'desc' } }))!;
}

export async function ensurePrintDefaults(tx: ScopedTx, shop: { id: string; country: CountryCode; name: string }): Promise<void> {
  await ensurePrintSettings(tx, shop);
  await currentTerms(tx, shop);
}
