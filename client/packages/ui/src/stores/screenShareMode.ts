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
  /** Whether the encoder is hardware. */
  hardware?: boolean;
  /** scaleResolutionDownBy the app chose, and whether the sender has it. */
  scale: number;
  scaleConfirmed: boolean;
  /** See flatShare.ts: high means the screen looks like a document. */
  flatShare?: number;
  limit?: string;
  /** Since the previous sample, on the main layer. */
  framesEncoded?: number;
  keyFrames?: number;
  hugeFrames?: number;
  plis?: number;
  firs?: number;
  /** The small layer beside it. */
  lowKbps?: number;
  lowFps?: number;
  rttMs?: number;
  lost?: number;
  transport?: string;
  candidateType?: string;
}

const MAX_SWITCHES = 50;
/** The first 30 seconds at two a second, and half an hour at one per 5 s. */
const FULL_SAMPLES = 60;
const MAX_SAMPLES = 420;

interface ScreenShareModeState {
  /** The hint on the live screen share, or null when not sharing. */
  effective: TrackContentHint | null;
  /** Whether Auto is choosing it. */
  auto: boolean;
  /** Auto's switches during this share, oldest first. */
  switches: LoggedAutoSwitch[];
  /** The share's first seconds and its recent past, for reports made later. */
  samples: ShareSample[];
  /** Seconds in the call before the share started. */
  inCallSeconds: number | null;
  setEffective: (effective: TrackContentHint | null, auto: boolean) => void;
  logSwitch: (s: LoggedAutoSwitch) => void;
  logSample: (s: ShareSample) => void;
  /** Start a new share's log. */
  clearLog: (inCallSeconds: number | null) => void;
}

/** Runtime state of the local screen share's mode. Not persisted. */
export const useScreenShareModeStore = create<ScreenShareModeState>()(
  (set) => ({
    effective: null,
    auto: false,
    switches: [],
    samples: [],
    inCallSeconds: null,
    setEffective: (effective, auto) => set({ effective, auto }),
    logSwitch: (s) =>
      set((st) => ({ switches: [...st.switches, s].slice(-MAX_SWITCHES) })),
    logSample: (s) =>
      set(({ samples }) => ({
        samples:
          samples.length < MAX_SAMPLES
            ? [...samples, s]
            : [
                ...samples.slice(0, FULL_SAMPLES),
                ...samples.slice(FULL_SAMPLES + 1),
                s,
              ],
      })),
    clearLog: (inCallSeconds) =>
      set({ switches: [], samples: [], inCallSeconds }),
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
