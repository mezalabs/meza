/** Pure helpers behind the settings lists (members, invites, devices). */

type Timestamp = { seconds: bigint } | undefined;

function toMs(ts: Timestamp): number | undefined {
  return ts ? Number(ts.seconds) * 1000 : undefined;
}

export interface MemberIdentity {
  userId: string;
  displayName: string;
  username: string;
  avatarUrl?: string;
}

/** How a member is shown in a list: their nickname here, else their name. */
export function memberIdentity(
  member: { userId: string; nickname?: string },
  profile:
    | { displayName?: string; username?: string; avatarUrl?: string }
    | undefined,
): MemberIdentity {
  return {
    userId: member.userId,
    displayName:
      member.nickname || profile?.displayName || profile?.username || 'Unknown',
    username: profile?.username ?? '',
    avatarUrl: profile?.avatarUrl,
  };
}

/** Whether a member matches every word of a search, by name or username. */
export function matchesMember(
  member: { displayName: string; username: string },
  query: string,
): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay =
    `${member.displayName} ${member.username} @${member.username}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago", or a date. */
export function relativeTime(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} ${mins === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} ${days === 1 ? 'day' : 'days'} ago`;
  return new Date(ms).toLocaleDateString();
}

/** "in 3 days", "in 5 hours", "in 12 minutes", for an expiry in the future. */
export function timeUntil(ms: number, now: number): string {
  const mins = Math.max(1, Math.ceil((ms - now) / 60_000));
  if (mins < 60) return `in ${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `in ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const days = Math.round(hours / 24);
  return `in ${days} days`;
}

export interface InviteLike {
  code: string;
  maxUses: number;
  useCount: number;
  expiresAt?: Timestamp;
  revoked: boolean;
  createdAt?: Timestamp;
}

export type InviteState = 'active' | 'expired' | 'used-up' | 'revoked';

export function inviteState(invite: InviteLike, now: number): InviteState {
  if (invite.revoked) return 'revoked';
  const exp = toMs(invite.expiresAt);
  if (exp !== undefined && exp > 0 && exp <= now) return 'expired';
  if (invite.maxUses > 0 && invite.useCount >= invite.maxUses) return 'used-up';
  return 'active';
}

/** "3 uses", "2 of 10 uses". */
export function inviteUses(invite: InviteLike): string {
  if (invite.maxUses > 0) return `${invite.useCount} of ${invite.maxUses} uses`;
  return `${invite.useCount} ${invite.useCount === 1 ? 'use' : 'uses'}`;
}

/** "Expires in 3 days", "Never expires", "Expired", "Revoked", "Used up". */
export function inviteExpiry(invite: InviteLike, now: number): string {
  switch (inviteState(invite, now)) {
    case 'revoked':
      return 'Revoked';
    case 'expired':
      return 'Expired';
    case 'used-up':
      return 'Used up';
    default: {
      const exp = toMs(invite.expiresAt);
      return exp ? `Expires ${timeUntil(exp, now)}` : 'Never expires';
    }
  }
}

/** Active invites first, newest first within each state. */
export function sortInvites<T extends InviteLike>(
  invites: readonly T[],
  now: number,
): T[] {
  return [...invites].sort((a, b) => {
    const aa = inviteState(a, now) === 'active' ? 0 : 1;
    const bb = inviteState(b, now) === 'active' ? 0 : 1;
    if (aa !== bb) return aa - bb;
    return (toMs(b.createdAt) ?? 0) - (toMs(a.createdAt) ?? 0);
  });
}

export interface DeviceLike {
  id: string;
  isCurrent: boolean;
  lastSeenAt?: Timestamp;
  createdAt?: Timestamp;
}

/** "Active now", "Last active 5 minutes ago", "Last active unknown". */
export function deviceLastSeen(device: DeviceLike, now: number): string {
  if (device.isCurrent) return 'Active now';
  const ms = toMs(device.lastSeenAt);
  if (ms === undefined) return 'Last active: unknown';
  if (now - ms < 60_000) return 'Active now';
  return `Last active ${relativeTime(ms, now)}`;
}

/** Other devices, most recently active first. */
export function sortOtherDevices<T extends DeviceLike>(
  devices: readonly T[],
): T[] {
  return devices
    .filter((d) => !d.isCurrent)
    .sort((a, b) => (toMs(b.lastSeenAt) ?? 0) - (toMs(a.lastSeenAt) ?? 0));
}
