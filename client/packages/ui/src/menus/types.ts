/**
 * A menu is data: each object type's builder returns MenuEntry[] from plain
 * facts (who is looking, at what, with which permissions), and one renderer
 * shows it as a right-click menu, a "⋯" dropdown or a touch sheet. Builders
 * hold no React state and call nothing, so their choices are unit tested.
 */

/**
 * Groups, in the order every menu shows them, with a separator between
 * groups. Danger is always last and always red.
 */
export const MENU_GROUPS = [
  'primary',
  'context',
  'personal',
  'manage',
  'copy',
  'danger',
] as const;
export type MenuGroup = (typeof MENU_GROUPS)[number];

/** Where a menu is shown. */
export type MenuSurface = 'context' | 'dropdown' | 'sheet';

interface EntryBase {
  /** Unique within its menu; the renderer hands it back on select. */
  id: string;
  group: MenuGroup;
}

export interface ActionEntry extends EntryBase {
  kind: 'action';
  label: string;
  /** A second, quieter line, such as how long a mute lasts. */
  hint?: string;
  /** Red. Implied by the danger group. */
  danger?: boolean;
  /**
   * Shown but not selectable, with the reason as its hint. Only for state
   * inside a list (a role above yours); a missing permission hides the item.
   */
  disabledReason?: string;
}

export interface SubmenuEntry extends EntryBase {
  kind: 'submenu';
  label: string;
  /** Shown at the trigger's end, such as the current level. */
  hint?: string;
  /** Groups inside a submenu separate the same way. */
  entries: MenuEntry[];
}

export interface CheckEntry extends EntryBase {
  kind: 'check';
  label: string;
  checked: boolean;
  /** A colour swatch before the label, as for a role. */
  color?: string;
  disabledReason?: string;
}

/**
 * Something the builder can't describe as data, such as a volume slider. The
 * menu's body renders it from its id, for whichever surface is showing.
 */
export interface CustomEntry extends EntryBase {
  kind: 'custom';
}

export type MenuEntry = ActionEntry | SubmenuEntry | CheckEntry | CustomEntry;

export type MenuRow =
  | { type: 'separator'; key: string }
  | { type: 'entry'; entry: MenuEntry };
