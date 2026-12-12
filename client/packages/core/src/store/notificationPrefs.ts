import { create } from 'zustand';
import {
  isDefaultPref,
  type NotifyPref,
  nextMuteExpiry,
  prefKey,
} from '../notify/rules.ts';

/**
 * The user's notification preferences (synced with NotificationService) and
 * their own role IDs per server (from READY), which decide whether a role
 * mention is for them.
 */
export interface NotificationPrefsState {
  prefs: Record<string, NotifyPref>;
  myRoles: Record<string, string[]>;
  /**
   * Bumped when a timed mute ends, so selectors that read it re-evaluate
   * without polling. Read it instead of Date.now() in render paths.
   */
  now: number;
  loaded: boolean;
}

export interface NotificationPrefsActions {
  setAll: (prefs: NotifyPref[]) => void;
  /** Stores the pref, or removes it when it says nothing beyond defaults. */
  upsert: (pref: NotifyPref) => void;
  setMyRoles: (byServer: Record<string, string[]>) => void;
  setMyRolesForServer: (serverId: string, roleIds: string[]) => void;
  tick: () => void;
  reset: () => void;
}

export const useNotificationPrefsStore = create<
  NotificationPrefsState & NotificationPrefsActions
>()((set) => ({
  prefs: {},
  myRoles: {},
  now: Date.now(),
  loaded: false,

  setAll: (list) => {
    const prefs: Record<string, NotifyPref> = {};
    for (const p of list) {
      if (!isDefaultPref(p)) prefs[prefKey(p.scopeType, p.scopeId)] = p;
    }
    set({ prefs, loaded: true, now: Date.now() });
  },

  upsert: (pref) =>
    set((s) => {
      const prefs = { ...s.prefs };
      const k = prefKey(pref.scopeType, pref.scopeId);
      if (isDefaultPref(pref)) delete prefs[k];
      else prefs[k] = pref;
      return { prefs, now: Date.now() };
    }),

  setMyRoles: (byServer) => set({ myRoles: { ...byServer } }),

  setMyRolesForServer: (serverId, roleIds) =>
    set((s) => ({ myRoles: { ...s.myRoles, [serverId]: [...roleIds] } })),

  tick: () => set({ now: Date.now() }),

  reset: () => set({ prefs: {}, myRoles: {}, now: Date.now(), loaded: false }),
}));

// Wake up when the next timed mute ends, so muted rows un-dim and the
// gateway's decisions see the change without anyone polling.
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let scheduledFor: number | undefined;

function scheduleExpiry(prefs: Record<string, NotifyPref>) {
  const next = nextMuteExpiry(Object.values(prefs), Date.now());
  if (next === scheduledFor) return;
  clearTimeout(expiryTimer);
  scheduledFor = next;
  if (next === undefined) return;
  // setTimeout caps at ~24.8 days; re-arm in steps for longer mutes.
  const delay = Math.min(next - Date.now() + 50, 2 ** 31 - 1);
  expiryTimer = setTimeout(() => {
    scheduledFor = undefined;
    useNotificationPrefsStore.getState().tick();
  }, delay);
}

useNotificationPrefsStore.subscribe((s, prev) => {
  if (s.prefs !== prev.prefs || s.now !== prev.now) scheduleExpiry(s.prefs);
});
