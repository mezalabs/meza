import { type RemoteParticipant, Track, TrackEvent } from 'livekit-client';
import { describe, expect, it } from 'vitest';
import {
  bufferScreenShare,
  STREAM_BUFFER_MS,
  STREAM_SILENT_GAIN,
  screenShareGain,
} from './streamAudio.ts';

const gain = (o: Partial<Parameters<typeof screenShareGain>[0]>) =>
  screenShareGain({
    listening: true,
    deafened: false,
    outputVolume: 1,
    streamVolume: 1,
    ...o,
  });

describe('screenShareGain', () => {
  it('is silent until the viewer unmutes the stream', () => {
    expect(gain({ listening: false })).toBe(STREAM_SILENT_GAIN);
  });

  it('plays at the output volume times the stream volume', () => {
    expect(gain({ outputVolume: 0.6 })).toBe(0.6);
    expect(gain({ outputVolume: 0.5, streamVolume: 0.5 })).toBe(0.25);
  });

  it('is silent while deafened', () => {
    expect(gain({ deafened: true })).toBe(STREAM_SILENT_GAIN);
  });

  it('never returns 0, which LiveKit would drop before the track attaches', () => {
    expect(gain({ outputVolume: 0 })).toBe(STREAM_SILENT_GAIN);
    expect(gain({ streamVolume: 0 })).toBe(STREAM_SILENT_GAIN);
  });
});

describe('bufferScreenShare', () => {
  const receiver = () => ({ jitterBufferTarget: null as number | null });
  /** A track with a receiver and LiveKit's `once`, which `emit` fires. */
  const track = (receiver: object) => {
    const handlers: Record<string, () => void> = {};
    return {
      receiver,
      once: (event: string, fn: () => void) => {
        handlers[event] = fn;
      },
      emit: (event: string) => handlers[event]?.(),
    };
  };
  const sharer = (
    tracks: Partial<Record<Track.Source, ReturnType<typeof track>>>,
  ) =>
    ({
      getTrackPublication: (source: Track.Source) => {
        const t = tracks[source];
        return t && { track: t };
      },
    }) as unknown as RemoteParticipant;

  it('buffers the audio and the video by the same amount', () => {
    const audio = receiver();
    const video = receiver();
    bufferScreenShare(
      sharer({
        [Track.Source.ScreenShareAudio]: track(audio),
        [Track.Source.ScreenShare]: track(video),
      }),
    );
    expect(audio.jitterBufferTarget).toBe(STREAM_BUFFER_MS);
    expect(video.jitterBufferTarget).toBe(STREAM_BUFFER_MS);
  });

  it('gives a receiver back its default when the track ends', () => {
    const audio = receiver();
    const audioTrack = track(audio);
    bufferScreenShare(sharer({ [Track.Source.ScreenShareAudio]: audioTrack }));
    audioTrack.emit(TrackEvent.Ended);
    expect(audio.jitterBufferTarget).toBeNull();
  });

  it('leaves a share without audio as live as it was', () => {
    const video = receiver();
    bufferScreenShare(sharer({ [Track.Source.ScreenShare]: track(video) }));
    expect(video.jitterBufferTarget).toBeNull();
  });

  it('skips a receiver without jitterBufferTarget', () => {
    const audio = {};
    bufferScreenShare(
      sharer({ [Track.Source.ScreenShareAudio]: track(audio) }),
    );
    expect(audio).toEqual({});
  });
});
