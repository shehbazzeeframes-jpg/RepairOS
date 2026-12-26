import { z } from 'zod';
import { Role } from './roles';

/**
 * Fixed role × permission matrix (Sprint 1 story §1, tech-lead decision D3).
 * The API guard (`@RequirePermission`) and the web UI both read this; nothing else decides access.
 * Not editable per shop in the MVP.
 */
export const PERMISSIONS = [
  'settings.view',
  'settings.manage',
  'tax.manage',
  'staff.view',
  'staff.manage',
  'timeclock.self',
  'timesheet.view',
  'timesheet.edit',
  'timesheet.export',
  'audit.view',
  'billing.manage',
  'shop.delete',
  /** Settings → Ticket statuses (add, rename, recolour, re-categorise, reorder, hide). */
  'statuses.manage',
  /** Ticket list, detail, timeline, dashboard counts, global search over tickets. */
  'tickets.view',
  /** Check in a device (new ticket, warranty ticket). Nested new customer/device also needs `customers.manage`. */
  'tickets.create',
  /**
   * Edit ticket details (issues, checklist, accessories, estimate, due, priority), add/edit own notes, change status
   * WITHIN the open/waiting/ready categories, assign/reassign/take. Changing a ticket's device or customer also
   * needs `customers.manage`.
   * Sprint 3: add/remove lines and change quantity/description **at list price**, add custom lines (B4), turn an
   * estimate into a line, send a quote, record a phone/in-person decision, upload photos, change photo visibility,
   * delete OWN photo within 10 minutes, capture a signature after check-in, Send update, retry/dismiss messages,
   * mute updates for a ticket. Price overrides and discounts additionally need `pos.discount`.
   */
  'tickets.edit',
  /**
   * Close lifecycle (Sprint 2 decision A3): move a ticket into a `closed` status — Collect (COLLECTED, from a ready
   * status only), Cancel (CANCELLED or a custom closed status, with a reason) — and Reopen a closed ticket within
   * 7 days. No separate collect/reopen keys exist; Technicians do not have this key.
   */
  'tickets.cancel',
  /** Reveal a device passcode/pattern from a non-closed ticket (POST, audited, rate limited). */
  'tickets.view_passcode',
  /** Customer list/detail/devices; global search over customers and devices; duplicate and IMEI look-ups. */
  'customers.view',
  /** Create/edit/archive/restore customers; create/edit/archive devices incl. setting a passcode; record consent. */
  'customers.manage',
  /** GDPR export (JSON) and erase/anonymise. */
  'customers.export_delete',
  /** Settings → Price list: create/edit/archive/restore services, CSV import/export (Sprint 3, B2). */
  'pricelist.manage',
  /** Settings → Notifications: channels, templates, quiet hours, usage, shop message log, unmatched inbound (Sprint 3). */
  'notifications.manage',
  /**
   * Sprint 4: Inventory list and product detail WITHOUT cost (on-hand, on order, stock status, movement history in
   * quantities), global search and scan lookup of products, the dashboard low-stock tile, printing product labels.
   * (Sprint 3: parts in pickers and lists, never cost.)
   */
  'inventory.view',
  /**
   * Sprint 4: cost and margin everywhere: average cost, movement cost/value, inventory value, PO amounts, the ticket
   * line cost snapshot and margin hint, the cost column of the product CSV export. Without it cost fields are absent
   * from every DTO (C18).
   */
  'inventory.view_cost',
  /**
   * Sprint 4: create/edit/archive/restore products (all fields incl. barcode, category, reorder settings, compatible
   * models, tracking on/off), manage categories, product CSV import/export, edit the average cost by hand (also needs
   * `inventory.view_cost`).
   */
  'inventory.manage',
  /** Sprint 4: single-product adjustment (with reason), set counted quantity, manual receive (no PO), stock take. */
  'inventory.adjust',
  /** Sprint 4: add, change quantity of and remove STOCKED part lines on a ticket (moves stock). Also needs `tickets.edit`. */
  'inventory.use_parts',
  /**
   * Sprint 4: suppliers (CRUD/archive), purchase orders (create, edit, mark ordered, receive, close short, cancel,
   * print), "Create POs from low stock".
   */
  'purchasing.manage',
  /**
   * Sprint 4 (ruling R1, new key): receive deliveries against an ORDERED / PARTIALLY_RECEIVED PO. Sees the PO list and
   * detail without costs (unless also `inventory.view_cost`), records received quantities at the line cost, prints
   * labels for received items. Cannot create, edit, order, close or cancel POs, or receive a DRAFT.
   */
  'purchasing.receive',
  /**
   * Sprint 5: open Sales (POS), build a cart of retail items, services and ready tickets, check out, take payments and
   * deposits, pay a balance due later, see the invoice list/detail, reprint and email invoices and receipts, return an
   * excess deposit at checkout (E24), search invoices, the customer's Invoices tab.
   */
  'pos.sell',
  /**
   * Sprint 3 (B3): override a ticket line's unit price and give a line discount (with a reason, audited).
   * Sprint 5: line discounts and price overrides at the POS, the ORDER discount, the EXEMPT tax class on a custom line
   * (review L4), and a zero-price warranty line whose original warranty has expired or never existed (E37).
   */
  'pos.discount',
  /**
   * Sprint 5: refunds (credit notes) of any invoice, deposit refunds outside the Cancel flow, voiding any invoice while
   * its session is open (front desk may void only its OWN invoice within 10 minutes, E19, without this key).
   */
  'pos.refund',
  /**
   * Sprint 5 (new, E25): issue an invoice with a balance due (part or no payment) and Collect a ticket that still owes
   * money, with a reason. Owner and Manager only.
   */
  'pos.allow_unpaid',
  /**
   * Sprint 5: open and close a register session (blind cash count, E11), pay in / pay out, print the Z-report of a
   * session the user closed. Never shows expected cash by itself (that needs `reports.view`).
   */
  'register.operate',
  /**
   * Sprint 5: expected cash live during a session, the session history and every Z-report, the dashboard "Sales today"
   * tile. Sprint 6: the reports.
   */
  'reports.view',
  'reports.export',
  'data.import',
] as const;

export const Permission = z.enum(PERMISSIONS);
export type Permission = z.infer<typeof Permission>;

/** Keys whose routes/screens are enforced in Sprint 1. Later keys exist so the UI/API can be written against them. */
export const SPRINT1_ENFORCED_PERMISSIONS = [
  'settings.view',
  'settings.manage',
  'tax.manage',
  'staff.view',
  'staff.manage',
  'timeclock.self',
  'timesheet.view',
  'timesheet.edit',
  'timesheet.export',
  'audit.view',
] as const satisfies readonly Permission[];

/** Keys whose routes/screens are enforced from Sprint 2 (story §0). No grants changed. */
export const SPRINT2_ENFORCED_PERMISSIONS = [
  'tickets.view',
  'tickets.create',
  'tickets.edit',
  'tickets.cancel',
  'tickets.view_passcode',
  'customers.view',
  'customers.manage',
  'customers.export_delete',
  'statuses.manage',
  'settings.manage',
] as const satisfies readonly Permission[];

/** Keys whose routes/screens are enforced from Sprint 3 (story §0, B1). No new keys, no grant changes. */
export const SPRINT3_ENFORCED_PERMISSIONS = [
  'pricelist.manage',
  'notifications.manage',
  'pos.discount',
  'inventory.view',
  'inventory.view_cost',
  'inventory.manage',
] as const satisfies readonly Permission[];

/**
 * Keys whose routes/screens are enforced from Sprint 4 (story §0). One new key, `purchasing.receive` (O/M/FD, R1);
 * no other grant changes. The matrix is code, so existing shops get the key with no data migration.
 */
export const SPRINT4_ENFORCED_PERMISSIONS = [
  'inventory.adjust',
  'inventory.use_parts',
  'purchasing.manage',
  'purchasing.receive',
] as const satisfies readonly Permission[];

/**
 * Keys whose routes/screens are enforced from Sprint 5 (story §0). One new key, `pos.allow_unpaid` (O/M, E25); no
 * other grant changes. `reports.view` is enforced only for the session history and live expected cash this sprint.
 */
export const SPRINT5_ENFORCED_PERMISSIONS = [
  'pos.sell',
  'pos.discount',
  'pos.refund',
  'pos.allow_unpaid',
  'register.operate',
  'reports.view',
] as const satisfies readonly Permission[];

/**
 * Keys whose routes/screens are enforced from Sprint 6 (story Part A/B). No grant changes: `reports.view` now gates every
 * report and the dashboard Business row; `reports.export` (O/M) every CSV; `inventory.view_cost` the cost columns of
 * reports; `billing.manage` (Owner only) Settings → Billing and every billing write.
 */
export const SPRINT6_ENFORCED_PERMISSIONS = ['reports.view', 'reports.export', 'billing.manage'] as const satisfies readonly Permission[];

/**
 * Sprint 7 (story §0, G1): `data.import` (Owner, Manager) gates the customer + device and open-ticket imports, their
 * templates, dry runs, commit, resume and undo. Product import stays on `inventory.manage`.
 */
export const SPRINT7_ENFORCED_PERMISSIONS = ['data.import'] as const satisfies readonly Permission[];

const MANAGER: readonly Permission[] = PERMISSIONS.filter((p) => p !== 'billing.manage' && p !== 'shop.delete');

const FRONT_DESK: readonly Permission[] = [
  'timeclock.self',
  'tickets.view',
  'tickets.create',
  'tickets.edit',
  'tickets.cancel',
  'tickets.view_passcode',
  'customers.view',
  'customers.manage',
  'inventory.view',
  'inventory.use_parts',
  'purchasing.receive',
  'pos.sell',
  'register.operate',
];

const TECHNICIAN: readonly Permission[] = [
  'timeclock.self',
  'tickets.view',
  'tickets.edit',
  'tickets.view_passcode',
  'customers.view',
  'inventory.view',
  'inventory.use_parts',
];

/** OWNER always has every key, including keys added later. */
export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  OWNER: PERMISSIONS,
  MANAGER,
  FRONT_DESK,
  TECHNICIAN,
};

/** True when `role` grants `permission`. OWNER is treated as "all". A null role (no active shop) has nothing. */
export function hasPermission(role: Role | null | undefined, permission: Permission): boolean {
  if (!role) return false;
  if (role === 'OWNER') return true;
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** Alias used in the story text. */
export const can = hasPermission;

/** Permission list for `GET /api/me` (in `PERMISSIONS` order). */
export function permissionsFor(role: Role | null | undefined): Permission[] {
  return role ? PERMISSIONS.filter((p) => hasPermission(role, p)) : [];
}

/**
 * Roles an actor may invite, assign, change from/to, deactivate or reactivate (still requires `staff.manage`).
 * OWNER → all four; MANAGER → FRONT_DESK and TECHNICIAN; others → none.
 * A role change needs BOTH the target's current role and the new role to be in this list.
 * Self-changes are never allowed regardless (`CANNOT_CHANGE_SELF`).
 */
export function manageableRoles(actorRole: Role | null | undefined): Role[] {
  switch (actorRole) {
    case 'OWNER':
      return ['OWNER', 'MANAGER', 'FRONT_DESK', 'TECHNICIAN'];
    case 'MANAGER':
      return ['FRONT_DESK', 'TECHNICIAN'];
    default:
      return [];
  }
}

/** True when the actor may manage a member whose role is `targetRole` (and, for role changes, assign `newRole`). */
export function canManageRole(actorRole: Role | null | undefined, targetRole: Role, newRole?: Role): boolean {
  const roles = manageableRoles(actorRole);
  return roles.includes(targetRole) && (newRole === undefined || roles.includes(newRole));
}

/**
 * D5: who may create/edit/delete a time entry belonging to `entryOwnerRole`.
 * OWNER: anyone's, including own. MANAGER: Front desk, Technician and other Managers, never own and never an Owner's.
 */
export function canEditTimeEntry(
  actorRole: Role | null | undefined,
  entryOwnerRole: Role,
  isOwnEntry: boolean,
): boolean {
  if (!hasPermission(actorRole, 'timesheet.edit')) return false;
  if (actorRole === 'OWNER') return true;
  return !isOwnEntry && entryOwnerRole !== 'OWNER';
}
