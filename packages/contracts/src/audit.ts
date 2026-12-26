import { z } from 'zod';
import { IsoDateTime, LocalDate, daysInRange } from './common';

/**
 * Audit log (Sprint 1 story §6). Events are written in the same transaction as the change; before/after hold
 * changed fields only and never tokens, token hashes, passwords or session ids. Read-only: no write API.
 */

/** The 22 Sprint 1 audit actions. */
export const SPRINT1_AUDIT_ACTIONS = [
  'shop.created',
  'shop.updated',
  'shop.tax_settings_updated',
  'shop.hours_updated',
  'tax_rate.created',
  'tax_rate.updated',
  'tax_rate.archived',
  'tax_rate.restored',
  'tax_rate.default_changed',
  'invite.created',
  'invite.resent',
  'invite.revoked',
  'invite.link_copied',
  'invite.accepted',
  'member.role_changed',
  'member.deactivated',
  'member.reactivated',
  'time_entry.created',
  'time_entry.updated',
  'time_entry.deleted',
  'time_entry.auto_closed',
  'timesheet.exported',
] as const;

/**
 * The 12 Sprint 2 audit actions (story §5.8, decision A12). No personal data in before/after for customer and
 * device events (counts and ids only); passcode values never appear anywhere (A15).
 * - `customer.archived` / `customer.restored`: before/after `{ archivedAt }`.
 * - `customer.exported`: after `{ phones, devices, tickets, consentEvents }` (counts).
 * - `customer.erased`: after `{ phones, devices, tickets, consentEvents, notesKept }` (counts only).
 * - `device.passcode_viewed`: after `{ deviceId, ticketId }`.
 * - `device.passcode_changed`: before/after `{ lockType }` (never the value).
 * - `ticket.cancelled`: after `{ statusId, reason, returnedConfirmed }` (reason code; never the free-text note, A11-b).
 * - `ticket.reopened`: before `{ statusId }`, after `{ statusId }` (the free-text reason is only on the timeline, A11-b).
 * - `ticket_status.created`: after = the new status; `ticket_status.updated`: changed fields (name, category, colour,
 *   notifyCustomer, isHidden, requiresNote) before/after; `ticket_status.reordered` (entity Shop): `{ order: id[] }`.
 * - `shop.ticket_settings_updated` (entity Shop): changed settings before/after.
 */
export const SPRINT2_AUDIT_ACTIONS = [
  'customer.archived',
  'customer.restored',
  'customer.exported',
  'customer.erased',
  'device.passcode_viewed',
  'device.passcode_changed',
  'ticket.cancelled',
  'ticket.reopened',
  'ticket_status.created',
  'ticket_status.updated',
  'ticket_status.reordered',
  'shop.ticket_settings_updated',
] as const;

/**
 * The 19 Sprint 3 audit actions (story "Cross-cutting contract/data changes"). No free text and no personal data in
 * payloads (A11-b): reason CODES only, amounts in minor units, ids.
 * - `service.created`: after `{ name, priceMinor, taxClass }`; `service.updated`: changed of `{ name, priceMinor,
 *   taxClass, taxRateId, deviceType, brand, model, code, warrantyDays, durationMinutes, issueCode }` before/after;
 *   `service.archived` / `service.restored`: `{ archivedAt }`.
 * - `pricelist.imported` (entity Shop): after `{ created, updated, unchanged, skipped }` (counts).
 * - `product.created`: after `{ name, sku, priceMinor, costMinor, taxClass }`; `product.updated`: changed of
 *   `{ name, sku, priceMinor, costMinor, taxClass }`; `product.archived` / `product.restored`: `{ archivedAt }`.
 * - `ticket_item.price_overridden`: after `{ ticketId, itemId, reason }`, before/after `{ unitPriceMinor }`.
 * - `ticket_item.discounted`: after `{ ticketId, itemId, reason, discountPercentBp }`, before/after `{ discountMinor }`.
 * - `ticket_item.price_changed` (review L4): a custom line's own price changed; after `{ ticketId, itemId }`,
 *   before/after `{ unitPriceMinor }`.
 * - `quote.decision_recorded` (entity Ticket): after `{ revisionId, revisionNumber, decision, channel }`.
 * - `attachment.deleted`: after `{ ticketId, kind, reason }` (reason code; never a file name or caption).
 * - `shop.logo_updated` (entity Shop): after `{ logoAttachmentId }` (null = removed).
 * - `shop.print_settings_updated` (entity Shop): changed print settings before/after (tax IDs included; they are
 *   business identifiers, not personal data).
 * - `terms.published` (entity Shop): after `{ termsVersionId, number }` (never the body).
 * - `notification_template.updated`: after `{ key, channel, reset }` (never the body).
 * - `shop.messaging_settings_updated` (entity Shop): changed messaging settings before/after.
 * - `public_link.revoked` (entity Ticket): after `{ reason: 'staff_reset' | 'customer_erased' }`.
 */
export const SPRINT3_AUDIT_ACTIONS = [
  'service.created',
  'service.updated',
  'service.archived',
  'service.restored',
  'pricelist.imported',
  'product.created',
  'product.updated',
  'product.archived',
  'product.restored',
  'ticket_item.price_overridden',
  'ticket_item.discounted',
  'ticket_item.price_changed',
  'quote.decision_recorded',
  'attachment.deleted',
  'shop.logo_updated',
  'shop.print_settings_updated',
  'terms.published',
  'notification_template.updated',
  'shop.messaging_settings_updated',
  'public_link.revoked',
] as const;

/**
 * The 20 Sprint 4 audit actions (story "Cross-cutting contract/data changes"; C21: one entry per user action, ticket
 * use/return are on the ledger and timeline only). Ids, codes, counts and minor units only; no free text, no supplier
 * contact details.
 * - `product.cost_changed`: before/after `{ costMinor }` (the required note is not stored in the payload).
 * - `products.imported` (entity Shop): after `{ created, updated, unchanged, skipped, errors, movements, newSuppliers,
 *   newCategories, importBatchId }`.
 * - `product_category.created/updated/deleted`: `{ name }` before/after; deleted after `{ movedProducts }`.
 * - `stock.adjusted` (entity Product): after `{ kind, quantity, reason, movementId }`.
 * - `stock.received_manual` (entity Product): after `{ quantity, unitCostMinor, supplierId, movementId }`.
 * - `stock_count.posted`: after `{ lines, movements, varianceUnits, setUncountedToZero }`; `stock_count.cancelled`.
 * - `supplier.created/updated/archived/restored`: `{ name }` / changed field NAMES only / `{ archivedAt }`.
 * - `purchase_order.created/ordered/received/closed/cancelled`: `{ number, supplierId }`, received: `{ receiptId,
 *   receiptNumber, lines, units }`, closed: `{ shortUnits }`, cancelled: `{ reasonGiven }`.
 * - `shop.inventory_settings_updated` (entity Shop): changed settings before/after.
 * - `shop.tax_mode_notice_dismissed` (entity Shop): before `{ taxModeChangedAt, pricesEnteredIncludingTax }`.
 * Sprint 3 `product.updated` gains barcode, tracking, reorder point/qty, supplier, category, kind before/after.
 */
export const SPRINT4_AUDIT_ACTIONS = [
  'product.cost_changed',
  'products.imported',
  'product_category.created',
  'product_category.updated',
  'product_category.deleted',
  'stock.adjusted',
  'stock.received_manual',
  'stock_count.posted',
  'stock_count.cancelled',
  'supplier.created',
  'supplier.updated',
  'supplier.archived',
  'supplier.restored',
  'purchase_order.created',
  'purchase_order.ordered',
  'purchase_order.received',
  'purchase_order.closed',
  'purchase_order.cancelled',
  'shop.inventory_settings_updated',
  'shop.tax_mode_notice_dismissed',
] as const;

/**
 * Sprint 4 system audit actions (no user: `actorUserId` null = "System"), written by the daily jobs.
 * - `stock.integrity_mismatch` (entity Product): the nightly SL2 check found Σ movements ≠ on-hand; after
 *   `{ locationId, onHand, ledger }`. Logged as `ALERT stock-integrity-mismatch` too.
 */
export const SPRINT4_SYSTEM_AUDIT_ACTIONS = ['stock.integrity_mismatch'] as const;

/**
 * Sprint 5 audit actions (story §12, group `sales` "Sales & payments"). Payloads hold ids, amounts (minor units), counts
 * and reason codes only — never free text, card details or personal data (story DoD).
 * - `shop.sales_settings_updated` (Shop): `{ changed: string[], before/after: numbers and flags only }`.
 * - `register.*` (Register): `{ name }` is NOT stored (free text); `{ registerId }`.
 * - `register_session.opened` (RegisterSession): `{ registerId, number, openingFloatMinor, openingVarianceMinor }`;
 *   `.closed`: `{ expectedCashMinor, countedCashMinor, overShortMinor, countAttempts }`; `.note_added`: `{ noteId }`.
 * - `cash.paid_in` / `cash.paid_out` (RegisterSession): `{ cashMovementId, amountMinor, reason }`.
 * - `invoice.issued` (Invoice): `{ number, totalMinor, paidMinor, ticketIds, methods }`; `.issued_unpaid`:
 *   `{ balanceDueMinor, reason }`; `.discounted`: `{ linesDiscounted, lineDiscountMinor, orderDiscountMinor, reasons }`;
 *   `.voided`: `{ reason, paymentIds, reversedMinor }`.
 * - `payment.recorded` / `deposit.recorded` (Payment): `{ invoiceId?, ticketId?, method, amountMinor }`.
 * - `deposit.refunded` / `refund.issued` (Refund): `{ number, totalMinor, lineCount?, restockedUnits?, methods, reason }`.
 * - `ticket.collected_unpaid` (Ticket): `{ invoiceId, balanceDueMinor, reason }`.
 */
export const SPRINT5_AUDIT_ACTIONS = [
  'shop.sales_settings_updated',
  'register.created',
  'register.updated',
  'register.archived',
  'register.restored',
  'register_session.opened',
  'register_session.closed',
  'register_session.note_added',
  'cash.paid_in',
  'cash.paid_out',
  'invoice.issued',
  'invoice.issued_unpaid',
  'invoice.discounted',
  'invoice.voided',
  'payment.recorded',
  'deposit.recorded',
  'deposit.refunded',
  'refund.issued',
  'ticket.collected_unpaid',
] as const;

/**
 * Sprint 6 (story contract summary; payloads hold ids, statuses, amounts and counts, never card or Stripe secret data):
 * - `billing.checkout_started` `{ interval }`; `billing.subscribed` `{ interval, priceRegion }`;
 *   `billing.status_changed` `{ from, to }` (actor system, only on change); `billing.plan_changed` `{ from, to }`;
 *   `billing.seats_changed` `{ from, to }`; `billing.cancel_scheduled` / `billing.resumed` `{}`;
 *   `billing.sms_bundle_purchased` `{ segments, amountMinor, currency }`; support CLI (actor system + `note`):
 *   `billing.complimentary_set` `{ until }`, `billing.trial_extended` `{ from, to, days }`,
 *   `billing.sms_credits_adjusted` `{ delta, balance }`, `billing.fake_ids_cleared` `{ status, … }` (staging switched from
 *   the fake provider to Stripe: `billing:clear-fake`).
 * - `report.exported` (Shop) `{ report, from, to, rowCount }` (no filter text).
 * - `shop.tax_reviewed` (Shop) `{}`: "These are right" on the Tax page (G16).
 * - `shop.getting_started_dismissed` / `shop.getting_started_restored` (Shop) `{}` (F36, undo).
 */
export const SPRINT6_AUDIT_ACTIONS = [
  'billing.checkout_started',
  'billing.subscribed',
  'billing.status_changed',
  'billing.plan_changed',
  'billing.seats_changed',
  'billing.cancel_scheduled',
  'billing.resumed',
  'billing.sms_bundle_purchased',
  'billing.complimentary_set',
  'billing.trial_extended',
  'billing.sms_credits_adjusted',
  'billing.fake_ids_cleared',
  'report.exported',
  'shop.tax_reviewed',
  'shop.getting_started_dismissed',
  'shop.getting_started_restored',
] as const;

/**
 * Sprint 7 (account security, beta ops). Tenant audit:
 * - `flags.changed` (Shop) `{ flag, enabled, note }`: support CLI `flags:set` (actor system).
 * Account events are per user, not per shop: they go to the platform audit (`PLATFORM_AUDIT_ACTIONS`).
 */
export const SPRINT7_ACCOUNT_AUDIT_ACTIONS = ['flags.changed'] as const;

/**
 * Sprint 7 platform audit (`platform_audit_logs`, no shop; support only, never shown in a shop's audit log). Data never
 * holds codes, passwords or tokens:
 * - `auth.2fa_enabled` / `auth.2fa_disabled` / `auth.backup_codes_regenerated` `{}`;
 * - `auth.2fa_failed` `{ method: 'totp' | 'backup_code' }`; `auth.2fa_reset` `{ note }` (support CLI);
 * - `auth.session_revoked` `{ sessionId }`; `auth.sessions_revoked_all` `{ count }`;
 * - `auth.password_changed` `{ via: 'change' | 'reset', revokedSessions }`;
 * - `pilot_code.created` / `pilot_code.revoked` `{ codeId, note }`; `pilot_code.redeemed` `{ codeId, shopId? }`.
 */
export const PLATFORM_AUDIT_ACTIONS = [
  'auth.2fa_enabled',
  'auth.2fa_disabled',
  'auth.2fa_failed',
  'auth.2fa_reset',
  'auth.backup_codes_regenerated',
  'auth.session_revoked',
  'auth.sessions_revoked_all',
  'auth.password_changed',
  'pilot_code.created',
  'pilot_code.revoked',
  'pilot_code.redeemed',
] as const;
export const PlatformAuditAction = z.enum(PLATFORM_AUDIT_ACTIONS);
export type PlatformAuditAction = z.infer<typeof PlatformAuditAction>;

/**
 * Sprint 7 §3 imports (entity Shop as `products.imported`, the batch id in `after`; counts and ids only, never personal
 * data, G18):
 * - `customers.imported` after `{ batchId, rowCount, created, devices, filled, skipped, merged, errors }`;
 * - `tickets.imported` after `{ batchId, rowCount, created, customersCreated, skipped, errors, numberFrom, numberTo }`;
 * - `import.undone` after `{ batchId, kind, customers, devices, tickets, counterResetTo }`.
 * Review SEC-09: `customer.export_refused` (entity Customer) after `{ reason: 'TOO_LARGE', plannedBytes, files, limitBytes }`.
 */
export const SPRINT7_AUDIT_ACTIONS = ['customers.imported', 'tickets.imported', 'import.undone', 'customer.export_refused'] as const;

/**
 * Sprint 7 code review S5 (entity Shop, batch id in `after`, counts only):
 * - `import.retried` (POST …/retry of a stuck batch) after `{ batchId, kind, status, op }`;
 * - `import.cancelled` (POST …/cancel) before `{ status }`, after `{ batchId, kind, status, outcome }` (`ImportCancelOutcome`,
 *   plus `keptCustomers`, `keptDevices` when an undo stopped part-way);
 * - `import.recovered` (the stuck-import sweeper, actor System) after `{ batchId, kind, status, action }` with action
 *   `REQUEUED` | `UNDO_RESUMED` | `UNDO_RESTORED`.
 */
export const SPRINT7_REVIEW_AUDIT_ACTIONS = ['import.retried', 'import.cancelled', 'import.recovered'] as const;

/**
 * Sprint 7 PERF-09 (load test Run 2): `report.export_started` (Shop) `{ report, detail?, from?, to?, asOf? }` (the
 * requested range; no filter text) is committed in its own transaction BEFORE a CSV export streams, so a file never
 * goes out without an audit row, even when the database is too busy for the completion row. `report.exported` (same
 * shape as before: resolved range and the rows written) is the completion row, written after the rows.
 */
export const SPRINT7_PERF_AUDIT_ACTIONS = ['report.export_started'] as const;

/** Every audit action (Sprint 1, 2, 3, 4, 5, 6, then 7). */
export const AUDIT_ACTIONS = [
  ...SPRINT1_AUDIT_ACTIONS,
  ...SPRINT2_AUDIT_ACTIONS,
  ...SPRINT3_AUDIT_ACTIONS,
  ...SPRINT4_AUDIT_ACTIONS,
  ...SPRINT4_SYSTEM_AUDIT_ACTIONS,
  ...SPRINT5_AUDIT_ACTIONS,
  ...SPRINT6_AUDIT_ACTIONS,
  ...SPRINT7_ACCOUNT_AUDIT_ACTIONS,
  ...SPRINT7_AUDIT_ACTIONS,
  ...SPRINT7_REVIEW_AUDIT_ACTIONS,
  ...SPRINT7_PERF_AUDIT_ACTIONS,
] as const;

export const AuditAction = z.enum(AUDIT_ACTIONS);
export type AuditAction = z.infer<typeof AuditAction>;

export const AuditEntityType = z.enum([
  'Shop',
  'TaxRate',
  'Invitation',
  'Membership',
  'TimeEntry',
  'Customer',
  'Device',
  'Ticket',
  'TicketStatus',
  // Sprint 3
  'Service',
  'Product',
  'TicketItem',
  'Attachment',
  'NotificationTemplate',
  // Sprint 4
  'ProductCategory',
  'Supplier',
  'PurchaseOrder',
  'StockCount',
  // Sprint 5
  'Invoice',
  'Refund',
  'Payment',
  'Register',
  'RegisterSession',
  // Sprint 6
  'ShopBilling',
]);
export type AuditEntityType = z.infer<typeof AuditEntityType>;

export const AuditActionGroup = z.enum([
  'shop_settings',
  'tax',
  'business_hours',
  'staff',
  'timesheets',
  'customers',
  'tickets',
  'ticket_settings',
  // Sprint 3
  'pricing',
  'notifications',
  // Sprint 4
  'inventory',
  // Sprint 5
  'sales',
  // Sprint 6
  'billing',
  'reports',
  // Sprint 7
  'imports',
]);
export type AuditActionGroup = z.infer<typeof AuditActionGroup>;

export const AUDIT_ACTION_GROUP_LABELS: Record<AuditActionGroup, string> = {
  shop_settings: 'Shop settings',
  tax: 'Tax',
  business_hours: 'Business hours',
  staff: 'Staff & invites',
  timesheets: 'Timesheets',
  customers: 'Customers & privacy',
  tickets: 'Tickets',
  ticket_settings: 'Ticket settings',
  pricing: 'Price list & pricing',
  notifications: 'Notifications',
  inventory: 'Inventory & purchasing',
  sales: 'Sales & payments',
  billing: 'Billing',
  reports: 'Reports',
  imports: 'Imports',
};

export const AUDIT_ACTION_META: Record<AuditAction, { label: string; group: AuditActionGroup; entityType: AuditEntityType }> = {
  'shop.created': { label: 'Created shop', group: 'shop_settings', entityType: 'Shop' },
  'shop.updated': { label: 'Updated shop details', group: 'shop_settings', entityType: 'Shop' },
  'shop.tax_settings_updated': { label: 'Changed tax settings', group: 'tax', entityType: 'Shop' },
  'shop.hours_updated': { label: 'Changed business hours', group: 'business_hours', entityType: 'Shop' },
  'tax_rate.created': { label: 'Added tax rate', group: 'tax', entityType: 'TaxRate' },
  'tax_rate.updated': { label: 'Edited tax rate', group: 'tax', entityType: 'TaxRate' },
  'tax_rate.archived': { label: 'Archived tax rate', group: 'tax', entityType: 'TaxRate' },
  'tax_rate.restored': { label: 'Restored tax rate', group: 'tax', entityType: 'TaxRate' },
  'tax_rate.default_changed': { label: 'Changed default tax rate', group: 'tax', entityType: 'TaxRate' },
  'invite.created': { label: 'Invited', group: 'staff', entityType: 'Invitation' },
  'invite.resent': { label: 'Resent invite', group: 'staff', entityType: 'Invitation' },
  'invite.revoked': { label: 'Revoked invite', group: 'staff', entityType: 'Invitation' },
  'invite.link_copied': { label: 'Copied invite link', group: 'staff', entityType: 'Invitation' },
  'invite.accepted': { label: 'Accepted invite', group: 'staff', entityType: 'Invitation' },
  'member.role_changed': { label: 'Changed role', group: 'staff', entityType: 'Membership' },
  'member.deactivated': { label: 'Deactivated', group: 'staff', entityType: 'Membership' },
  'member.reactivated': { label: 'Reactivated', group: 'staff', entityType: 'Membership' },
  'time_entry.created': { label: 'Added time entry', group: 'timesheets', entityType: 'TimeEntry' },
  'time_entry.updated': { label: 'Fixed time entry', group: 'timesheets', entityType: 'TimeEntry' },
  'time_entry.deleted': { label: 'Deleted time entry', group: 'timesheets', entityType: 'TimeEntry' },
  'time_entry.auto_closed': { label: 'Closed time entry on deactivation', group: 'timesheets', entityType: 'TimeEntry' },
  'timesheet.exported': { label: 'Exported timesheet', group: 'timesheets', entityType: 'Shop' },
  'customer.archived': { label: 'Archived customer', group: 'customers', entityType: 'Customer' },
  'customer.restored': { label: 'Restored customer', group: 'customers', entityType: 'Customer' },
  'customer.exported': { label: 'Exported customer data', group: 'customers', entityType: 'Customer' },
  'customer.export_refused': { label: 'Customer export refused (too large)', group: 'customers', entityType: 'Customer' },
  'customer.erased': { label: 'Erased customer', group: 'customers', entityType: 'Customer' },
  'device.passcode_viewed': { label: 'Viewed device passcode', group: 'customers', entityType: 'Device' },
  'device.passcode_changed': { label: 'Changed device passcode', group: 'customers', entityType: 'Device' },
  'ticket.cancelled': { label: 'Cancelled ticket', group: 'tickets', entityType: 'Ticket' },
  'ticket.reopened': { label: 'Reopened ticket', group: 'tickets', entityType: 'Ticket' },
  'ticket_status.created': { label: 'Added ticket status', group: 'ticket_settings', entityType: 'TicketStatus' },
  'ticket_status.updated': { label: 'Edited ticket status', group: 'ticket_settings', entityType: 'TicketStatus' },
  'ticket_status.reordered': { label: 'Reordered ticket statuses', group: 'ticket_settings', entityType: 'Shop' },
  'shop.ticket_settings_updated': { label: 'Changed ticket settings', group: 'ticket_settings', entityType: 'Shop' },
  'service.created': { label: 'Added service', group: 'pricing', entityType: 'Service' },
  'service.updated': { label: 'Edited service', group: 'pricing', entityType: 'Service' },
  'service.archived': { label: 'Archived service', group: 'pricing', entityType: 'Service' },
  'service.restored': { label: 'Restored service', group: 'pricing', entityType: 'Service' },
  'pricelist.imported': { label: 'Imported price list', group: 'pricing', entityType: 'Shop' },
  'product.created': { label: 'Added product', group: 'inventory', entityType: 'Product' },
  'product.updated': { label: 'Edited product', group: 'inventory', entityType: 'Product' },
  'product.archived': { label: 'Archived product', group: 'inventory', entityType: 'Product' },
  'product.restored': { label: 'Restored product', group: 'inventory', entityType: 'Product' },
  'ticket_item.price_overridden': { label: 'Changed a line price', group: 'pricing', entityType: 'TicketItem' },
  'ticket_item.discounted': { label: 'Discounted a line', group: 'pricing', entityType: 'TicketItem' },
  'ticket_item.price_changed': { label: 'Changed a custom line price', group: 'pricing', entityType: 'TicketItem' },
  'quote.decision_recorded': { label: 'Recorded quote decision', group: 'tickets', entityType: 'Ticket' },
  'attachment.deleted': { label: 'Deleted photo', group: 'tickets', entityType: 'Attachment' },
  'shop.logo_updated': { label: 'Changed logo', group: 'shop_settings', entityType: 'Shop' },
  'shop.print_settings_updated': { label: 'Changed receipt & printing settings', group: 'shop_settings', entityType: 'Shop' },
  'terms.published': { label: 'Published terms & conditions', group: 'shop_settings', entityType: 'Shop' },
  'notification_template.updated': { label: 'Edited message template', group: 'notifications', entityType: 'NotificationTemplate' },
  'shop.messaging_settings_updated': { label: 'Changed notification settings', group: 'notifications', entityType: 'Shop' },
  'public_link.revoked': { label: 'Reset status link', group: 'customers', entityType: 'Ticket' },
  'product.cost_changed': { label: 'Changed average cost', group: 'inventory', entityType: 'Product' },
  'products.imported': { label: 'Imported products', group: 'inventory', entityType: 'Shop' },
  'customers.imported': { label: 'Imported customers', group: 'imports', entityType: 'Shop' },
  'tickets.imported': { label: 'Imported open repairs', group: 'imports', entityType: 'Shop' },
  'import.undone': { label: 'Undid an import', group: 'imports', entityType: 'Shop' },
  'import.retried': { label: 'Retried a stuck import', group: 'imports', entityType: 'Shop' },
  'import.cancelled': { label: 'Cancelled a stuck import', group: 'imports', entityType: 'Shop' },
  'import.recovered': { label: 'Restarted a stuck import', group: 'imports', entityType: 'Shop' },
  'product_category.created': { label: 'Added category', group: 'inventory', entityType: 'ProductCategory' },
  'product_category.updated': { label: 'Renamed category', group: 'inventory', entityType: 'ProductCategory' },
  'product_category.deleted': { label: 'Deleted category', group: 'inventory', entityType: 'ProductCategory' },
  'stock.adjusted': { label: 'Adjusted stock', group: 'inventory', entityType: 'Product' },
  'stock.received_manual': { label: 'Received stock', group: 'inventory', entityType: 'Product' },
  'stock_count.posted': { label: 'Posted stock take', group: 'inventory', entityType: 'StockCount' },
  'stock_count.cancelled': { label: 'Cancelled stock take', group: 'inventory', entityType: 'StockCount' },
  'supplier.created': { label: 'Added supplier', group: 'inventory', entityType: 'Supplier' },
  'supplier.updated': { label: 'Edited supplier', group: 'inventory', entityType: 'Supplier' },
  'supplier.archived': { label: 'Archived supplier', group: 'inventory', entityType: 'Supplier' },
  'supplier.restored': { label: 'Restored supplier', group: 'inventory', entityType: 'Supplier' },
  'purchase_order.created': { label: 'Created purchase order', group: 'inventory', entityType: 'PurchaseOrder' },
  'purchase_order.ordered': { label: 'Marked purchase order as ordered', group: 'inventory', entityType: 'PurchaseOrder' },
  'purchase_order.received': { label: 'Received delivery', group: 'inventory', entityType: 'PurchaseOrder' },
  'purchase_order.closed': { label: 'Closed purchase order short', group: 'inventory', entityType: 'PurchaseOrder' },
  'purchase_order.cancelled': { label: 'Cancelled purchase order', group: 'inventory', entityType: 'PurchaseOrder' },
  'shop.inventory_settings_updated': { label: 'Changed inventory settings', group: 'inventory', entityType: 'Shop' },
  'shop.tax_mode_notice_dismissed': { label: 'Dismissed the tax-mode notice', group: 'tax', entityType: 'Shop' },
  'stock.integrity_mismatch': { label: 'Stock check found a mismatch', group: 'inventory', entityType: 'Product' },  'shop.sales_settings_updated': { label: 'Changed sales settings', group: 'sales', entityType: 'Shop' },
  'register.created': { label: 'Added register', group: 'sales', entityType: 'Register' },
  'register.updated': { label: 'Renamed register', group: 'sales', entityType: 'Register' },
  'register.archived': { label: 'Archived register', group: 'sales', entityType: 'Register' },
  'register.restored': { label: 'Restored register', group: 'sales', entityType: 'Register' },
  'register_session.opened': { label: 'Opened register', group: 'sales', entityType: 'RegisterSession' },
  'register_session.closed': { label: 'Closed register', group: 'sales', entityType: 'RegisterSession' },
  'register_session.note_added': { label: 'Added a note to a register session', group: 'sales', entityType: 'RegisterSession' },
  'cash.paid_in': { label: 'Paid cash in', group: 'sales', entityType: 'RegisterSession' },
  'cash.paid_out': { label: 'Paid cash out', group: 'sales', entityType: 'RegisterSession' },
  'invoice.issued': { label: 'Issued invoice', group: 'sales', entityType: 'Invoice' },
  'invoice.issued_unpaid': { label: 'Issued invoice with a balance due', group: 'sales', entityType: 'Invoice' },
  'invoice.discounted': { label: 'Gave a discount', group: 'sales', entityType: 'Invoice' },
  'invoice.voided': { label: 'Voided invoice', group: 'sales', entityType: 'Invoice' },
  'payment.recorded': { label: 'Recorded payment', group: 'sales', entityType: 'Payment' },
  'deposit.recorded': { label: 'Took deposit', group: 'sales', entityType: 'Payment' },
  'deposit.refunded': { label: 'Refunded deposit', group: 'sales', entityType: 'Refund' },
  'refund.issued': { label: 'Issued refund', group: 'sales', entityType: 'Refund' },
  'ticket.collected_unpaid': { label: 'Collected with a balance due', group: 'sales', entityType: 'Ticket' },
  'billing.checkout_started': { label: 'Started checkout', group: 'billing', entityType: 'ShopBilling' },
  'billing.subscribed': { label: 'Subscribed', group: 'billing', entityType: 'ShopBilling' },
  'billing.status_changed': { label: 'Subscription status changed', group: 'billing', entityType: 'ShopBilling' },
  'billing.plan_changed': { label: 'Changed billing interval', group: 'billing', entityType: 'ShopBilling' },
  'billing.seats_changed': { label: 'Changed extra users', group: 'billing', entityType: 'ShopBilling' },
  'billing.cancel_scheduled': { label: 'Scheduled cancellation', group: 'billing', entityType: 'ShopBilling' },
  'billing.resumed': { label: 'Resumed subscription', group: 'billing', entityType: 'ShopBilling' },
  'billing.sms_bundle_purchased': { label: 'Bought an SMS bundle', group: 'billing', entityType: 'ShopBilling' },
  'billing.complimentary_set': { label: 'Set a complimentary period', group: 'billing', entityType: 'ShopBilling' },
  'billing.trial_extended': { label: 'Extended the trial', group: 'billing', entityType: 'ShopBilling' },
  'billing.sms_credits_adjusted': { label: 'Adjusted SMS credits', group: 'billing', entityType: 'ShopBilling' },
  'billing.fake_ids_cleared': { label: 'Cleared test billing data', group: 'billing', entityType: 'ShopBilling' },
  'report.exported': { label: 'Exported a report', group: 'reports', entityType: 'Shop' },
  'report.export_started': { label: 'Started a report export', group: 'reports', entityType: 'Shop' },
  'shop.tax_reviewed': { label: 'Confirmed tax rates', group: 'tax', entityType: 'Shop' },
  'shop.getting_started_dismissed': { label: 'Hid Getting started', group: 'shop_settings', entityType: 'Shop' },
  'shop.getting_started_restored': { label: 'Showed Getting started again', group: 'shop_settings', entityType: 'Shop' },
  'flags.changed': { label: 'Changed a beta feature', group: 'shop_settings', entityType: 'Shop' },
};

export function auditActionsInGroup(group: AuditActionGroup): AuditAction[] {
  return AUDIT_ACTIONS.filter((a) => AUDIT_ACTION_META[a].group === group);
}

export const AUDIT_PAGE_SIZE = 50;
export const MAX_AUDIT_RANGE_DAYS = 366;

/**
 * GET /api/audit-events?from=YYYY-MM-DD&to=YYYY-MM-DD&userId=&action=&actionGroup=&cursor=&limit=
 * · permission `audit.view` → 200 `AuditEventListResponse`, newest first.
 * `from`/`to`: inclusive shop-local dates, max 1 year (366 days); web default = last 7 days.
 * `userId` filters by actor; `action` and `actionGroup` may be combined (AND).
 * `cursor`: opaque, from the previous page's `nextCursor`. `limit` default 50, max 100.
 * Errors: 400 VALIDATION_FAILED (bad range or cursor).
 */
export const AuditEventListQuery = z
  .object({
    from: LocalDate,
    to: LocalDate,
    userId: z.string().min(1).optional(),
    action: AuditAction.optional(),
    actionGroup: AuditActionGroup.optional(),
    cursor: z.string().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(AUDIT_PAGE_SIZE),
  })
  .superRefine((v, ctx) => {
    if (v.to < v.from) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'End date must be on or after start date' });
    } else if (daysInRange(v.from, v.to) > MAX_AUDIT_RANGE_DAYS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'Choose a range of one year or less' });
    }
  });
export type AuditEventListQuery = z.infer<typeof AuditEventListQuery>;

const AuditActor = z.object({
  userId: z.string(),
  /** Deactivated people are still named. */
  name: z.string(),
});

export const AuditEventSummary = z.object({
  id: z.string(),
  createdAt: IsoDateTime,
  action: AuditAction,
  /** null = "System" */
  actor: AuditActor.nullable(),
  entityType: AuditEntityType,
  entityId: z.string(),
  /**
   * e.g. "Sam Lee" (Membership), "VAT" (TaxRate), "sam@x.com" (Invitation), "Ali Khan" / "Erased customer"
   * (Customer, resolved at read time so erased names never survive), "iPhone 13" (Device), "T-1042" (Ticket), "In repair" (TicketStatus); null when not resolvable.
   */
  entityLabel: z.string().nullable(),
});
export type AuditEventSummary = z.infer<typeof AuditEventSummary>;

export const AuditEventListResponse = z.object({
  items: z.array(AuditEventSummary),
  /** null = end of list */
  nextCursor: z.string().nullable(),
  /** Sprint 6 (G17): anything exists in this shop, ignoring filters — tells "nothing yet" from "no results". */
  hasAny: z.boolean().optional(),
});
export type AuditEventListResponse = z.infer<typeof AuditEventListResponse>;

/**
 * GET /api/audit-events/:id · permission `audit.view` → 200 `AuditEventDetail`. 404 NOT_FOUND.
 * `before`/`after` are changed fields only (created = only after, deleted = only before), raw stored values
 * (instants as ISO UTC, rates as rateMilliPct, roles as enum); the web formats them.
 */
export const AuditEventDetail = AuditEventSummary.extend({
  before: z.record(z.unknown()).nullable(),
  after: z.record(z.unknown()).nullable(),
});
export type AuditEventDetail = z.infer<typeof AuditEventDetail>;
