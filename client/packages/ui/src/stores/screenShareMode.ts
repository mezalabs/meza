import type { TrackContentHint } from '@meza/core';
import { create } from 'zustand';
import type { AutoSwitch } from '../utils/screenShareAuto.ts';

/** An Auto switch, stamped with wall-clock time for reports. */
export interface LoggedAutoSwitch extends AutoSwitch {
  at: string;
}

const MAX_SWITCHES = 50;

interface ScreenShareModeState {
  /** The hint on the live screen share, or null when not sharing. */
  effective: TrackContentHint | null;
  /** Whether Auto is choosing it. */
  auto: boolean;
  /** Auto's switches during this share, oldest first. */
  switches: LoggedAutoSwitch[];
  setEffective: (effective: TrackContentHint | null, auto: boolean) => void;
  logSwitch: (s: LoggedAutoSwitch) => void;
  /** Start a new share's log. */
  clearSwitches: () => void;
}

/** Runtime state of the local screen share's mode. Not persisted. */
export const useScreenShareModeStore = create<ScreenShareModeState>()(
  (set) => ({
    effective: null,
    auto: false,
    switches: [],
    setEffective: (effective, auto) => set({ effective, auto }),
    logSwitch: (s) =>
      set((st) => ({ switches: [...st.switches, s].slice(-MAX_SWITCHES) })),
    clearSwitches: () => set({ switches: [] }),
  }),
);

/** "Auto: prioritising smoothness", or null when not sharing. */
export function describeEffectiveMode(
  effective: TrackContentHint | null,
  auto: boolean,
): string | null {
  if (!effective) return null;
  const priority =
    effective === 'motion'
      ? 'prioritising smoothness'
      : 'prioritising sharpness';
  return auto ? `Auto: ${priority}` : priority;
}

/** Tooltip for a share button: adds the live mode while sharing. */
export function useShareButtonTitle(isSharing: boolean, base: string): string {
  const mode = useScreenShareModeStore((s) =>
    describeEffectiveMode(s.effective, s.auto),
  );
  return isSharing && mode ? `${base} (${mode})` : base;
}
