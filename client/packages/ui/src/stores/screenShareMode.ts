import type { TrackContentHint } from '@meza/core';
import { create } from 'zustand';
import type { AutoSwitch } from '../utils/screenShareAuto.ts';

/** An Auto switch, stamped with wall-clock time for reports. */
export interface LoggedAutoSwitch extends AutoSwitch {
  at: string;
}

/** One line of the share's history, for the Measure-stream report. */
export interface ShareSample {
  /** Seconds since the share started. */
  t: number;
  hint: TrackContentHint;
  captureFps?: number;
  encodedFps?: number;
  height?: number;
  kbps?: number;
  targetKbps?: number;
  availableKbps?: number;
  qp?: number;
  encodeMs?: number;
  /** What the app chose: scaleResolutionDownBy and the fallback layer. */
  scale: number;
  fallback: boolean;
  /** See flatShare.ts: high means the screen looks like a document. */
  flatShare?: number;
  limit?: string;
}

const MAX_SWITCHES = 50;

interface ScreenShareModeState {
  /** The hint on the live screen share, or null when not sharing. */
  effective: TrackContentHint | null;
  /** Whether Auto is choosing it. */
  auto: boolean;
  /** Auto's switches during this share, oldest first. */
  switches: LoggedAutoSwitch[];
  /** The share's first seconds, kept for reports made later. */
  start: ShareSample[];
  setEffective: (effective: TrackContentHint | null, auto: boolean) => void;
  logSwitch: (s: LoggedAutoSwitch) => void;
  logStart: (s: ShareSample) => void;
  /** Start a new share's log. */
  clearLog: () => void;
}

/** Runtime state of the local screen share's mode. Not persisted. */
export const useScreenShareModeStore = create<ScreenShareModeState>()(
  (set) => ({
    effective: null,
    auto: false,
    switches: [],
    start: [],
    setEffective: (effective, auto) => set({ effective, auto }),
    logSwitch: (s) =>
      set((st) => ({ switches: [...st.switches, s].slice(-MAX_SWITCHES) })),
    logStart: (s) => set((st) => ({ start: [...st.start, s] })),
    clearLog: () => set({ switches: [], start: [] }),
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
