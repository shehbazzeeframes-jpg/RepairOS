import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { classifyModels, MODEL_CLASSES, TENANT_MODELS } from './models';

describe('model classification', () => {
  it('classifies every Prisma model as tenant, shop, auth or global', () => {
    expect(MODEL_CLASSES.unclassified).toEqual([]);
    expect(MODEL_CLASSES.kinds.size).toBe(Prisma.dmmf.datamodel.models.length);
  });

  it('derives tenant models from the shopId field', () => {
    // Sprint 3 A tables are listed separately below (phase B adds its messaging tables to its own list).
    const SPRINT3A = ['Attachment', 'Product', 'QuoteDecision', 'QuoteRevision', 'Service', 'ServicePart', 'ShopCounter', 'ShopPrintSettings', 'StagedUpload', 'StorageCleanup', 'TermsVersion', 'TicketItem'];
    expect(SPRINT3A.every((m) => TENANT_MODELS.includes(m))).toBe(true);
    const SPRINT4 = [
      'ProductCategory',
      'ProductCompatibleModel',
      'PurchaseOrder',
      'PurchaseOrderLine',
      'PurchaseOrderReceipt',
      'ShopInventorySettings',
      'StockCount',
      'StockCountLine',
      'StockIdempotencyKey',
      'StockLevel',
      'StockMovement',
      'Supplier',
    ];
    expect(SPRINT4.every((m) => TENANT_MODELS.includes(m))).toBe(true);
    const SPRINT5 = [
      'CashMovement',
      'Invoice',
      'InvoiceLine',
      'Payment',
      'Refund',
      'RefundLine',
      'Register',
      'RegisterSession',
      'RegisterSessionNote',
      'SalesDocumentPrint',
      'SalesIdempotencyKey',
      'ShopSalesSettings',
    ];
    expect(SPRINT5.every((m) => TENANT_MODELS.includes(m))).toBe(true);
    // Sprint 6: BillingWebhookEvent is a platform table with a nullable shopId (like ProviderWebhookEvent): tenant-
    // classified, RLS on, the app role only SELECTs; writes go through SECURITY DEFINER functions.
    const SPRINT6 = ['BillingWebhookEvent', 'ShopBilling', 'ShopSmsCredits', 'SmsCreditGrant'];
    expect(SPRINT6.every((m) => TENANT_MODELS.includes(m))).toBe(true);
    // Sprint 7: per-shop feature flags, support requests and onboarding skips (RLS + isolation tests).
    // Sprint 7 §3.6: import batches and their rows (RLS + isolation tests in apps/api/test/imports.test.ts).
    const SPRINT7 = ['ImportBatch', 'ImportBatchRow', 'ShopFeatureFlag', 'ShopOnboardingSkip', 'SupportRequest'];
    expect(SPRINT7.every((m) => TENANT_MODELS.includes(m))).toBe(true);
    const listed = [...SPRINT3A, ...SPRINT4, ...SPRINT5, ...SPRINT6, ...SPRINT7];
    expect([...TENANT_MODELS].filter((m) => !listed.includes(m)).sort()).toEqual([
      'AuditLog',
      'BusinessHours',
      'Customer',
      'CustomerConsentEvent',
      'CustomerPhone',
      'Device',
      'Invitation',
      'Location',
      'Membership',
      'Message',
      'MessagingAccount',
      'NotificationOutbox',
      'NotificationTemplate',
      'ProviderWebhookEvent',
      'PublicTicketLink',
      'ShopMessagingSettings',
      'ShopTicketSettings',
      'ShopWhatsAppTemplateStatus',
      'SmsUsageMonth',
      'TaxRate',
      'Ticket',
      'TicketAccessory',
      'TicketChecklistItem',
      'TicketEvent',
      'TicketIdempotencyKey',
      'TicketIssue',
      'TicketNote',
      'TicketNotificationState',
      'TicketStatus',
      'TimeEntry',
    ]);
    for (const m of Prisma.dmmf.datamodel.models) {
      const hasShopId = m.fields.some((f) => f.name === 'shopId');
      expect(MODEL_CLASSES.kinds.get(m.name) === 'tenant', m.name).toBe(hasShopId);
    }
  });

  it('flags a new model that has no shopId and no explicit class', () => {
    const c = classifyModels([
      { name: 'Widget', fields: [{ name: 'id' }] },
      { name: 'Part', fields: [{ name: 'shopId' }] },
    ]);
    expect(c.unclassified).toEqual(['Widget']);
    expect(c.tenantModels).toEqual(['Part']);
  });
});
