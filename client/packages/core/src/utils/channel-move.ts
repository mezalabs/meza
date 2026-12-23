/**
 * Moving a channel between and within categories in the sidebar.
 *
 * Channel positions are one server-wide order; a category is a channel's
 * channelGroupId ('' for none). The sidebar shows, for the ungrouped
 * channels, text and voice as two lists, then each category in order, and
 * hides voice channels' companion text channels. The server's MoveChannel
 * (server/internal/store/channel_move.go) renumbers the order the same way
 * planChannelMove does here, which the client uses to update optimistically.
 */

/** The fields of a channel these helpers read. */
export interface MovableChannel {
  id: string;
  /** ChannelType: 2 is voice. */
  type: number;
  position: number;
  channelGroupId?: string;
  voiceTextChannelId?: string;
  permissionsSynced?: boolean;
}

/** Where a channel goes: a category ('' for none), before a channel in it or last. */
export interface MoveTarget {
  groupId: string;
  beforeChannelId?: string;
}

/** A list of channels as the sidebar shows it. */
export interface SidebarSection {
  groupId: string;
  channelIds: string[];
}

const VOICE = 2;

/** Voice channels' text chats, which the sidebar shows as part of them. */
export function companionIds(
  channels: readonly Pick<MovableChannel, 'voiceTextChannelId'>[],
): Set<string> {
  const ids = new Set<string>();
  for (const c of channels) {
    if (c.voiceTextChannelId) ids.add(c.voiceTextChannelId);
  }
  return ids;
}

/**
 * The channels as the sidebar lists them: ungrouped text and voice, and the
 * rest by category. Voice channels' companion text channels are left out.
 *
 * groupIds are the categories the viewer can see, undefined until they load.
 * A channel can be visible in a category that isn't (added to a private
 * channel, say): it is listed as ungrouped, or it would show nowhere.
 */
export function groupForSidebar<T extends Omit<MovableChannel, 'position'>>(
  channels: readonly T[],
  groupIds: readonly string[] | undefined,
): {
  ungroupedText: T[];
  ungroupedVoice: T[];
  groupedChannels: Map<string, T[]>;
} {
  const companions = companionIds(channels);
  const ungroupedText: T[] = [];
  const ungroupedVoice: T[] = [];
  const groupedChannels = new Map<string, T[]>();
  for (const c of channels) {
    if (companions.has(c.id)) continue;
    const g = c.channelGroupId;
    if (g && (!groupIds || groupIds.includes(g))) {
      const list = groupedChannels.get(g);
      if (list) list.push(c);
      else groupedChannels.set(g, [c]);
    } else if (c.type === VOICE) ungroupedVoice.push(c);
    else ungroupedText.push(c);
  }
  return { ungroupedText, ungroupedVoice, groupedChannels };
}

/**
 * The server's channels, in their new order with positions renumbered from
 * 0, after moving channelId to target; null if the move is invalid. The
 * channels must be in position order. Like the server, a voice channel's
 * companion follows it into the category, and a channel that changes
 * category is no longer synced to one. Unchanged channels keep their
 * identity.
 */
export function planChannelMove<T extends MovableChannel>(
  channels: readonly T[],
  channelId: string,
  target: MoveTarget,
): T[] | null {
  const companions = companionIds(channels);
  const groupId = target.groupId;
  const beforeId = target.beforeChannelId;
  if (companions.has(channelId) || beforeId === channelId) return null;

  const moved = channels.find((c) => c.id === channelId);
  if (!moved) return null;
  const rest = channels.filter((c) => c.id !== channelId);

  let insertAt = rest.length;
  if (beforeId) {
    insertAt = rest.findIndex((c) => c.id === beforeId);
    if (insertAt < 0) return null;
    const anchor = rest[insertAt];
    if (companions.has(anchor.id) || (anchor.channelGroupId ?? '') !== groupId)
      return null;
  } else {
    for (let i = rest.length - 1; i >= 0; i--) {
      if (
        (rest[i].channelGroupId ?? '') === groupId &&
        !companions.has(rest[i].id)
      ) {
        insertAt = i + 1;
        break;
      }
    }
  }

  const ordered = [...rest.slice(0, insertAt), moved, ...rest.slice(insertAt)];
  const regrouped = new Set([channelId]);
  if (moved.voiceTextChannelId) regrouped.add(moved.voiceTextChannelId);

  return ordered.map((c, i) => {
    const changeGroup =
      regrouped.has(c.id) && (c.channelGroupId ?? '') !== groupId;
    if (c.position === i && !changeGroup) return c;
    const next: T = { ...c, position: i };
    if (changeGroup) {
      next.channelGroupId = groupId || undefined;
      next.permissionsSynced = false;
    }
    return next;
  });
}

/** Whether moving channelId to target would leave everything where it is. */
export function isNoopMove(
  channels: readonly MovableChannel[],
  channelId: string,
  target: MoveTarget,
): boolean {
  const planned = planChannelMove(channels, channelId, target);
  if (!planned) return true;
  return planned.every((c, i) => c === channels[i]);
}

/**
 * The sidebar's lists as seen by a channel being moved: the ungrouped
 * channels of its kind (text or voice, as the sidebar splits them), then
 * every category in the given order. Companion channels are left out.
 */
export function sidebarSections(
  channels: readonly MovableChannel[],
  groupIds: readonly string[],
  movingType: number,
): SidebarSection[] {
  const companions = companionIds(channels);
  const voice = movingType === VOICE;
  const ungrouped: string[] = [];
  const byGroup = new Map<string, string[]>(groupIds.map((id) => [id, []]));
  for (const c of channels) {
    if (companions.has(c.id)) continue;
    const g = c.channelGroupId ?? '';
    if (g === '') {
      if ((c.type === VOICE) === voice) ungrouped.push(c.id);
    } else {
      byGroup.get(g)?.push(c.id);
    }
  }
  return [
    { groupId: '', channelIds: ungrouped },
    ...groupIds.map((id) => ({
      groupId: id,
      channelIds: byGroup.get(id) ?? [],
    })),
  ];
}

/** What a dragged channel is over: a channel row, or a category's header. */
export interface DropOver {
  groupId: string;
  channelId?: string;
}

/**
 * Where a channel dropped on `over` goes: before the row, or after it when
 * `after` (the pointer is in its lower half); at the top of a category when
 * dropped on its header.
 */
export function dropTarget(
  sections: readonly SidebarSection[],
  movingId: string,
  over: DropOver,
  after: boolean,
): MoveTarget {
  const section = sections.find((s) => s.groupId === over.groupId);
  const ids = (section?.channelIds ?? []).filter((id) => id !== movingId);
  if (!over.channelId) {
    return { groupId: over.groupId, beforeChannelId: ids[0] };
  }
  if (over.channelId === movingId) {
    // Over its own row: stay put.
    const own = section?.channelIds ?? [];
    const next = own[own.indexOf(movingId) + 1];
    return { groupId: over.groupId, beforeChannelId: next };
  }
  const idx = ids.indexOf(over.channelId);
  if (idx < 0) return { groupId: over.groupId };
  return {
    groupId: over.groupId,
    beforeChannelId: after ? ids[idx + 1] : ids[idx],
  };
}

/**
 * Where moving channelId one step up (-1) or down (1) takes it: past its
 * neighbour, or at a category's edge into the end of the previous category
 * or the start of the next one. Null at the very top or bottom.
 */
export function keyboardMoveTarget(
  sections: readonly SidebarSection[],
  channelId: string,
  direction: -1 | 1,
): MoveTarget | null {
  const si = sections.findIndex((s) => s.channelIds.includes(channelId));
  if (si < 0) return null;
  const ids = sections[si].channelIds;
  const idx = ids.indexOf(channelId);
  const groupId = sections[si].groupId;

  if (direction === -1) {
    if (idx > 0) return { groupId, beforeChannelId: ids[idx - 1] };
    if (si === 0) return null;
    return { groupId: sections[si - 1].groupId };
  }
  if (idx < ids.length - 1) {
    return { groupId, beforeChannelId: ids[idx + 2] };
  }
  if (si === sections.length - 1) return null;
  return {
    groupId: sections[si + 1].groupId,
    beforeChannelId: sections[si + 1].channelIds[0],
  };
}
