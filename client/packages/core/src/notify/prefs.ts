import {
  getNotificationPreferences,
  type NotifyPrefPatch,
  updateNotificationPreference,
} from '../api/notification.ts';
import { useChannelStore } from '../store/channels.ts';
import { useNotificationPrefsStore } from '../store/notificationPrefs.ts';
import {
  decideNotify,
  defaultPref,
  type MessageFacts,
  type NotifyDecision,
  type NotifyPref,
  type NotifyScope,
  prefKey,
  type ResolvedPrefs,
  resolvePrefs,
  type ScopedPrefs,
} from './rules.ts';

/** Where a channel sits: its server and category, or neither for a DM. */
export interface ChannelPlace {
  serverId?: string;
  categoryId?: string;
}

// channelId -> place, rebuilt when the channel store's byServer changes.
let placeIndexFor: unknown;
let placeIndex = new Map<string, ChannelPlace>();

/** Finds a server channel's server and category; DMs come back empty. */
export function channelPlace(channelId: string): ChannelPlace {
  const { byServer } = useChannelStore.getState();
  if (placeIndexFor !== byServer) {
    placeIndex = new Map();
    for (const [serverId, channels] of Object.entries(byServer)) {
      for (const ch of channels) {
        placeIndex.set(ch.id, {
          serverId,
          categoryId: ch.channelGroupId || undefined,
        });
      }
    }
    placeIndexFor = byServer;
  }
  return placeIndex.get(channelId) ?? {};
}

/** The rows that apply to a scope, from the most to the least specific. */
export function scopedPrefs(
  prefs: Record<string, NotifyPref>,
  scopeType: Exclude<NotifyScope, 'global'>,
  scopeId: string,
  place: ChannelPlace,
): ScopedPrefs {
  const get = (t: NotifyScope, id: string | undefined) =>
    id === undefined ? undefined : prefs[prefKey(t, id)];
  return {
    global: get('global', ''),
    server:
      scopeType === 'server'
        ? get('server', scopeId)
        : get('server', place.serverId),
    category:
      scopeType === 'category'
        ? get('category', scopeId)
        : scopeType === 'channel'
          ? get('category', place.categoryId)
          : undefined,
    channel: scopeType === 'channel' ? get('channel', scopeId) : undefined,
  };
}

/** The effective settings for a channel right now. */
export function resolveChannel(
  channelId: string,
  place: ChannelPlace = channelPlace(channelId),
): ResolvedPrefs {
  const { prefs, now } = useNotificationPrefsStore.getState();
  return resolvePrefs(
    scopedPrefs(prefs, 'channel', channelId, place),
    Math.max(now, Date.now()),
  );
}

/** Whether the user holds any of the mentioned roles in the server. */
export function holdsAnyRole(serverId: string, roleIds: string[]): boolean {
  if (roleIds.length === 0) return false;
  const mine = useNotificationPrefsStore.getState().myRoles[serverId];
  return !!mine && roleIds.some((id) => mine.includes(id));
}

/** Decides whether an incoming message notifies the current user. */
export function decideForMessage(args: {
  channelId: string;
  isDM: boolean;
  currentUserId: string | undefined;
  mentionedUserIds: string[];
  mentionedRoleIds: string[];
  mentionEveryone: boolean;
}): NotifyDecision {
  const place = args.isDM ? {} : channelPlace(args.channelId);
  const facts: MessageFacts = {
    isDM: args.isDM,
    directMention:
      !!args.currentUserId &&
      args.mentionedUserIds.includes(args.currentUserId),
    everyone: !args.isDM && args.mentionEveryone,
    roleMention:
      !args.isDM &&
      !!place.serverId &&
      holdsAnyRole(place.serverId, args.mentionedRoleIds),
  };
  return decideNotify(resolveChannel(args.channelId, place), facts);
}

/** Fetches the user's preferences from the server into the store. */
export async function loadNotificationPreferences(): Promise<void> {
  const prefs = await getNotificationPreferences();
  useNotificationPrefsStore.getState().setAll(prefs);
}

/**
 * Changes a scope's settings: applied locally at once, then sent; rolled back
 * if the server refuses. Resolves to the stored result.
 */
export async function setNotificationPref(
  scopeType: NotifyScope,
  scopeId: string,
  patch: NotifyPrefPatch,
): Promise<void> {
  const store = useNotificationPrefsStore.getState();
  const k = prefKey(scopeType, scopeId);
  const before = store.prefs[k];
  const optimistic: NotifyPref = {
    ...(before ?? defaultPref(scopeType, scopeId)),
    ...patch,
  };
  if (patch.muted === false) optimistic.muteEndsAt = undefined;
  if (patch.muted === true && patch.muteEndsAt === undefined)
    optimistic.muteEndsAt = undefined;
  store.upsert(optimistic);
  try {
    const saved = await updateNotificationPreference(scopeType, scopeId, patch);
    useNotificationPrefsStore
      .getState()
      .upsert(saved ?? defaultPref(scopeType, scopeId));
  } catch (err) {
    useNotificationPrefsStore
      .getState()
      .upsert(before ?? defaultPref(scopeType, scopeId));
    throw err;
  }
}

/**
 * The count a channel shows: its unreads, or for a muted channel only the
 * mentions that got through (muted channels still track unreads; they just
 * don't badge them).
 */
export function visibleUnreadCount(
  channelId: string,
  data: { unreadCount: number; mentionOrDmCount: number } | undefined,
): number {
  if (!data) return 0;
  return resolveChannel(channelId).muted
    ? data.mentionOrDmCount
    : data.unreadCount;
}
