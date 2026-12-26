import type { Permission } from '@repairos/contracts';

/*
 * Keyboard shortcuts list (spec sprint7 §5.5): one registry per area, read by the Shortcuts dialog. Rows needing a
 * permission are left out for users without it.
 */

export interface ShortcutRow {
  keys: string;
  action: string;
  permission?: Permission;
}

export const SHORTCUT_AREAS: { title: string; rows: ShortcutRow[] }[] = [
  {
    title: 'Anywhere',
    rows: [
      { keys: '/', action: 'Search' },
      { keys: 'mod+k', action: 'Search' },
      { keys: 'n', action: 'New ticket', permission: 'tickets.create' },
      { keys: '?', action: 'Show keyboard shortcuts' },
      { keys: 'escape', action: 'Close a dialog or panel' },
    ],
  },
  {
    title: 'Ticket',
    rows: [
      { keys: 's', action: 'Change status', permission: 'tickets.edit' },
      { keys: 'a', action: 'Assign', permission: 'tickets.edit' },
      { keys: 'm', action: 'Write a message or note', permission: 'tickets.edit' },
      { keys: 'u', action: 'Add photos', permission: 'tickets.edit' },
      { keys: 'p', action: 'Print', permission: 'tickets.view' },
    ],
  },
  {
    title: 'Check-in',
    rows: [
      { keys: '/', action: 'Customer search', permission: 'tickets.create' },
      { keys: 'enter', action: 'Choose and go on', permission: 'tickets.create' },
      { keys: 'mod+enter', action: 'Create ticket', permission: 'tickets.create' },
    ],
  },
  {
    title: 'Point of sale',
    rows: [
      { keys: '/', action: 'Search products', permission: 'pos.sell' },
      { keys: 'c', action: 'Choose customer', permission: 'pos.sell' },
      { keys: 'l', action: 'Custom line', permission: 'pos.sell' },
      { keys: 'd', action: 'Discount', permission: 'pos.discount' },
      { keys: 'mod+enter', action: 'Take payment', permission: 'pos.sell' },
    ],
  },
  {
    title: 'Reports',
    rows: [
      { keys: 'f', action: 'Filters', permission: 'reports.view' },
      { keys: 'e', action: 'Export CSV', permission: 'reports.export' },
      { keys: 'p', action: 'Print', permission: 'reports.view' },
    ],
  },
];

export function shortcutAreasFor(permissions: readonly Permission[]) {
  return SHORTCUT_AREAS.map((a) => ({ ...a, rows: a.rows.filter((r) => !r.permission || permissions.includes(r.permission)) })).filter((a) => a.rows.length);
}
