import { PERMISSION_INFO, type PermissionKey, Permissions } from '@meza/core';
import { roleColorHex } from '../../utils/color.ts';

/**
 * Reading the server audit log: each entry's action, target and metadata
 * (written by server/cmd/chat/audit.go, described in docs/AUDIT_LOG.md) as
 * a sentence such as "Alice banned Bob" and a few lines of detail.
 */

export interface AuditChange {
  key: string;
  old: unknown;
  new: unknown;
}

export interface AuditMetadata {
  target_name?: string;
  changes?: AuditChange[];
  options?: Record<string, unknown>;
}

/** The fields of an entry this module reads. */
export interface AuditEntryLike {
  action: string;
  actorId: string;
  targetId: string;
  targetType: string;
  metadata: string;
}

/** Names for the IDs an entry holds, as the stores know them now. */
export interface AuditNames {
  /** A user's display name. */
  user(id: string): string;
  role(id: string): string | undefined;
  channel(id: string): string | undefined;
  category(id: string): string | undefined;
  /** The server's ID: its @everyone role shares it. */
  serverId: string;
}

export interface DescribedEntry {
  summary: string;
  details: string[];
}

/** The actions the filter offers, in the order shown. */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  'member.ban': 'Ban',
  'member.unban': 'Unban',
  'member.kick': 'Kick',
  'member.timeout': 'Timeout',
  'member.timeout_remove': 'Timeout removed',
  'member.roles_update': 'Member roles',
  'member.update': 'Nickname',
  'message.delete': 'Message deleted',
  'role.create': 'Role created',
  'role.update': 'Role updated',
  'role.delete': 'Role deleted',
  'role.reorder': 'Roles reordered',
  'channel.create': 'Channel created',
  'channel.update': 'Channel updated',
  'channel.delete': 'Channel deleted',
  'channel.override_update': 'Permissions changed',
  'channel.override_delete': 'Permissions removed',
  'channel.override_sync': 'Permissions synced',
  'channel.member_add': 'Added to channel',
  'channel.member_remove': 'Removed from channel',
  'category.create': 'Category created',
  'category.update': 'Category updated',
  'category.delete': 'Category deleted',
  'server.update': 'Server settings',
  'server.ownership_transfer': 'Ownership transferred',
  'invite.create': 'Invite created',
  'invite.delete': 'Invite revoked',
  'emoji.create': 'Emoji added',
  'emoji.update': 'Emoji renamed',
  'emoji.delete': 'Emoji deleted',
  'sound.create': 'Sound added',
  'sound.update': 'Sound updated',
  'sound.delete': 'Sound deleted',
  'webhook.create': 'Webhook created',
  'webhook.update': 'Webhook updated',
  'webhook.delete': 'Webhook deleted',
};

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  nickname: 'Nickname',
  topic: 'Topic',
  type: 'Type',
  is_private: 'Private',
  is_default: 'Default channel',
  category_id: 'Category',
  content_warning: 'Content warning',
  slow_mode_seconds: 'Slow mode',
  space_enabled: 'Space',
  permissions: 'Permissions',
  color: 'Color',
  is_self_assignable: 'Self-assignable',
  icon: 'Icon',
  banner: 'Banner',
  avatar: 'Avatar',
  welcome_message: 'Welcome message',
  rules: 'Rules',
  onboarding_enabled: 'Onboarding',
  rules_required: 'Rules required',
  default_channel_privacy: 'New channels private',
  welcome_channel_id: 'Welcome channel',
  mod_log_channel_id: 'Mod log channel',
  join_enabled: 'Join messages',
  leave_enabled: 'Leave messages',
  kick_enabled: 'Kick messages',
  ban_enabled: 'Ban messages',
  timeout_enabled: 'Timeout messages',
  join_template: 'Join message',
  leave_template: 'Leave message',
  kick_template: 'Kick message',
  ban_template: 'Ban message',
  timeout_template: 'Timeout message',
  emoji: 'Emoji',
  volume: 'Volume',
  include_excerpts: 'Include excerpts',
  token: 'Token',
  signing_secret: 'Signing secret',
  allow: 'Allowed',
  deny: 'Denied',
};

/** Fields whose values aren't shown, only that they changed. */
const VALUELESS = new Set(['icon', 'banner', 'avatar']);

export function parseAuditMetadata(json: string): AuditMetadata {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object'
      ? (parsed as AuditMetadata)
      : {};
  } catch {
    return {};
  }
}

/** The names of the permissions set in bits. */
export function permissionNames(value: bigint): string[] {
  const names: string[] = [];
  for (const key of Object.keys(PERMISSION_INFO) as PermissionKey[]) {
    const bit = Permissions[key];
    if (bit !== undefined && (value & bit) !== 0n) {
      names.push(PERMISSION_INFO[key].name);
    }
  }
  return names;
}

/** Permission bits recorded as a decimal string. */
export function bitsOf(v: unknown): bigint {
  try {
    return BigInt(typeof v === 'string' || typeof v === 'number' ? v : 0);
  } catch {
    return 0n;
  }
}

function list(names: string[]): string {
  return names.length > 0 ? names.join(', ') : 'none';
}

function quote(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'none';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'number') return String(v);
  return `“${String(v)}”`;
}

function describeChange(c: AuditChange, names: AuditNames): string {
  const label = FIELD_LABELS[c.key] ?? c.key;
  if (VALUELESS.has(c.key)) return `${label} changed`;
  switch (c.key) {
    case 'token':
      return 'Token regenerated';
    case 'permissions': {
      const before = bitsOf(c.old);
      const after = bitsOf(c.new);
      const parts: string[] = [];
      const granted = permissionNames(after & ~before);
      const revoked = permissionNames(before & ~after);
      if (granted.length) parts.push(`granted ${granted.join(', ')}`);
      if (revoked.length) parts.push(`revoked ${revoked.join(', ')}`);
      return `Permissions: ${parts.join('; ') || 'none'}`;
    }
    case 'allow':
    case 'deny':
      return `${label}: ${list(permissionNames(bitsOf(c.new)))}`;
    case 'color': {
      const hex = (v: unknown) =>
        (typeof v === 'number' && roleColorHex(v)) || 'none';
      return `Color: ${hex(c.old)} → ${hex(c.new)}`;
    }
    case 'category_id': {
      const cat = (v: unknown) =>
        typeof v === 'string' && v
          ? (names.category(v) ?? 'a deleted category')
          : 'none';
      return `Category: ${cat(c.old)} → ${cat(c.new)}`;
    }
    case 'welcome_channel_id':
    case 'mod_log_channel_id': {
      const ch = (v: unknown) =>
        typeof v === 'string' && v
          ? `#${names.channel(v) ?? 'deleted-channel'}`
          : 'none';
      return `${label}: ${ch(c.old)} → ${ch(c.new)}`;
    }
    case 'slow_mode_seconds': {
      const slow = (v: unknown) =>
        typeof v !== 'number' ? 'off' : v === 0 ? 'read-only' : `${v}s`;
      return `Slow mode: ${slow(c.old)} → ${slow(c.new)}`;
    }
    case 'type':
      return `Type: ${c.new === 2 ? 'voice' : 'text'}`;
    case 'signing_secret':
      return c.new ? 'Signing secret set' : 'Signing secret removed';
    case 'volume': {
      const pct = (v: unknown) =>
        typeof v === 'number' ? `${Math.round(v * 100)}%` : 'none';
      return `Volume: ${pct(c.old)} → ${pct(c.new)}`;
    }
  }
  if (c.old === null || c.old === undefined) return `${label}: ${quote(c.new)}`;
  return `${label}: ${quote(c.old)} → ${quote(c.new)}`;
}

function formatDate(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toLocaleString();
}

/** An entry as a sentence and detail lines. */
export function describeAuditEntry(
  entry: AuditEntryLike,
  names: AuditNames,
): DescribedEntry {
  const meta = parseAuditMetadata(entry.metadata);
  const opts = meta.options ?? {};
  const changes = meta.changes ?? [];
  const actor = entry.actorId ? names.user(entry.actorId) : 'A deleted user';
  const user = entry.targetId ? names.user(entry.targetId) : 'someone';
  const optString = (k: string) =>
    typeof opts[k] === 'string' ? (opts[k] as string) : '';

  // A role's name now, else as it was when the entry was written.
  const roleName = (id = entry.targetId, then = meta.target_name) =>
    `@${(id && names.role(id)) || then || 'deleted role'}`;
  // The channel the entry is about: its target, or the one its options name
  // (as the server decides). One the reader can't see comes without a name.
  const channelName = () => {
    const [id, then] =
      entry.targetType === 'channel'
        ? [entry.targetId, meta.target_name]
        : [optString('channel_id'), optString('channel_name')];
    const name = (id && names.channel(id)) || then;
    if (name) return `#${name}`;
    return opts.private_channel === true
      ? 'a private channel'
      : '#deleted-channel';
  };
  const categoryName = () =>
    (entry.targetId && names.category(entry.targetId)) ||
    meta.target_name ||
    'a deleted category';
  const named = () => meta.target_name || entry.targetId;
  // The channel or category whose overrides changed, and for whom.
  const overrideScope = () => {
    const where =
      entry.targetType === 'category'
        ? `the ${categoryName()} category`
        : channelName();
    const roleId = optString('role_id');
    const who = roleId
      ? roleId === names.serverId
        ? '@everyone'
        : roleName(roleId, '')
      : names.user(optString('user_id'));
    return { where, who };
  };

  const details = changes.map((c) => describeChange(c, names));
  let summary: string;
  switch (entry.action) {
    case 'member.kick':
      summary = `${actor} kicked ${user}`;
      break;
    case 'member.ban':
      summary = `${actor} banned ${user}`;
      if (optString('reason')) details.push(`Reason: ${optString('reason')}`);
      break;
    case 'member.unban':
      summary = `${actor} unbanned ${user}`;
      break;
    case 'member.timeout': {
      const until = formatDate(opts.until);
      summary = `${actor} timed out ${user}${until ? ` until ${until}` : ''}`;
      break;
    }
    case 'member.timeout_remove':
      summary = `${actor} removed ${user}’s timeout`;
      break;
    case 'member.update':
      summary = `${actor} changed ${user}’s nickname`;
      break;
    case 'member.roles_update': {
      // Each role as {id, name}: its name now, else as it was then.
      const roleList = (v: unknown) =>
        Array.isArray(v)
          ? v.map((r: { id?: string; name?: string }) =>
              roleName(r?.id ?? '', r?.name),
            )
          : [];
      const added = roleList(opts.added);
      const removed = roleList(opts.removed);
      if (added.length && !removed.length) {
        summary = `${actor} gave ${user} ${added.join(', ')}`;
      } else if (removed.length && !added.length) {
        summary = `${actor} removed ${removed.join(', ')} from ${user}`;
      } else {
        summary = `${actor} changed ${user}’s roles`;
        if (added.length) details.push(`Added: ${added.join(', ')}`);
        if (removed.length) details.push(`Removed: ${removed.join(', ')}`);
      }
      break;
    }
    case 'message.delete':
      summary = `${actor} deleted a message by ${user} in ${channelName()}`;
      break;
    case 'role.create':
      summary = `${actor} created the role ${roleName()}`;
      break;
    case 'role.update':
      summary = `${actor} updated the role ${roleName()}`;
      break;
    case 'role.delete':
      summary = `${actor} deleted the role ${roleName()}`;
      break;
    case 'role.reorder':
      summary = `${actor} reordered the roles`;
      break;
    case 'channel.create':
      summary = `${actor} created ${channelName()}`;
      break;
    case 'channel.update':
      summary = `${actor} updated ${channelName()}`;
      break;
    case 'channel.delete':
      summary = `${actor} deleted ${channelName()}`;
      break;
    case 'channel.override_update': {
      const { where, who } = overrideScope();
      summary = `${actor} changed ${where}’s permissions for ${who}`;
      break;
    }
    case 'channel.override_delete': {
      const { where, who } = overrideScope();
      summary = `${actor} removed ${where}’s permission overrides for ${who}`;
      details.length = 0;
      break;
    }
    case 'channel.override_sync':
      summary = `${actor} synced ${channelName()}’s permissions with its category`;
      break;
    case 'channel.member_add':
      summary = `${actor} added ${user} to ${channelName()}`;
      break;
    case 'channel.member_remove':
      summary = `${actor} removed ${user} from ${channelName()}`;
      break;
    case 'category.create':
      summary = `${actor} created the category ${categoryName()}`;
      break;
    case 'category.update':
      summary = `${actor} updated the category ${categoryName()}`;
      break;
    case 'category.delete':
      summary = `${actor} deleted the category ${categoryName()}`;
      break;
    case 'server.update':
      summary = `${actor} updated the server settings`;
      break;
    case 'server.ownership_transfer':
      summary = `${actor} transferred ownership of the server to ${user}`;
      break;
    case 'server.delete':
      summary = `${actor} deleted the server`;
      break;
    case 'invite.create': {
      summary = `${actor} created the invite ${entry.targetId}`;
      const maxUses = opts.max_uses;
      details.push(
        `Uses: ${typeof maxUses === 'number' && maxUses > 0 ? `up to ${maxUses}` : 'unlimited'}`,
      );
      const expires = formatDate(opts.expires_at);
      details.push(expires ? `Expires ${expires}` : 'Never expires');
      break;
    }
    case 'invite.delete':
      summary = `${actor} revoked the invite ${entry.targetId}`;
      break;
    case 'emoji.create':
      summary = `${actor} added the emoji :${named()}:`;
      break;
    case 'emoji.update':
      summary = `${actor} renamed the emoji :${named()}:`;
      break;
    case 'emoji.delete':
      summary = `${actor} deleted the emoji :${named()}:`;
      break;
    case 'sound.create':
      summary = `${actor} added the sound “${named()}”`;
      break;
    case 'sound.update':
      summary = `${actor} updated the sound “${named()}”`;
      break;
    case 'sound.delete':
      summary = `${actor} deleted the sound “${named()}”`;
      break;
    case 'webhook.create':
      summary = `${actor} created the webhook “${named()}” in ${channelName()}`;
      break;
    case 'webhook.update':
      summary = `${actor} updated the webhook “${named()}”`;
      break;
    case 'webhook.delete':
      summary = `${actor} deleted the webhook “${named()}”`;
      break;
    default:
      summary = `${actor}: ${AUDIT_ACTION_LABELS[entry.action] ?? entry.action}`;
  }
  return { summary, details };
}
