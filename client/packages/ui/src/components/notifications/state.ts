import {
  ackMessage,
  type ChannelPlace,
  isMutedAt,
  type NotifyLevel,
  type NotifyPref,
  type NotifyPrefPatch,
  type NotifyScope,
  prefKey,
  resolvePrefs,
  scopedPrefs,
  setNotificationPref,
  useMessageStore,
  useNotificationPrefsStore,
  useReadStateStore,
  useToastStore,
  visibleUnreadCount,
} from '@meza/core';
import { create } from 'zustand';

/** Which sidebar row a phone's long-press sheet is for. */
export type SheetTarget =
  | { kind: 'channel'; id: string; serverId: string; groupId?: string }
  | { kind: 'category'; id: string; serverId: string }
  | {
      kind: 'dm';
      id: string;
      name: string;
      group: boolean;
      /** The other person, in a 1:1 conversation. */
      userId?: string;
    };

interface NotifyUiState {
  serverDialog: string | null;
  sheet: SheetTarget | null;
  openServerDialog: (serverId: string | null) => void;
  openSheet: (target: SheetTarget | null) => void;
}

/** Which notification dialog or sheet is open. */
export const useNotifyUi = create<NotifyUiState>((set) => ({
  serverDialog: null,
  sheet: null,
  openServerDialog: (serverDialog) => set({ serverDialog }),
  openSheet: (sheet) => set({ sheet }),
}));

export function usePref(
  type: NotifyScope,
  id: string | undefined,
): NotifyPref | undefined {
  return useNotificationPrefsStore((s) =>
    id === undefined ? undefined : s.prefs[prefKey(type, id)],
  );
}

/** Muted by its own setting (not inherited). */
export function useOwnMuted(type: NotifyScope, id: string | undefined) {
  return useNotificationPrefsStore((s) =>
    id === undefined
      ? false
      : isMutedAt(s.prefs[prefKey(type, id)], Math.max(s.now, Date.now())),
  );
}

/** Muted directly, or through its category or server. */
export function useChannelMuted(
  channelId: string,
  groupId: string | undefined,
  serverId: string | undefined,
) {
  return useNotificationPrefsStore((s) => {
    const now = Math.max(s.now, Date.now());
    return resolvePrefs(
      scopedPrefs(s.prefs, 'channel', channelId, {
        serverId,
        categoryId: groupId,
      }),
      now,
    ).muted;
  });
}

/** The level a scope gets from the scopes above it. */
export function useInheritedLevel(
  type: 'server' | 'category' | 'channel',
  serverId: string | undefined,
  groupId: string | undefined,
): NotifyLevel {
  return useNotificationPrefsStore((s) => {
    const parent = {
      global: s.prefs[prefKey('global', '')],
      server:
        type === 'server' || !serverId
          ? undefined
          : s.prefs[prefKey('server', serverId)],
      category:
        type === 'channel' && groupId
          ? s.prefs[prefKey('category', groupId)]
          : undefined,
    };
    return resolvePrefs(parent, s.now).level;
  });
}

/** Saves a change, telling the user if the server refused it. */
export function savePref(
  type: NotifyScope,
  id: string,
  patch: NotifyPrefPatch,
): void {
  setNotificationPref(type, id, patch).catch((err: unknown) => {
    console.warn('[notifications] update failed:', err);
    useToastStore
      .getState()
      .addToast("Couldn't save notification settings.", 'error');
  });
}

/** Mutes for ms milliseconds, or until unmuted when ms is 0. */
export function muteFor(type: NotifyScope, id: string, ms: number): void {
  savePref(type, id, {
    muted: true,
    muteEndsAt: ms === 0 ? undefined : Date.now() + ms,
  });
}

export function unmute(type: NotifyScope, id: string): void {
  savePref(type, id, { muted: false });
}

/** Marks a channel or DM read up to its last loaded message. */
export function markChannelRead(channelId: string): void {
  const messages = useMessageStore.getState().byChannel[channelId];
  const last = messages?.[messages.length - 1];
  if (!last) return;
  useReadStateStore.getState().updateReadState(channelId, last.id, 0);
  ackMessage(channelId, last.id).catch((err: unknown) =>
    console.warn('[notifications] mark read failed:', err),
  );
}

function useMutedChannel(channelId: string, place: ChannelPlace): boolean {
  return useNotificationPrefsStore(
    (s) =>
      resolvePrefs(
        scopedPrefs(s.prefs, 'channel', channelId, place),
        Math.max(s.now, Date.now()),
      ).muted,
  );
}

/** The unread count a sidebar row shows: mentions only while muted. */
export function useVisibleUnread(
  channelId: string,
  place: ChannelPlace,
): number {
  const muted = useMutedChannel(channelId, place);
  return useReadStateStore((s) => {
    const d = s.byChannel[channelId];
    if (!d) return 0;
    return muted ? d.mentionOrDmCount : d.unreadCount;
  });
}

/** visibleUnreadCount summed over channels, re-run when preferences change. */
export function useVisibleUnreadSum(channelIds: readonly string[]): number {
  useNotificationPrefsStore((s) => s.prefs);
  useNotificationPrefsStore((s) => s.now);
  return useReadStateStore((s) =>
    channelIds.reduce(
      (sum, id) => sum + visibleUnreadCount(id, s.byChannel[id]),
      0,
    ),
  );
}

/** The bell is off when the server is muted or set to Nothing. */
export function useServerBellOff(serverId: string): boolean {
  return useNotificationPrefsStore((s) => {
    const r = resolvePrefs(
      {
        global: s.prefs[prefKey('global', '')],
        server: s.prefs[prefKey('server', serverId)],
      },
      Math.max(s.now, Date.now()),
    );
    return r.muted || r.level === 'nothing';
  });
}
