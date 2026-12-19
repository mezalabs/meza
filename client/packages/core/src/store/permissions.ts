import {
  ALL_PERMISSIONS,
  CHANNEL_SCOPED_PERMISSIONS,
  Permissions,
} from './permissions.gen.ts';

// The bits and masks are generated from server/internal/permissions; edit them
// there and run `task gen`.
export {
  ALL_PERMISSIONS,
  CHANNEL_SCOPED_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  Permissions,
  SAFE_EVERYONE_PERMISSIONS,
} from './permissions.gen.ts';

/**
 * Whether combined grants perm, a single permission bit. Administrator grants
 * everything. For a mask of several bits, say which you mean with
 * hasAllPermissions or hasAnyPermission; this treats a mask as "all".
 */
export function hasPermission(combined: bigint, perm: bigint): boolean {
  return hasAllPermissions(combined, perm);
}

/** Whether combined grants every bit in perms. An empty perms grants nothing. */
export function hasAllPermissions(combined: bigint, perms: bigint): boolean {
  if (perms === 0n) return false;
  if ((combined & Permissions.ADMINISTRATOR) !== 0n) return true;
  return (combined & perms) === perms;
}

/** Whether combined grants at least one bit in perms. */
export function hasAnyPermission(combined: bigint, perms: bigint): boolean {
  if (perms === 0n) return false;
  if ((combined & Permissions.ADMINISTRATOR) !== 0n) return true;
  return (combined & perms) !== 0n;
}

export function validateChannelScoped(perms: bigint): boolean {
  return (perms & ~CHANNEL_SCOPED_PERMISSIONS) === 0n;
}

export function validatePermissions(perms: bigint): boolean {
  return (perms & ~ALL_PERMISSIONS) === 0n;
}

export type PermCategory =
  | 'general'
  | 'text'
  | 'voice'
  | 'moderation'
  | 'server';

/** Derived union type for type-safe permission keys. */
export type PermissionKey = keyof typeof PERMISSION_INFO;

/** Channel type → which permission categories to show in override editor. */
export const CHANNEL_TYPE_CATEGORIES: Record<'text' | 'voice', PermCategory[]> =
  {
    text: ['general', 'text'],
    voice: ['general', 'voice'],
  };

/** Display metadata for each permission category. */
export const CATEGORY_META: Record<
  PermCategory,
  { label: string; icon: string }
> = {
  general: { label: 'General Permissions', icon: 'globe' },
  text: { label: 'Text Channel Permissions', icon: 'message-square' },
  voice: { label: 'Voice Channel Permissions', icon: 'volume-2' },
  moderation: { label: 'Moderation Permissions', icon: 'shield' },
  server: { label: 'Server Management', icon: 'settings' },
};

interface PermInfo {
  name: string;
  description: string;
  category: PermCategory;
}

export const PERMISSION_INFO = {
  KICK_MEMBERS: {
    name: 'Kick Members',
    description: 'Allows kicking members from the server',
    category: 'moderation',
  },
  BAN_MEMBERS: {
    name: 'Ban Members',
    description: 'Allows banning members from the server',
    category: 'moderation',
  },
  MANAGE_ROLES: {
    name: 'Manage Roles',
    description: 'Allows creating, editing, and deleting roles',
    category: 'server',
  },
  ADMINISTRATOR: {
    name: 'Administrator',
    description: 'Grants all permissions and bypasses channel overrides',
    category: 'server',
  },
  MANAGE_EMOJIS: {
    name: 'Manage Emojis',
    description: 'Allows managing custom emojis',
    category: 'server',
  },
  MANAGE_CHANNELS: {
    name: 'Manage Channels',
    description: 'Allows creating, editing, and deleting channels',
    category: 'server',
  },
  MANAGE_MESSAGES: {
    name: 'Manage Messages',
    description: "Allows deleting other members' messages and pinning messages",
    category: 'text',
  },
  TIMEOUT_MEMBERS: {
    name: 'Timeout Members',
    description: 'Allows temporarily restricting member permissions',
    category: 'moderation',
  },
  VIEW_AUDIT_LOG: {
    name: 'View Audit Log',
    description: 'Allows viewing the server audit log',
    category: 'server',
  },
  EXEMPT_SLOW_MODE: {
    name: 'Exempt from Slow Mode',
    description: 'Allows sending messages without slow mode restrictions',
    category: 'text',
  },
  STREAM_VIDEO: {
    name: 'Stream Video',
    description: 'Allows sharing screen in voice channels',
    category: 'voice',
  },
  MANAGE_SOUNDBOARD: {
    name: 'Manage Soundboard',
    description: 'Allows managing server soundboard sounds',
    category: 'voice',
  },
  ADD_REACTIONS: {
    name: 'Add Reactions',
    description: 'Allows adding emoji reactions to messages',
    category: 'text',
  },
  VIEW_CHANNEL: {
    name: 'View Channel',
    description: 'Allows viewing a channel',
    category: 'general',
  },
  SEND_MESSAGES: {
    name: 'Send Messages',
    description: 'Allows sending messages in text channels',
    category: 'text',
  },
  CONNECT: {
    name: 'Connect',
    description: 'Allows joining voice channels',
    category: 'voice',
  },
  MENTION_EVERYONE: {
    name: 'Mention Everyone',
    description: 'Allows using @everyone mentions',
    category: 'text',
  },
  MANAGE_SERVER: {
    name: 'Manage Server',
    description: 'Allows editing server name, icon, and settings',
    category: 'server',
  },
  CREATE_INVITE: {
    name: 'Create Invite',
    description: 'Allows creating invite links',
    category: 'general',
  },
  EMBED_LINKS: {
    name: 'Embed Links',
    description: 'Allows link previews to be displayed',
    category: 'text',
  },
  ATTACH_FILES: {
    name: 'Attach Files',
    description: 'Allows uploading files and images',
    category: 'text',
  },
  READ_MESSAGE_HISTORY: {
    name: 'Read Message History',
    description: 'Allows reading message history in channels',
    category: 'text',
  },
  USE_EXTERNAL_EMOJIS: {
    name: 'Use External Emojis',
    description: 'Allows using emojis from other servers',
    category: 'text',
  },
  SPEAK: {
    name: 'Speak',
    description: 'Allows speaking in voice channels',
    category: 'voice',
  },
  MUTE_MEMBERS: {
    name: 'Mute Members',
    description: 'Allows muting other members in voice channels',
    category: 'voice',
  },
  DEAFEN_MEMBERS: {
    name: 'Deafen Members',
    description: 'Allows deafening other members in voice channels',
    category: 'voice',
  },
  MOVE_MEMBERS: {
    name: 'Move Members',
    description: 'Allows moving members between voice channels',
    category: 'voice',
  },
  CHANGE_NICKNAME: {
    name: 'Change Nickname',
    description: 'Allows changing your own nickname',
    category: 'general',
  },
  MANAGE_NICKNAMES: {
    name: 'Manage Nicknames',
    description: "Allows changing other members' nicknames",
    category: 'moderation',
  },
  MANAGE_WEBHOOKS: {
    name: 'Manage Webhooks',
    description: 'Allows creating, editing, and deleting webhooks',
    category: 'server',
  },
  MANAGE_REPORTS: {
    name: 'Manage Reports',
    description: 'Allows viewing and resolving content reports in the server',
    category: 'moderation',
  },
  MANAGE_SPACE: {
    name: 'Manage Space',
    description:
      "Allows organizing a channel's Space: creating folders, filing uploads, and renaming, moving, or removing files",
    category: 'text',
  },
  USE_SOUNDBOARD: {
    name: 'Use Soundboard',
    description: 'Allows playing soundboard sounds in voice channels',
    category: 'voice',
  },
} as const satisfies Record<keyof typeof Permissions, PermInfo>;

/** Group permission keys by category for UI rendering. */
export const PERMISSIONS_BY_CATEGORY: Record<PermCategory, PermissionKey[]> = {
  general: ['VIEW_CHANNEL', 'CREATE_INVITE', 'CHANGE_NICKNAME'],
  text: [
    'SEND_MESSAGES',
    'EMBED_LINKS',
    'ATTACH_FILES',
    'ADD_REACTIONS',
    'MENTION_EVERYONE',
    'MANAGE_MESSAGES',
    'READ_MESSAGE_HISTORY',
    'USE_EXTERNAL_EMOJIS',
    'EXEMPT_SLOW_MODE',
    'MANAGE_SPACE',
  ],
  voice: [
    'CONNECT',
    'SPEAK',
    'STREAM_VIDEO',
    'USE_SOUNDBOARD',
    'MUTE_MEMBERS',
    'DEAFEN_MEMBERS',
    'MOVE_MEMBERS',
    'MANAGE_SOUNDBOARD',
  ],
  moderation: [
    'KICK_MEMBERS',
    'BAN_MEMBERS',
    'TIMEOUT_MEMBERS',
    'MANAGE_NICKNAMES',
    'MANAGE_REPORTS',
  ],
  server: [
    'ADMINISTRATOR',
    'MANAGE_SERVER',
    'MANAGE_CHANNELS',
    'MANAGE_ROLES',
    'MANAGE_EMOJIS',
    'MANAGE_WEBHOOKS',
    'VIEW_AUDIT_LOG',
  ],
};
