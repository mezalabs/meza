import type { UpdateCheckResult, UpdateStatus } from '@meza/core';
import { create } from 'zustand';
import { saveVoiceSession } from '../hooks/voiceRejoin.ts';

/**
 * The check the user last started, which the status alone can't describe: it
 * stays `idle` both when there is nothing new and when the network is down.
 *
 * `unknown`: no update turned up, but this desktop version is too old to say
 * whether the check worked.
 */
export type UserCheck = 'none' | 'pending' | UpdateCheckResult | 'unknown';

interface UpdateState {
  status: UpdateStatus;
  /**
   * The app downloads and installs updates itself. False where it can only
   * link to the release page (a Linux .deb).
   */
  installsInApp: boolean;
  lastMajorVersion: string | null;
  userCheck: UserCheck;
  /** The About page is open. It shows the update, so the banner doesn't. */
  aboutOpen: boolean;
}

interface UpdateActions {
  setStatus: (status: UpdateStatus) => void;
  /** Look for an update because the user asked. Never rejects. */
  checkForUpdates: () => Promise<void>;
  setAboutOpen: (open: boolean) => void;
}

// Desktop versions before `manual` installed in-app everywhere but Linux.
const IS_LINUX =
  typeof window !== 'undefined' &&
  window.electronAPI?.app.getPlatform() === 'linux';

/** Whether a status shows the app installing updates itself. */
function installsFrom(status: UpdateStatus, before: boolean): boolean {
  if (status.state === 'available') return !(status.manual ?? IS_LINUX);
  if (status.state === 'downloading' || status.state === 'ready') return true;
  return before;
}

/** The result of a check by a desktop version that doesn't report one. */
function guessResult(status: UpdateStatus): UserCheck {
  if (
    status.state === 'available' ||
    status.state === 'downloading' ||
    status.state === 'ready'
  ) {
    return 'available';
  }
  if (status.state === 'error') return 'failed';
  return navigator.onLine === false ? 'failed' : 'unknown';
}

export const useUpdateStore = create<UpdateState & UpdateActions>(
  (set, get) => ({
    status: { state: 'idle' },
    installsInApp: !IS_LINUX,
    lastMajorVersion: null,
    userCheck: 'none',
    aboutOpen: false,

    setStatus: (status) => {
      let lastMajorVersion = get().lastMajorVersion;

      if (
        status.state !== 'idle' &&
        status.state !== 'checking' &&
        status.state !== 'error' &&
        status.urgency === 'major'
      ) {
        lastMajorVersion = status.version;
      } else if (status.state === 'idle') {
        lastMajorVersion = null;
      }

      // A background check started, so the user's last result is out of date.
      const stale =
        status.state === 'checking' && get().userCheck !== 'pending';
      set({
        status,
        installsInApp: installsFrom(status, get().installsInApp),
        lastMajorVersion,
        userCheck: stale ? 'none' : get().userCheck,
      });
    },

    checkForUpdates: async () => {
      if (get().userCheck === 'pending') return;
      set({ userCheck: 'pending' });
      let userCheck: UserCheck = 'failed';
      try {
        const result = await window.electronAPI?.updates.check();
        userCheck = result ?? guessResult(get().status);
      } catch {
        // Development builds have no updater to answer.
      }
      set({ userCheck });
    },

    setAboutOpen: (aboutOpen) => {
      // A finished result is for the page it was shown on. One still running
      // is kept, so coming back shows how it went.
      const { userCheck } = get();
      const done = !aboutOpen && userCheck !== 'pending';
      set({ aboutOpen, userCheck: done ? 'none' : userCheck });
    },
  }),
);

// ── IPC subscription (call once at app startup) ─────────────────────────

const unsubscribers: Array<() => void> = [];

export function initUpdateListeners(): void {
  // Clear previous subscriptions (HMR safety)
  for (const unsub of unsubscribers) unsub();
  unsubscribers.length = 0;

  const api = window.electronAPI?.updates;
  if (!api) return;

  unsubscribers.push(
    api.onStatus((status: UpdateStatus) => {
      useUpdateStore.getState().setStatus(status);
    }),
  );
}

/**
 * Restart into the downloaded update. A call in progress is recorded first, so
 * the app rejoins it after the restart.
 */
export function installUpdate() {
  saveVoiceSession(true);
  void window.electronAPI?.updates.install();
}
