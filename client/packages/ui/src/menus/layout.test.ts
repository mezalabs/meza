import { describe, expect, it } from 'vitest';
import { arrange, copyIdEntry } from './layout.ts';
import type { MenuEntry, MenuRow } from './types.ts';

const act = (id: string, group: MenuEntry['group']): MenuEntry => ({
  kind: 'action',
  id,
  label: id,
  group,
});
const shape = (rows: MenuRow[]) =>
  rows.map((r) => (r.type === 'separator' ? '—' : r.entry.id));

describe('arrange', () => {
  it('orders by group, keeps builder order inside one, and separates groups', () => {
    const rows = arrange([
      act('ban', 'danger'),
      act('profile', 'primary'),
      act('copy', 'copy'),
      act('message', 'primary'),
      act('kick', 'danger'),
    ]);
    expect(shape(rows)).toEqual([
      'profile',
      'message',
      '—',
      'copy',
      '—',
      'ban',
      'kick',
    ]);
  });

  it('marks everything in the danger group red', () => {
    const rows = arrange([act('leave', 'danger')]);
    expect(rows[0]).toMatchObject({ entry: { danger: true } });
  });

  it('drops submenus left with nothing in them', () => {
    const rows = arrange([
      act('profile', 'primary'),
      {
        kind: 'submenu',
        id: 'roles',
        label: 'Roles',
        group: 'manage',
        entries: [],
      },
    ]);
    expect(shape(rows)).toEqual(['profile']);
  });

  it('cleans submenus, whose rows are arranged when shown', () => {
    const [row] = arrange([
      {
        kind: 'submenu',
        id: 'more',
        label: 'More',
        group: 'manage',
        entries: [
          act('b', 'danger'),
          {
            kind: 'submenu',
            id: 'empty',
            label: 'E',
            group: 'manage',
            entries: [],
          },
          act('a', 'primary'),
        ],
      },
    ]);
    if (row.type !== 'entry' || row.entry.kind !== 'submenu') throw new Error();
    expect(shape(arrange(row.entry.entries))).toEqual(['a', '—', 'b']);
    expect(row.entry.entries).toContainEqual(
      expect.objectContaining({ id: 'b', danger: true }),
    );
  });

  it('shows nothing for nothing', () => {
    expect(arrange([])).toEqual([]);
  });
});

describe('copyIdEntry', () => {
  it('appears only in developer mode', () => {
    expect(copyIdEntry(false)).toEqual([]);
    expect(copyIdEntry(true, 'Copy User ID')).toEqual([
      { kind: 'action', id: 'copy-id', label: 'Copy User ID', group: 'copy' },
    ]);
  });
});
