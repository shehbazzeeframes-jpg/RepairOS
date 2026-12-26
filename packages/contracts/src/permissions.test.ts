import { describe, expect, it } from 'vitest';
import {
  PERMISSIONS,
  ROLE_PERMISSIONS,
  Role,
  SPRINT1_ENFORCED_PERMISSIONS,
  SPRINT2_ENFORCED_PERMISSIONS,
  SPRINT3_ENFORCED_PERMISSIONS,
  SPRINT4_ENFORCED_PERMISSIONS,
  SPRINT5_ENFORCED_PERMISSIONS,
  SPRINT6_ENFORCED_PERMISSIONS,
  SPRINT7_ENFORCED_PERMISSIONS,
  canEditTimeEntry,
  canManageRole,
  hasPermission,
  manageableRoles,
  permissionsFor,
} from './index';

describe('permission matrix', () => {
  it('has the 38 keys from the stories (Sprint 4 R1 added purchasing.receive, Sprint 5 pos.allow_unpaid), no duplicates', () => {
    expect(PERMISSIONS).toHaveLength(38);
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
  });

  it('matches the reviewed snapshot (any change must be a deliberate diff)', () => {
    expect(ROLE_PERMISSIONS).toMatchSnapshot();
  });

  it('OWNER has every key', () => {
    for (const p of PERMISSIONS) expect(hasPermission('OWNER', p)).toBe(true);
    expect(permissionsFor('OWNER')).toEqual([...PERMISSIONS]);
    expect([...ROLE_PERMISSIONS.OWNER]).toEqual([...PERMISSIONS]);
  });

  it('MANAGER has everything except billing and shop deletion', () => {
    expect(PERMISSIONS.filter((p) => !hasPermission('MANAGER', p))).toEqual(['billing.manage', 'shop.delete']);
  });

  it('only Owner and Manager see or change settings, tax, staff, timesheets and audit', () => {
    const managerial = SPRINT1_ENFORCED_PERMISSIONS.filter((p) => p !== 'timeclock.self');
    for (const p of managerial) {
      expect(hasPermission('FRONT_DESK', p), p).toBe(false);
      expect(hasPermission('TECHNICIAN', p), p).toBe(false);
      expect(hasPermission('MANAGER', p), p).toBe(true);
    }
  });

  it('everyone can clock themselves in', () => {
    for (const r of Role.options) expect(hasPermission(r, 'timeclock.self')).toBe(true);
  });

  it('D3: Front desk sells but cannot discount or refund', () => {
    expect(hasPermission('FRONT_DESK', 'pos.sell')).toBe(true);
    expect(hasPermission('FRONT_DESK', 'register.operate')).toBe(true);
    expect(hasPermission('FRONT_DESK', 'pos.discount')).toBe(false);
    expect(hasPermission('FRONT_DESK', 'pos.refund')).toBe(false);
  });

  it('D3: Technicians cannot sell or create/cancel tickets', () => {
    for (const p of ['pos.sell', 'pos.discount', 'pos.refund', 'register.operate', 'tickets.create', 'tickets.cancel'] as const) {
      expect(hasPermission('TECHNICIAN', p), p).toBe(false);
    }
    expect(hasPermission('TECHNICIAN', 'tickets.edit')).toBe(true);
    expect(hasPermission('TECHNICIAN', 'inventory.use_parts')).toBe(true);
  });

  it('nobody but Owner/Manager sees cost price', () => {
    expect(hasPermission('FRONT_DESK', 'inventory.view_cost')).toBe(false);
    expect(hasPermission('TECHNICIAN', 'inventory.view_cost')).toBe(false);
  });

  it('no role means no permissions', () => {
    expect(hasPermission(null, 'timeclock.self')).toBe(false);
    expect(permissionsFor(null)).toEqual([]);
  });

  it('Sprint 1 enforces the 10 keys marked S1 in the story', () => {
    expect(SPRINT1_ENFORCED_PERMISSIONS).toHaveLength(10);
  });

  it('Sprint 2 enforces the 10 keys of story §0 with the grants in its table (no new keys)', () => {
    expect(SPRINT2_ENFORCED_PERMISSIONS).toHaveLength(10);
    const grants = (r: 'OWNER' | 'MANAGER' | 'FRONT_DESK' | 'TECHNICIAN') =>
      SPRINT2_ENFORCED_PERMISSIONS.filter((p) => hasPermission(r, p));
    expect(grants('OWNER')).toEqual([...SPRINT2_ENFORCED_PERMISSIONS]);
    expect(grants('MANAGER')).toEqual([...SPRINT2_ENFORCED_PERMISSIONS]);
    expect(grants('FRONT_DESK')).toEqual([
      'tickets.view', 'tickets.create', 'tickets.edit', 'tickets.cancel', 'tickets.view_passcode', 'customers.view', 'customers.manage',
    ]);
    expect(grants('TECHNICIAN')).toEqual(['tickets.view', 'tickets.edit', 'tickets.view_passcode', 'customers.view']);
  });
});

describe('Sprint 3 permissions (story §0, B1–B3)', () => {
  const grants = (r: 'OWNER' | 'MANAGER' | 'FRONT_DESK' | 'TECHNICIAN') => SPRINT3_ENFORCED_PERMISSIONS.filter((p) => hasPermission(r, p));
  it('enforces 6 existing keys with the grants in the story table', () => {
    expect(SPRINT3_ENFORCED_PERMISSIONS).toHaveLength(6);
    expect(grants('OWNER')).toEqual([...SPRINT3_ENFORCED_PERMISSIONS]);
    expect(grants('MANAGER')).toEqual([...SPRINT3_ENFORCED_PERMISSIONS]);
    expect(grants('FRONT_DESK')).toEqual(['inventory.view']);
    expect(grants('TECHNICIAN')).toEqual(['inventory.view']);
  });
  it('FD/T price from the list but cannot discount, override or edit the list (B2, B3)', () => {
    for (const r of ['FRONT_DESK', 'TECHNICIAN'] as const) {
      expect(hasPermission(r, 'tickets.edit')).toBe(true);
      expect(hasPermission(r, 'pos.discount')).toBe(false);
      expect(hasPermission(r, 'pricelist.manage')).toBe(false);
      expect(hasPermission(r, 'notifications.manage')).toBe(false);
    }
  });
  it('Technicians cannot capture intake/pickup signatures or reset public links', () => {
    expect(hasPermission('TECHNICIAN', 'tickets.create')).toBe(false);
    expect(hasPermission('TECHNICIAN', 'tickets.cancel')).toBe(false);
    expect(hasPermission('TECHNICIAN', 'customers.manage')).toBe(false);
    expect(hasPermission('FRONT_DESK', 'customers.manage')).toBe(true);
  });
});

describe('Sprint 4 permissions (story §0, R1)', () => {
  const grants = (r: 'OWNER' | 'MANAGER' | 'FRONT_DESK' | 'TECHNICIAN') => SPRINT4_ENFORCED_PERMISSIONS.filter((p) => hasPermission(r, p));
  it('enforces 4 keys with the grants in the story table', () => {
    expect(SPRINT4_ENFORCED_PERMISSIONS).toHaveLength(4);
    expect(grants('OWNER')).toEqual([...SPRINT4_ENFORCED_PERMISSIONS]);
    expect(grants('MANAGER')).toEqual([...SPRINT4_ENFORCED_PERMISSIONS]);
    expect(grants('FRONT_DESK')).toEqual(['inventory.use_parts', 'purchasing.receive']);
    expect(grants('TECHNICIAN')).toEqual(['inventory.use_parts']);
  });
  it('R1: front desk receives deliveries but never sees cost, adjusts stock or manages POs', () => {
    expect(hasPermission('FRONT_DESK', 'purchasing.receive')).toBe(true);
    expect(hasPermission('TECHNICIAN', 'purchasing.receive')).toBe(false);
    for (const p of ['inventory.view_cost', 'inventory.adjust', 'inventory.manage', 'purchasing.manage'] as const) {
      expect(hasPermission('FRONT_DESK', p), p).toBe(false);
      expect(hasPermission('TECHNICIAN', p), p).toBe(false);
    }
  });
  it('data.import is Owner/Manager only (Sprint 7 customer and ticket imports); product CSV uses inventory.manage', () => {
    expect(hasPermission('FRONT_DESK', 'data.import')).toBe(false);
    expect(hasPermission('MANAGER', 'data.import')).toBe(true);
  });
});

describe('Sprint 5 permissions (story §0, E25)', () => {
  const grants = (r: 'OWNER' | 'MANAGER' | 'FRONT_DESK' | 'TECHNICIAN') => SPRINT5_ENFORCED_PERMISSIONS.filter((p) => hasPermission(r, p));
  it('enforces 6 keys with the grants in the story table; pos.allow_unpaid sits after pos.refund', () => {
    expect(SPRINT5_ENFORCED_PERMISSIONS).toHaveLength(6);
    expect(PERMISSIONS.indexOf('pos.allow_unpaid')).toBe(PERMISSIONS.indexOf('pos.refund') + 1);
    expect(grants('OWNER')).toEqual([...SPRINT5_ENFORCED_PERMISSIONS]);
    expect(grants('MANAGER')).toEqual([...SPRINT5_ENFORCED_PERMISSIONS]);
    expect(grants('FRONT_DESK')).toEqual(['pos.sell', 'register.operate']);
    expect(grants('TECHNICIAN')).toEqual([]);
  });
  it('front desk cannot leave money owed, refund or see expected cash; technicians handle no money', () => {
    for (const p of ['pos.allow_unpaid', 'pos.refund', 'pos.discount', 'reports.view'] as const) expect(hasPermission('FRONT_DESK', p), p).toBe(false);
    for (const p of SPRINT5_ENFORCED_PERMISSIONS) expect(hasPermission('TECHNICIAN', p), p).toBe(false);
  });
});

describe('manageableRoles', () => {
  it('Owner → all, Manager → FD and T, others → none', () => {
    expect(manageableRoles('OWNER')).toEqual(['OWNER', 'MANAGER', 'FRONT_DESK', 'TECHNICIAN']);
    expect(manageableRoles('MANAGER')).toEqual(['FRONT_DESK', 'TECHNICIAN']);
    expect(manageableRoles('FRONT_DESK')).toEqual([]);
    expect(manageableRoles('TECHNICIAN')).toEqual([]);
    expect(manageableRoles(null)).toEqual([]);
  });

  it('D3: only an Owner changes a Manager role, in either direction', () => {
    expect(canManageRole('MANAGER', 'MANAGER', 'TECHNICIAN')).toBe(false);
    expect(canManageRole('MANAGER', 'TECHNICIAN', 'MANAGER')).toBe(false);
    expect(canManageRole('MANAGER', 'TECHNICIAN', 'FRONT_DESK')).toBe(true);
    expect(canManageRole('MANAGER', 'OWNER')).toBe(false);
    expect(canManageRole('OWNER', 'MANAGER', 'OWNER')).toBe(true);
    expect(canManageRole('FRONT_DESK', 'TECHNICIAN')).toBe(false);
  });
});

describe('canEditTimeEntry (D5)', () => {
  it('Owner edits anyone, including own entries', () => {
    expect(canEditTimeEntry('OWNER', 'OWNER', true)).toBe(true);
    expect(canEditTimeEntry('OWNER', 'MANAGER', false)).toBe(true);
  });
  it('Manager edits FD, T and other Managers, not own and not an Owner', () => {
    expect(canEditTimeEntry('MANAGER', 'TECHNICIAN', false)).toBe(true);
    expect(canEditTimeEntry('MANAGER', 'MANAGER', false)).toBe(true);
    expect(canEditTimeEntry('MANAGER', 'MANAGER', true)).toBe(false);
    expect(canEditTimeEntry('MANAGER', 'OWNER', false)).toBe(false);
  });
  it('Front desk and Technicians edit nothing', () => {
    expect(canEditTimeEntry('FRONT_DESK', 'TECHNICIAN', false)).toBe(false);
    expect(canEditTimeEntry('TECHNICIAN', 'TECHNICIAN', true)).toBe(false);
  });
});

describe('Sprint 6 enforced permissions', () => {
  it('reports for Owner and Manager, billing for the Owner only; no grant changes', () => {
    expect([...SPRINT6_ENFORCED_PERMISSIONS]).toEqual(['reports.view', 'reports.export', 'billing.manage']);
    expect(SPRINT6_ENFORCED_PERMISSIONS.filter((p) => hasPermission('OWNER', p))).toEqual([...SPRINT6_ENFORCED_PERMISSIONS]);
    expect(SPRINT6_ENFORCED_PERMISSIONS.filter((p) => hasPermission('MANAGER', p))).toEqual(['reports.view', 'reports.export']);
    for (const r of ['FRONT_DESK', 'TECHNICIAN'] as const) {
      for (const p of SPRINT6_ENFORCED_PERMISSIONS) expect(hasPermission(r, p), `${r} ${p}`).toBe(false);
    }
  });
});

describe('Sprint 7 permissions (story §0, G1)', () => {
  it('enforces data.import for Owner and Manager only', () => {
    expect([...SPRINT7_ENFORCED_PERMISSIONS]).toEqual(['data.import']);
    expect(hasPermission('OWNER', 'data.import')).toBe(true);
    expect(hasPermission('MANAGER', 'data.import')).toBe(true);
    expect(hasPermission('FRONT_DESK', 'data.import')).toBe(false);
    expect(hasPermission('TECHNICIAN', 'data.import')).toBe(false);
  });
});
