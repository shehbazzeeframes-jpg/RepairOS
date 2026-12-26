import { permissionsFor } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import {
  can,
  hiddenMainNav,
  settingsHome,
  settingsItemFor,
  visibleSettingsNav,
} from './permissions';

const labels = (perms: ReturnType<typeof permissionsFor>) =>
  visibleSettingsNav(perms).map((i) => i.label);

describe('settings nav by permission', () => {
  it('shows every settings page to owners and managers', () => {
    const all = [
      'General',
      'Tax',
      'Business hours',
      'Ticket statuses',
      'Tickets',
      'Price list',
      'Inventory',
      'Sales & registers',
      'Receipts & printing',
      'Notifications',
      'Staff',
      // Sprint 7: customer and open-repair import history (data.import).
      'Imports',
      // Sprint 6: owners (billing.manage) and managers (settings.view, status-only page).
      'Billing',
      'Timesheets',
      'Audit log',
    ];
    expect(labels(permissionsFor('OWNER'))).toEqual(all);
    expect(labels(permissionsFor('MANAGER'))).toEqual(all);
  });

  it('shows Price list to a parts manager without pricelist.manage (Sprint 3)', () => {
    expect(labels(['inventory.manage'])).toEqual(['Price list']);
    expect(labels(['pricelist.manage'])).toEqual(['Price list']);
  });

  it('hides settings from front desk and technicians', () => {
    expect(labels(permissionsFor('FRONT_DESK'))).toEqual([]);
    expect(labels(permissionsFor('TECHNICIAN'))).toEqual([]);
    expect(settingsHome(permissionsFor('TECHNICIAN'))).toBeNull();
    expect(hiddenMainNav(permissionsFor('FRONT_DESK')).has('/settings')).toBe(true);
    expect(hiddenMainNav(permissionsFor('OWNER')).has('/settings')).toBe(false);
    expect(hiddenMainNav(permissionsFor('TECHNICIAN')).has('/sales')).toBe(true);
    expect(hiddenMainNav(permissionsFor('FRONT_DESK')).has('/sales')).toBe(false);
    expect(hiddenMainNav(permissionsFor('FRONT_DESK')).has('/inventory')).toBe(false);
    expect(hiddenMainNav([]).has('/inventory')).toBe(true);
  });

  it('shows only the pages a partial permission set allows', () => {
    expect(labels(['staff.view', 'audit.view'])).toEqual(['Staff', 'Audit log']);
    expect(settingsHome(['audit.view'])).toBe('/settings/audit');
  });

  it('reads permissions, not roles', () => {
    expect(can(['timeclock.self'], 'timeclock.self')).toBe(true);
    expect(can([], 'timeclock.self')).toBe(false);
  });

  it('maps a pathname to its settings item', () => {
    expect(settingsItemFor('/settings/staff')?.label).toBe('Staff');
    expect(settingsItemFor('/settings/audit/x')?.label).toBe('Audit log');
    expect(settingsItemFor('/settings')).toBeUndefined();
  });
});
