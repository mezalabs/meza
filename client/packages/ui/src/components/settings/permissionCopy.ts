/**
 * Wording for a channel's link to its category's permissions.
 *
 * Permission resolution always applies the category's overrides first and the
 * channel's own overrides on top, whatever `permissionsSynced` says. "Match
 * category" (SyncChannelPermissions) deletes the channel's own overrides and
 * marks it synced. The copy must say that, not "uses its own permissions".
 */
export interface SyncCopy {
  title: string;
  body: string;
  /** Offer "Match category…": the channel isn't marked as following it. */
  canMatch: boolean;
}

export function changesLabel(count: number): string {
  return `${count} ${count === 1 ? 'change' : 'changes'}`;
}

export function syncBannerCopy({
  synced,
  channelOverrideCount,
  categoryName,
}: {
  synced: boolean;
  channelOverrideCount: number;
  categoryName: string;
}): SyncCopy {
  if (synced) {
    return {
      title: `Follows ${categoryName}`,
      body: `This channel uses the permissions from ${categoryName}, and changes to the category apply here too. Add a role or member below to give this channel its own permissions.`,
      canMatch: false,
    };
  }
  if (channelOverrideCount > 0) {
    return {
      title: `Has its own permissions (${changesLabel(channelOverrideCount)})`,
      body: `These apply on top of the permissions from ${categoryName}. Match category removes them.`,
      canMatch: true,
    };
  }
  return {
    title: `No changes from ${categoryName}`,
    body: `This channel has no permissions of its own, so the category's permissions apply. Match category to link it again; nothing will be removed.`,
    canMatch: true,
  };
}

export function syncConfirmCopy({
  channelName,
  categoryName,
  overrideCount,
}: {
  channelName: string;
  categoryName: string;
  overrideCount: number;
}): { title: string; body: string; destructive: boolean } {
  const title = `Match permissions with ${categoryName}?`;
  if (overrideCount > 0) {
    return {
      title,
      body: `This removes the ${changesLabel(overrideCount)} made in #${channelName}. It will then use only the permissions from ${categoryName}. This can't be undone.`,
      destructive: true,
    };
  }
  return {
    title,
    body: `#${channelName} has no permissions of its own, so nothing will be removed. It will be marked as following ${categoryName}.`,
    destructive: false,
  };
}
