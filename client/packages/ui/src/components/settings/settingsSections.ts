import { hasAnyPermission, hasPermission, Permissions } from '@meza/core';

/** One page in a settings nav. */
export interface SettingsSectionDef<Id extends string = string> {
  id: Id;
  label: string;
  /** Heading the item is listed under. Consecutive items share a heading. */
  group?: string;
  /** Extra words search matches, for settings that live on this page. */
  keywords?: readonly string[];
  /**
   * Permission bits that unlock the page: any one of them is enough. Owners
   * and administrators see every page. Omit for pages anyone can open.
   */
  requires?: bigint;
  /** Permission bits that must all be held (checked after `requires`). */
  requiresAll?: bigint;
  /** Only for text channels (channel settings). */
  textOnly?: boolean;
  /** Only for the server's owner (Transfer ownership, Delete server). */
  ownerOnly?: boolean;
  /** Rendered in the danger color, below a divider. */
  danger?: boolean;
  /** Not listed on touch devices (keyboard shortcuts). */
  desktopOnly?: boolean;
  /** Left out of the nav: opened from elsewhere, or found by search. */
  unlisted?: boolean;
}

export interface SectionAccess {
  permissions: bigint;
  isOwner: boolean;
  isMobile?: boolean;
  /** For channel settings: hides text-only pages on voice channels. */
  isTextChannel?: boolean;
}

/** The pages a caller can open. Presentation only: the server still checks. */
export function visibleSections<T extends SettingsSectionDef>(
  sections: readonly T[],
  access: SectionAccess,
): T[] {
  return sections.filter((s) => {
    if (s.desktopOnly && access.isMobile) return false;
    if (s.ownerOnly) return access.isOwner;
    if (s.textOnly && access.isTextChannel === false) return false;
    if (access.isOwner) return true;
    if (
      s.requires !== undefined &&
      !hasAnyPermission(access.permissions, s.requires)
    )
      return false;
    if (
      s.requiresAll !== undefined &&
      !hasPermission(access.permissions, s.requiresAll)
    )
      return false;
    return true;
  });
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Pages whose label, group or keywords contain every word of the query.
 * An empty query returns every page the nav lists.
 */
export function filterSections<T extends SettingsSectionDef>(
  sections: readonly T[],
  query: string,
): T[] {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return sections.filter((s) => !s.unlisted);
  return sections.filter((s) => {
    const haystack = normalize(
      [s.label, s.group ?? '', ...(s.keywords ?? [])].join(' '),
    );
    return words.every((w) => haystack.includes(w));
  });
}

export interface SectionGroup<T> {
  group: string | undefined;
  items: T[];
}

/** Split into runs of consecutive items with the same group, keeping order. */
export function groupSections<T extends SettingsSectionDef>(
  sections: readonly T[],
): SectionGroup<T>[] {
  const out: SectionGroup<T>[] = [];
  for (const s of sections) {
    const last = out[out.length - 1];
    if (last && last.group === s.group) last.items.push(s);
    else out.push({ group: s.group, items: [s] });
  }
  return out;
}

/** The section to show: the requested one if visible, else the first. */
export function resolveSection<T extends SettingsSectionDef>(
  sections: readonly T[],
  requested: string | null | undefined,
): T | undefined {
  return sections.find((s) => s.id === requested) ?? sections[0];
}

// ── Section lists ──

export const USER_SECTIONS = [
  {
    id: 'profile',
    label: 'Profile',
    group: 'Account',
    keywords: [
      'display name',
      'avatar',
      'picture',
      'banner',
      'bio',
      'about me',
      'pronouns',
      'colors',
      'colours',
      'links',
      'connections',
    ],
  },
  {
    id: 'account',
    label: 'My Account',
    group: 'Account',
    keywords: ['username', 'email', 'password'],
  },
  {
    id: 'security',
    label: 'Password & Recovery',
    group: 'Account',
    keywords: [
      'password',
      'recovery phrase',
      'security',
      'keys',
      'e2ee',
      'encryption',
    ],
  },
  {
    id: 'privacy',
    label: 'Privacy & Safety',
    group: 'Account',
    keywords: ['direct messages', 'dm', 'friend requests', 'block', 'blocked'],
  },
  {
    id: 'devices',
    label: 'Devices',
    group: 'Account',
    keywords: ['sessions', 'sign out', 'log out', 'logged in'],
  },
  {
    id: 'appearance',
    label: 'Appearance',
    group: 'App',
    keywords: ['layout', 'simple mode', 'emoji size', 'panes', 'split'],
  },
  {
    id: 'notifications',
    label: 'Notifications',
    group: 'App',
    keywords: ['sounds', 'badge', 'volume', 'mentions', 'unread'],
  },
  {
    id: 'voice',
    label: 'Voice & Audio',
    group: 'App',
    keywords: [
      'microphone',
      'mic',
      'speaker',
      'headphones',
      'noise',
      'echo',
      'input',
      'output',
      'test',
    ],
  },
  {
    id: 'streaming',
    label: 'Screen Share',
    group: 'App',
    keywords: ['streaming', 'quality', 'resolution', 'fps', 'go live'],
  },
  {
    id: 'keybinds',
    label: 'Keyboard Shortcuts',
    group: 'App',
    keywords: ['keybinds', 'hotkeys', 'push to talk', 'shortcuts'],
    desktopOnly: true,
  },
  {
    id: 'advanced',
    label: 'Advanced',
    group: 'App',
    keywords: ['developer mode', 'copy id', 'debug'],
  },
  {
    id: 'emojis',
    label: 'My Emojis',
    group: 'Your content',
    keywords: ['custom emoji', 'upload'],
  },
  {
    id: 'soundboard',
    label: 'My Sounds',
    group: 'Your content',
    keywords: ['soundboard', 'upload', 'audio clips'],
  },
  {
    id: 'delete-account',
    label: 'Delete Account',
    keywords: ['remove account', 'close account', 'erase', 'data'],
    danger: true,
  },
  {
    id: 'about',
    label: 'About',
    keywords: [
      'version',
      'check for updates',
      'release notes',
      'changelog',
      'source code',
      'report a bug',
      'license',
    ],
    unlisted: true,
  },
] as const satisfies readonly SettingsSectionDef[];

export type UserSectionId = (typeof USER_SECTIONS)[number]['id'];

export const SERVER_SECTIONS = [
  {
    id: 'overview',
    label: 'Overview',
    group: 'Server',
    keywords: ['name', 'icon', 'banner'],
    requires: Permissions.MANAGE_SERVER,
  },
  {
    id: 'onboarding',
    label: 'Onboarding',
    group: 'Server',
    keywords: ['welcome', 'rules', 'new members'],
    requires: Permissions.MANAGE_SERVER,
  },
  {
    id: 'system-messages',
    label: 'System Messages',
    group: 'Server',
    keywords: ['join', 'leave', 'welcome channel', 'mod log'],
    requires: Permissions.MANAGE_SERVER,
  },
  {
    id: 'privacy',
    label: 'Channel Defaults',
    group: 'Server',
    keywords: ['private', 'encrypted', 'privacy', 'new channels'],
    requires: Permissions.MANAGE_SERVER,
  },
  {
    id: 'members',
    label: 'Members',
    group: 'People',
    keywords: ['kick', 'ban', 'timeout', 'assign roles'],
    requires:
      Permissions.KICK_MEMBERS |
      Permissions.BAN_MEMBERS |
      Permissions.TIMEOUT_MEMBERS |
      Permissions.MANAGE_ROLES,
  },
  {
    id: 'roles',
    label: 'Roles',
    group: 'People',
    keywords: ['permissions', 'admin', 'moderator', 'color'],
    requires: Permissions.MANAGE_ROLES,
  },
  {
    id: 'invites',
    label: 'Invites',
    group: 'People',
    keywords: ['links', 'revoke', 'invite codes'],
    requires: Permissions.MANAGE_SERVER | Permissions.CREATE_INVITE,
  },
  {
    id: 'reports',
    label: 'Reports',
    group: 'Moderation',
    keywords: ['flagged', 'abuse', 'report queue'],
    requires: Permissions.MANAGE_REPORTS,
  },
  {
    id: 'bans',
    label: 'Bans',
    group: 'Moderation',
    keywords: ['unban', 'banned'],
    requires: Permissions.BAN_MEMBERS,
  },
  {
    id: 'audit-log',
    label: 'Audit Log',
    group: 'Moderation',
    keywords: ['history', 'moderators', 'who changed', 'actions'],
    requires: Permissions.VIEW_AUDIT_LOG,
  },
  {
    id: 'emojis',
    label: 'Emojis',
    group: 'Content',
    keywords: ['custom emoji', 'upload'],
    requires: Permissions.MANAGE_EMOJIS,
  },
  {
    id: 'soundboard',
    label: 'Soundboard',
    group: 'Content',
    keywords: ['sounds', 'upload'],
    requires: Permissions.MANAGE_SOUNDBOARD,
  },
  // Everyone sees Leave: an owner is told there to transfer or delete first.
  {
    id: 'leave',
    label: 'Leave Server',
    danger: true,
  },
  {
    id: 'transfer',
    label: 'Transfer Ownership',
    keywords: ['owner', 'hand over', 'give'],
    ownerOnly: true,
    danger: true,
  },
  {
    id: 'delete',
    label: 'Delete Server',
    keywords: ['remove', 'destroy'],
    ownerOnly: true,
    danger: true,
  },
] as const satisfies readonly SettingsSectionDef[];

export type ServerSectionId = (typeof SERVER_SECTIONS)[number]['id'];

export const CHANNEL_SECTIONS = [
  {
    id: 'overview',
    label: 'Overview',
    requires: Permissions.MANAGE_CHANNELS,
  },
  // Anyone who can see the channel can set their own notifications for it.
  { id: 'notifications', label: 'Notifications' },
  {
    id: 'permissions',
    label: 'Permissions',
    requires: Permissions.MANAGE_ROLES,
  },
  {
    id: 'effective',
    label: 'Permission Checker',
    requires: Permissions.MANAGE_ROLES,
  },
  {
    id: 'webhooks',
    label: 'Webhooks',
    requires: Permissions.MANAGE_WEBHOOKS,
    textOnly: true,
  },
  {
    id: 'space',
    label: 'Space',
    requires: Permissions.MANAGE_CHANNELS,
    textOnly: true,
  },
  {
    id: 'danger',
    label: 'Delete Channel',
    requires: Permissions.MANAGE_CHANNELS,
    danger: true,
  },
] as const satisfies readonly SettingsSectionDef[];

export type ChannelSectionId = (typeof CHANNEL_SECTIONS)[number]['id'];

export const CATEGORY_SECTIONS = [
  {
    id: 'overview',
    label: 'Overview',
    requires: Permissions.MANAGE_CHANNELS,
  },
  {
    id: 'permissions',
    label: 'Permissions',
    requires: Permissions.MANAGE_ROLES,
  },
  {
    id: 'danger',
    label: 'Delete Category',
    // The server requires both to delete a category.
    requiresAll: Permissions.MANAGE_CHANNELS | Permissions.MANAGE_ROLES,
    danger: true,
  },
] as const satisfies readonly SettingsSectionDef[];

export type CategorySectionId = (typeof CATEGORY_SECTIONS)[number]['id'];
