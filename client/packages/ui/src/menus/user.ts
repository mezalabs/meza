import { copyIdEntry } from './layout.ts';
import type { CheckEntry, MenuEntry } from './types.ts';

/** How long Timeout can silence a member; the server allows up to 28 days. */
export const TIMEOUT_CHOICES = [
  { id: 'timeout:60', label: '60 seconds', seconds: 60 },
  { id: 'timeout:300', label: '5 minutes', seconds: 300 },
  { id: 'timeout:600', label: '10 minutes', seconds: 600 },
  { id: 'timeout:3600', label: '1 hour', seconds: 3600 },
  { id: 'timeout:86400', label: '1 day', seconds: 86400 },
  { id: 'timeout:604800', label: '1 week', seconds: 604800 },
] as const;

export interface RoleChoice {
  id: string;
  name: string;
  color?: string;
  checked: boolean;
  /** Set when the viewer can't give or take this role. */
  disabledReason?: string;
}

/** What the viewer may do to this member in the server the menu is for. */
export interface ServerFacts {
  canNickname: boolean;
  /** Null when the viewer can't change this member's roles at all. */
  roles: RoleChoice[] | null;
  canTimeout: boolean;
  isTimedOut: boolean;
  canKick: boolean;
  canBan: boolean;
}

export interface UserMenuFacts {
  isSelf: boolean;
  relationship: 'friends' | 'incoming' | 'outgoing' | 'none';
  isBlocked: boolean;
  /** Absent outside a server, such as in a DM or the friends list. */
  server?: ServerFacts;
  devMode: boolean;
}

/**
 * The user menu, the same wherever a person appears: member list, message
 * author, DM list, friends. Moderation items come only with a server and only
 * when the viewer outranks the member, as the server checks
 * (memberStanding/canModerate in core).
 */
export function userMenu(f: UserMenuFacts): MenuEntry[] {
  const out: MenuEntry[] = [
    { kind: 'action', id: 'profile', label: 'View Profile', group: 'primary' },
  ];
  if (!f.isSelf && !f.isBlocked) {
    out.push({
      kind: 'action',
      id: 'message',
      label: 'Message',
      group: 'primary',
    });
  }

  if (!f.isSelf && !f.isBlocked) {
    const friend: Record<UserMenuFacts['relationship'], [string, string][]> = {
      none: [['friend-add', 'Add Friend']],
      outgoing: [['friend-cancel', 'Cancel Friend Request']],
      incoming: [
        ['friend-accept', 'Accept Friend Request'],
        ['friend-decline', 'Decline Friend Request'],
      ],
      friends: [['friend-remove', 'Remove Friend']],
    };
    for (const [id, label] of friend[f.relationship]) {
      out.push({ kind: 'action', id, label, group: 'personal' });
    }
  }

  const s = f.server;
  if (s) {
    if (s.canNickname) {
      out.push({
        kind: 'action',
        id: 'nickname',
        label: 'Change Nickname',
        group: 'manage',
      });
    }
    if (s.roles && s.roles.length > 0) {
      out.push({
        kind: 'submenu',
        id: 'roles',
        label: 'Roles',
        group: 'manage',
        entries: s.roles.map(
          (r): CheckEntry => ({
            kind: 'check',
            id: `role:${r.id}`,
            label: r.name,
            group: 'manage',
            checked: r.checked,
            color: r.color,
            disabledReason: r.disabledReason,
          }),
        ),
      });
    }
    if (s.canTimeout) {
      out.push(
        s.isTimedOut
          ? {
              kind: 'action',
              id: 'timeout-remove',
              label: 'Remove Timeout',
              group: 'manage',
            }
          : {
              kind: 'submenu',
              id: 'timeout',
              label: 'Timeout',
              group: 'manage',
              entries: TIMEOUT_CHOICES.map((c) => ({
                kind: 'action',
                id: c.id,
                label: c.label,
                group: 'manage',
              })),
            },
      );
    }
  }

  out.push(...copyIdEntry(f.devMode, 'Copy User ID'));

  if (s?.canKick) {
    out.push({ kind: 'action', id: 'kick', label: 'Kick', group: 'danger' });
  }
  if (s?.canBan) {
    out.push({ kind: 'action', id: 'ban', label: 'Ban', group: 'danger' });
  }
  if (!f.isSelf) {
    out.push({
      kind: 'action',
      id: f.isBlocked ? 'unblock' : 'block',
      label: f.isBlocked ? 'Unblock' : 'Block',
      group: f.isBlocked ? 'personal' : 'danger',
    });
    out.push({
      kind: 'action',
      id: 'report',
      label: 'Report',
      group: 'danger',
    });
  }
  return out;
}

/** Seconds for a `timeout:<n>` entry id, or null. */
export function timeoutSeconds(id: string): number | null {
  const choice = TIMEOUT_CHOICES.find((c) => c.id === id);
  return choice ? choice.seconds : null;
}
