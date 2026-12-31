import { copyIdEntry } from './layout.ts';
import type { MenuEntry } from './types.ts';

/** Notification items for a server, category, channel or conversation. */
export interface NotificationFacts {
  /** "channel", "category", "server", "conversation", "group". */
  noun: string;
  muted: boolean;
  /** "Muted · until 5:00 PM", shown under Unmute. */
  mutedHint?: string;
  muteDurations: readonly { label: string; ms: number }[];
  /** Absent where there is no level to choose (servers, DMs). */
  level?: {
    /** The level set here, or undefined to follow the parent. */
    own: string | undefined;
    /** "Use server default" / "Use category default". */
    inheritLabel: string;
    /** What following the parent means now, such as "All messages". */
    inheritedLabel: string;
    levels: readonly { value: string; label: string }[];
  };
}

export function notificationEntries(f: NotificationFacts): MenuEntry[] {
  const out: MenuEntry[] = [
    f.muted
      ? {
          kind: 'action',
          id: 'unmute',
          label: `Unmute ${f.noun}`,
          hint: f.mutedHint,
          group: 'personal',
        }
      : {
          kind: 'submenu',
          id: 'mute',
          label: `Mute ${f.noun}`,
          group: 'personal',
          entries: f.muteDurations.map((d) => ({
            kind: 'action',
            id: `mute:${d.ms}`,
            label: d.label,
            group: 'personal',
          })),
        },
  ];
  const l = f.level;
  if (l) {
    const current = l.levels.find((x) => x.value === l.own);
    out.push({
      kind: 'submenu',
      id: 'level',
      label: 'Notifications',
      hint: current ? current.label : 'Default',
      group: 'personal',
      entries: [
        {
          kind: 'check',
          id: 'level:inherit',
          label: `${l.inheritLabel} (${l.inheritedLabel})`,
          checked: !current,
          group: 'context',
        },
        ...l.levels.map(
          (x): MenuEntry => ({
            kind: 'check',
            id: `level:${x.value}`,
            label: x.label,
            checked: x.value === l.own,
            group: 'personal',
          }),
        ),
      ],
    });
  }
  return out;
}

/** The milliseconds in a `mute:<ms>` id, or null. */
export function muteMs(id: string): number | null {
  if (!id.startsWith('mute:')) return null;
  const ms = Number(id.slice(5));
  return Number.isFinite(ms) ? ms : null;
}

export interface ChannelMenuFacts {
  unread: boolean;
  /** A voice channel whose call the user is not in. */
  canJoinVoice?: boolean;
  /** Notifications apply to server channels; absent elsewhere. */
  notifications?: NotificationFacts;
  canInvite: boolean;
  /** A server channel: its settings hold everyone's notification tab. */
  canOpenSettings: boolean;
  /** Manage Channels: members, Move to, delete. */
  canManage: boolean;
  isPrivate: boolean;
  /** Split-pane items, on a desktop outside simple mode. */
  canSplit: boolean;
  /** Where Move to can take it; the current category is left out. */
  categories: readonly { id: string; name: string }[];
  /** The channel's category, '' for none. */
  groupId: string;
  devMode: boolean;
}

export function channelMenu(f: ChannelMenuFacts): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (f.canJoinVoice) {
    out.push({
      kind: 'action',
      id: 'join-voice',
      label: 'Join Voice',
      group: 'primary',
    });
  }
  if (f.unread) {
    out.push({
      kind: 'action',
      id: 'mark-read',
      label: 'Mark as Read',
      group: 'primary',
    });
  }
  if (f.canSplit) out.push({ kind: 'custom', id: 'split', group: 'context' });
  if (f.notifications) out.push(...notificationEntries(f.notifications));
  if (f.canInvite) {
    out.push({
      kind: 'action',
      id: 'invite',
      label: 'Invite People',
      group: 'manage',
    });
  }
  if (f.canOpenSettings) {
    out.push({
      kind: 'action',
      id: 'settings',
      label: 'Channel Settings',
      group: 'manage',
    });
  }
  if (f.canManage) {
    if (f.isPrivate) {
      out.push({
        kind: 'action',
        id: 'members',
        label: 'Manage Members',
        group: 'manage',
      });
    }
    const targets: MenuEntry[] = f.categories
      .filter((c) => c.id !== f.groupId)
      .map((c) => ({
        kind: 'action',
        id: `move:${c.id}`,
        label: c.name,
        group: 'manage',
      }));
    if (f.groupId !== '') {
      targets.push({
        kind: 'action',
        id: 'move:',
        label: 'No category',
        group: 'copy',
      });
    }
    out.push({
      kind: 'submenu',
      id: 'move',
      label: 'Move to',
      group: 'manage',
      entries: targets,
    });
  }
  out.push(...copyIdEntry(f.devMode, 'Copy Channel ID'));
  if (f.canManage) {
    out.push({
      kind: 'action',
      id: 'delete',
      label: 'Delete Channel',
      group: 'danger',
    });
  }
  return out;
}

export interface CategoryMenuFacts {
  notifications: NotificationFacts;
  /** Manage Channels: create a channel in it, delete it. */
  canManage: boolean;
  /** Manage Channels or Manage Roles, which its settings tabs need. */
  canOpenSettings: boolean;
  devMode: boolean;
}

// Categories and servers have no Mark as Read: the client only knows the
// last message of channels it has loaded.
export function categoryMenu(f: CategoryMenuFacts): MenuEntry[] {
  const out: MenuEntry[] = [...notificationEntries(f.notifications)];
  if (f.canManage) {
    out.push({
      kind: 'action',
      id: 'create-channel',
      label: 'Create Channel',
      group: 'manage',
    });
  }
  if (f.canOpenSettings) {
    out.push({
      kind: 'action',
      id: 'settings',
      label: 'Category Settings',
      group: 'manage',
    });
  }
  out.push(...copyIdEntry(f.devMode, 'Copy Category ID'));
  if (f.canManage) {
    out.push({
      kind: 'action',
      id: 'delete',
      label: 'Delete Category',
      group: 'danger',
    });
  }
  return out;
}

export interface ServerMenuFacts {
  /** Federated servers keep no notification preferences here. */
  notifications?: NotificationFacts;
  canInvite: boolean;
  /** Any server-settings permission, or the owner. */
  canOpenSettings: boolean;
  devMode: boolean;
}

export function serverMenu(f: ServerMenuFacts): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (f.canInvite) {
    out.push({
      kind: 'action',
      id: 'invite',
      label: 'Invite People',
      group: 'primary',
    });
  }
  if (f.notifications) {
    out.push(...notificationEntries(f.notifications), {
      kind: 'action',
      id: 'notification-settings',
      label: 'Notification Settings…',
      group: 'personal',
    });
  }
  if (f.canOpenSettings) {
    out.push({
      kind: 'action',
      id: 'settings',
      label: 'Server Settings',
      group: 'manage',
    });
  }
  out.push(...copyIdEntry(f.devMode, 'Copy Server ID'));
  // The owner gets it too, and is shown why they can't yet.
  out.push({
    kind: 'action',
    id: 'leave',
    label: 'Leave Server',
    group: 'danger',
  });
  return out;
}

export interface DmMenuFacts {
  unread: boolean;
  notifications: NotificationFacts;
  devMode: boolean;
}

/** A conversation's own items; a 1:1 DM adds the other person's menu. */
export function dmMenu(f: DmMenuFacts): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (f.unread) {
    out.push({
      kind: 'action',
      id: 'mark-read',
      label: 'Mark as Read',
      group: 'primary',
    });
  }
  out.push(...notificationEntries(f.notifications));
  out.push(...copyIdEntry(f.devMode, 'Copy Channel ID'));
  return out;
}
