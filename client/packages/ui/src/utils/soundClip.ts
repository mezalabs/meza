/**
 * Soundboard clips are cut and encoded here, in the browser: the editor
 * decodes any format the browser can play, the user picks up to
 * MAX_SOUND_SECONDS of it, and the selection is uploaded as 16-bit PCM WAV,
 * whose length the media service checks.
 */

/** Longest clip, in seconds; the media service enforces the same cap. */
export const MAX_SOUND_SECONDS = 5;
/** Shortest clip, in seconds. */
export const MIN_SOUND_SECONDS = 0.1;
/** Clips are resampled to this rate, so 5 s of stereo fits the 2 MB limit. */
const SAMPLE_RATE = 48_000;
/** A fade this long at each end of a clip avoids a click where it was cut. */
const EDGE_FADE_SECONDS = 0.005;

/** Formats the file picker offers; anything the browser decodes works. */
export const SOUND_FILE_ACCEPT =
  '.mp3,.wav,.ogg,.oga,.opus,.m4a,.aac,.webm,.flac,audio/*';

export function decodeSoundFile(file: Blob): Promise<AudioBuffer> {
  return file
    .arrayBuffer()
    .then((data) =>
      new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(data),
    );
}

/** Each bin's loudest sample across channels, 0 to 1, for drawing. */
export function waveformPeaks(buffer: AudioBuffer, bins: number): number[] {
  const peaks = new Array<number>(bins).fill(0);
  const perBin = buffer.length / bins;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) {
      const bin = Math.min(bins - 1, Math.floor(i / perBin));
      const v = Math.abs(data[i] ?? 0);
      if (v > (peaks[bin] ?? 0)) peaks[bin] = Math.min(1, v);
    }
  }
  return peaks;
}

export interface ClipRange {
  start: number;
  end: number;
}

/**
 * Move one edge of a selection to `to` seconds, keeping the clip between
 * MIN_SOUND_SECONDS and MAX_SOUND_SECONDS long and inside the sound. Dragging
 * past the maximum pulls the other edge along.
 */
export function moveClipEdge(
  range: ClipRange,
  edge: 'start' | 'end',
  to: number,
  duration: number,
): ClipRange {
  const minLen = Math.min(MIN_SOUND_SECONDS, duration);
  if (edge === 'start') {
    const start = Math.max(0, Math.min(to, range.end - minLen));
    return { start, end: Math.min(range.end, start + MAX_SOUND_SECONDS) };
  }
  const end = Math.min(duration, Math.max(to, range.start + minLen));
  return { start: Math.max(range.start, end - MAX_SOUND_SECONDS), end };
}

/** The selection a newly opened sound starts with: its first 5 seconds. */
export function initialClip(duration: number): ClipRange {
  return { start: 0, end: Math.min(duration, MAX_SOUND_SECONDS) };
}

/** Encode `range` of `buffer` as 16-bit PCM WAV, mono or stereo. */
export function encodeClipWav(buffer: AudioBuffer, range: ClipRange): Blob {
  const rate = buffer.sampleRate;
  const channels = Math.min(2, buffer.numberOfChannels);
  // Both edges round the same way, and the length is capped, so a clip of
  // MAX_SOUND_SECONDS never comes out a sample over what the server allows.
  const first = Math.max(0, Math.round(range.start * rate));
  const last = Math.min(
    buffer.length,
    Math.round(range.end * rate),
    first + Math.floor(MAX_SOUND_SECONDS * rate),
  );
  const frames = Math.max(0, last - first);
  const fade = Math.min(Math.floor(EDGE_FADE_SECONDS * rate), frames >> 1);
  const blockAlign = channels * 2;
  const dataLen = frames * blockAlign;

  const out = new DataView(new ArrayBuffer(44 + dataLen));
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) out.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, 'RIFF');
  out.setUint32(4, 36 + dataLen, true);
  text(8, 'WAVEfmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true); // PCM
  out.setUint16(22, channels, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * blockAlign, true);
  out.setUint16(32, blockAlign, true);
  out.setUint16(34, 16, true);
  text(36, 'data');
  out.setUint32(40, dataLen, true);

  const data = Array.from({ length: channels }, (_, c) =>
    buffer.getChannelData(c),
  );
  let at = 44;
  for (let i = 0; i < frames; i++) {
    const gain = Math.min(1, (i + 1) / (fade + 1), (frames - i) / (fade + 1));
    for (const channel of data) {
      const v = Math.max(-1, Math.min(1, (channel[first + i] ?? 0) * gain));
      out.setInt16(at, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      at += 2;
    }
  }
  return new Blob([out.buffer], { type: 'audio/wav' });
}

/** "4.2 s" */
export function formatSeconds(seconds: number): string {
  return `${seconds.toFixed(1)} s`;
}
