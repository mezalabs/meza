/** Local speaking detection: the pure parts, shared with tests. */

/** RMS level above which the local mic counts as speaking. */
const SPEAKING_THRESHOLD = 0.015;
/** How often the analyser is read. 50 ms keeps feedback near-instant. */
export const POLL_MS = 50;
/** Consecutive silent polls before speaking turns off (~150 ms). */
const SILENT_POLLS = 3;

export interface SpeakingState {
  speaking: boolean;
  silentCount: number;
}

/** Advance the speaking state by one RMS reading. Pure, for tests. */
export function nextSpeakingState(
  state: SpeakingState,
  rms: number,
): SpeakingState {
  if (rms > SPEAKING_THRESHOLD) return { speaking: true, silentCount: 0 };
  const silentCount = state.silentCount + 1;
  return {
    speaking: state.speaking && silentCount < SILENT_POLLS,
    silentCount,
  };
}

/** Root mean square of a waveform. */
export function rms(data: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
  return Math.sqrt(sum / data.length);
}
