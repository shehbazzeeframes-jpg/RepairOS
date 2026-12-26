import type { Permission } from '@repairos/contracts';

export interface SettingsNavItem {
  href: string;
  label: string;
  /** Permission needed to see the page at all. */
  permission: Permission;
  /** Also shown with any of these (Price list: services or parts managers). */
  orPermissions?: readonly Permission[];
}

/** Settings → secondary nav, in display order. */
export const SETTINGS_NAV: readonly SettingsNavItem[] = [
  { href: '/settings/general', label: 'General', permission: 'settings.view' },
  { href: '/settings/tax', label: 'Tax', permission: 'settings.view' },
  { href: '/settings/hours', label: 'Business hours', permission: 'settings.view' },
  { href: '/settings/statuses', label: 'Ticket statuses', permission: 'statuses.manage' },
  { href: '/settings/tickets', label: 'Tickets', permission: 'settings.view' },
  {
    href: '/settings/price-list',
    label: 'Price list',
    permission: 'pricelist.manage',
    orPermissions: ['inventory.manage'],
  },
  { href: '/settings/inventory', label: 'Inventory', permission: 'settings.view' },
  { href: '/settings/sales', label: 'Sales & registers', permission: 'settings.view' },
  { href: '/settings/printing', label: 'Receipts & printing', permission: 'settings.view' },
  { href: '/settings/notifications', label: 'Notifications', permission: 'notifications.manage' },
  { href: '/settings/staff', label: 'Staff', permission: 'staff.view' },
  { href: '/settings/imports', label: 'Imports', permission: 'data.import' },
  // Sprint 6 §1.1: owners get the full page, managers the status-only page.
  { href: '/settings/billing', label: 'Billing', permission: 'billing.manage', orPermissions: ['settings.view'] },
  { href: '/settings/timesheets', label: 'Timesheets', permission: 'timesheet.view' },
  { href: '/settings/audit', label: 'Audit log', permission: 'audit.view' },
];

/** `me.permissions` check. The UI never derives access from the role. */
export function can(permissions: readonly Permission[], permission: Permission): boolean {
  return permissions.includes(permission);
}

export function visibleSettingsNav(permissions: readonly Permission[]): SettingsNavItem[] {
  return SETTINGS_NAV.filter(
    (item) =>
      can(permissions, item.permission) ||
      (item.orPermissions ?? []).some((p) => can(permissions, p)),
  );
}

/** Where `/settings` should land, or null when no settings page is visible. */
export function settingsHome(permissions: readonly Permission[]): string | null {
  return visibleSettingsNav(permissions)[0]?.href ?? null;
}

/** The settings item that owns a pathname. */
export function settingsItemFor(pathname: string): SettingsNavItem | undefined {
  return SETTINGS_NAV.find((i) => pathname === i.href || pathname.startsWith(`${i.href}/`));
}

/** Main side-nav hrefs to hide for these permissions (Settings needs at least one settings page). */
export function hiddenMainNav(permissions: readonly Permission[]): Set<string> {
  const hidden = new Set<string>();
  if (visibleSettingsNav(permissions).length === 0) hidden.add('/settings');
  if (!can(permissions, 'inventory.view') && !can(permissions, 'purchasing.receive')) hidden.add('/inventory');
  if (!can(permissions, 'pos.sell') && !can(permissions, 'register.operate')) hidden.add('/sales');
  if (!can(permissions, 'reports.view')) hidden.add('/reports');
  return hidden;
}
