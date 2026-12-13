import { copyText as writeClipboard } from '../utils/clipboard.ts';
import { MENU_GROUPS, type MenuEntry, type MenuRow } from './types.ts';

const RANK = new Map(MENU_GROUPS.map((g, i) => [g, i]));

/**
 * Orders entries by group (keeping builder order within a group), drops
 * empty submenus, marks the danger group red, and puts a separator wherever
 * the group changes. The same rows feed every surface.
 */
export function arrange(entries: readonly MenuEntry[]): MenuRow[] {
  const kept = entries
    .map((e, i) => ({ e: normalise(e), i }))
    .filter(({ e }) => e !== null) as { e: MenuEntry; i: number }[];
  kept.sort(
    (a, b) =>
      (RANK.get(a.e.group) ?? 0) - (RANK.get(b.e.group) ?? 0) || a.i - b.i,
  );
  const rows: MenuRow[] = [];
  let prev: string | undefined;
  for (const { e } of kept) {
    if (prev !== undefined && e.group !== prev) {
      rows.push({ type: 'separator', key: `sep-${e.id}` });
    }
    rows.push({ type: 'entry', entry: e });
    prev = e.group;
  }
  return rows;
}

function normalise(e: MenuEntry): MenuEntry | null {
  if (e.kind === 'submenu') {
    const entries = e.entries
      .map(normalise)
      .filter((x): x is MenuEntry => x !== null);
    return entries.length > 0 ? { ...e, entries } : null;
  }
  if (e.kind === 'action' && e.group === 'danger' && !e.danger) {
    return { ...e, danger: true };
  }
  return e;
}

/** Copy ID, shown only with developer mode on. */
export function copyIdEntry(devMode: boolean, label = 'Copy ID'): MenuEntry[] {
  return devMode
    ? [{ kind: 'action', id: 'copy-id', label, group: 'copy' }]
    : [];
}

/** Copy an entry's value to the clipboard; a menu has nowhere to show a failure. */
export function copyText(text: string): void {
  void writeClipboard(text);
}
