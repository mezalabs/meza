import { copyIdEntry } from './layout.ts';
import type { MenuEntry } from './types.ts';

/**
 * Menus for the things inside a message: links, attachments, reactions,
 * custom emoji and roles. Each opens on its own; the message's menu is one
 * right-click further out.
 */

/**
 * The invite code (and its secret, the fragment) in a link to this app's
 * own /invite/<code> page, or null for any other link.
 */
export function inviteFromUrl(
  url: string,
  appOrigin: string,
): { code: string; secret?: string } | null {
  let u: URL;
  try {
    u = new URL(url, appOrigin);
  } catch {
    return null;
  }
  if (u.origin !== appOrigin) return null;
  const m = /^\/invite\/([a-z0-9]{8})\/?$/i.exec(u.pathname);
  if (!m) return null;
  const secret = u.hash.slice(1);
  return { code: m[1].toLowerCase(), ...(secret ? { secret } : {}) };
}

export interface LinkMenuFacts {
  /** Set when the link is an invite to a server here. */
  invite: boolean;
}

export function linkMenu(f: LinkMenuFacts): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (f.invite) {
    out.push({
      kind: 'action',
      id: 'join',
      label: 'Join Server',
      group: 'primary',
    });
  }
  out.push(
    { kind: 'action', id: 'open', label: 'Open Link', group: 'primary' },
    { kind: 'action', id: 'copy-link', label: 'Copy Link', group: 'copy' },
  );
  return out;
}

export interface AttachmentMenuFacts {
  kind: 'image' | 'video' | 'file';
  /** The viewer can show it. */
  viewable: boolean;
  /** A spoiler not yet revealed. */
  hidden: boolean;
  devMode: boolean;
}

/**
 * An attachment's URL points at ciphertext, so there is no Copy Link; an
 * image is copied as the picture itself, decrypted here.
 */
export function attachmentMenu(f: AttachmentMenuFacts): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (f.hidden) {
    out.push({
      kind: 'action',
      id: 'reveal',
      label: 'Reveal Spoiler',
      group: 'primary',
    });
  }
  if (f.viewable) {
    out.push({ kind: 'action', id: 'view', label: 'View', group: 'primary' });
  }
  out.push({
    kind: 'action',
    id: 'download',
    label: 'Download',
    group: 'primary',
  });
  if (f.kind === 'image' && !f.hidden) {
    out.push({
      kind: 'action',
      id: 'copy-image',
      label: 'Copy Image',
      group: 'copy',
    });
  }
  out.push(...copyIdEntry(f.devMode, 'Copy Attachment ID'));
  return out;
}

export function reactionMenu(f: { mine: boolean }): MenuEntry[] {
  return [
    {
      kind: 'action',
      id: 'toggle',
      label: f.mine ? 'Remove My Reaction' : 'Add Reaction',
      group: 'primary',
    },
    {
      kind: 'action',
      id: 'who',
      label: 'View Reactions',
      group: 'primary',
    },
  ];
}

export function emojiMenu(f: { devMode: boolean }): MenuEntry[] {
  return [
    {
      kind: 'action',
      id: 'copy-name',
      label: 'Copy Emoji Name',
      group: 'copy',
    },
    ...copyIdEntry(f.devMode, 'Copy Emoji ID'),
  ];
}

export interface RoleMenuFacts {
  /** Manage Roles, and the role is below the viewer's highest. */
  canEdit: boolean;
  /**
   * On a member's profile: whether the viewer may take the role off them,
   * or why not. Absent elsewhere.
   */
  removal?: { allowed: true } | { allowed: false; reason: string };
  devMode: boolean;
}

export function roleMenu(f: RoleMenuFacts): MenuEntry[] {
  const out: MenuEntry[] = [
    {
      kind: 'action',
      id: 'members',
      label: 'View Members',
      group: 'primary',
    },
  ];
  if (f.canEdit) {
    out.push({
      kind: 'action',
      id: 'edit',
      label: 'Edit Roles',
      group: 'manage',
    });
  }
  out.push(
    { kind: 'action', id: 'copy-name', label: 'Copy Role Name', group: 'copy' },
    ...copyIdEntry(f.devMode, 'Copy Role ID'),
  );
  if (f.removal) {
    out.push({
      kind: 'action',
      id: 'remove',
      label: 'Remove Role',
      group: 'danger',
      ...(f.removal.allowed ? {} : { disabledReason: f.removal.reason }),
    });
  }
  return out;
}
