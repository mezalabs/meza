import { useToastStore } from '@meza/core';
import { ParticipantEvent, Track } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findDeviceId,
  isShareAudioMic,
  LINUX_OWN_AUDIO_ENDED_NOTICE,
  micConstraints,
  publishLinuxShareAudio,
  waitForDevice,
} from './linuxShareAudio.ts';

/** Just enough of an event emitter for the participant. */
class Emitter {
  private handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  on(event: string, fn: (...args: unknown[]) => void) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)?.add(fn);
    return this;
  }
  off(event: string, fn: (...args: unknown[]) => void) {
    this.handlers.get(event)?.delete(fn);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args);
    return true;
  }
}

const device = (label: string, kind: MediaDeviceKind = 'audioinput') =>
  ({ kind, label, deviceId: `id:${label}` }) as MediaDeviceInfo;

describe('isShareAudioMic', () => {
  it('knows the helpers’ microphones, numbered or not', () => {
    expect(isShareAudioMic(device('Meza screen share audio'))).toBe(true);
    expect(isShareAudioMic(device('Meza screen share audio (2)'))).toBe(true);
    expect(isShareAudioMic(device('Scarlett Solo Mic1'))).toBe(false);
    expect(isShareAudioMic(device('Meza screen share audiophile'))).toBe(false);
  });
});

describe('findDeviceId', () => {
  it('matches the exact label among inputs only', () => {
    const list = [
      device('Meza screen share audio', 'audiooutput'),
      device('Meza screen share audio (2)'),
      device('Meza screen share audio'),
    ];
    expect(findDeviceId(list, 'Meza screen share audio')).toBe(
      'id:Meza screen share audio',
    );
    expect(findDeviceId(list, 'Other')).toBeNull();
  });
});

describe('waitForDevice', () => {
  it('waits for the source to be listed, then gives up', async () => {
    let calls = 0;
    const enumerate = async () =>
      ++calls < 3 ? [] : [device('Meza screen share audio')];
    expect(
      await waitForDevice(enumerate, 'Meza screen share audio', { delayMs: 1 }),
    ).toBe('id:Meza screen share audio');
    expect(calls).toBe(3);
    expect(
      await waitForDevice(async () => [], 'x', { tries: 2, delayMs: 1 }),
    ).toBeNull();
  });
});

describe('micConstraints', () => {
  it('records the device in stereo with no voice processing', () => {
    expect(micConstraints('abc')).toEqual({
      audio: {
        deviceId: { exact: 'abc' },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      },
      video: false,
    });
  });
});

describe('publishLinuxShareAudio', () => {
  let ended: ((why: string) => void) | null;
  let api: {
    available: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onEnded: ReturnType<typeof vi.fn>;
  };
  let mst: { stop: ReturnType<typeof vi.fn>; getSettings: () => object };
  let participant: Emitter & {
    isScreenShareEnabled: boolean;
    publishTrack: ReturnType<typeof vi.fn>;
    unpublishTrack: ReturnType<typeof vi.fn>;
  };
  let publication: {
    source: Track.Source;
    track: { mediaStreamTrack: typeof mst };
  };

  beforeEach(() => {
    ended = null;
    api = {
      available: vi.fn(),
      start: vi.fn(async () => ({ label: 'Meza screen share audio' })),
      stop: vi.fn(),
      onEnded: vi.fn((cb: (why: string) => void) => {
        ended = cb;
        return () => {
          ended = null;
        };
      }),
    };
    mst = { stop: vi.fn(), getSettings: () => ({}) };
    publication = {
      source: Track.Source.ScreenShareAudio,
      track: { mediaStreamTrack: mst },
    };
    participant = Object.assign(new Emitter(), {
      isScreenShareEnabled: true,
      publishTrack: vi.fn(async () => publication),
      unpublishTrack: vi.fn(async () => {}),
    });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => [
          device('Meza screen share audio'),
        ]),
        getUserMedia: vi.fn(async () => ({ getAudioTracks: () => [mst] })),
      },
    });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const run = () =>
    publishLinuxShareAudio(
      participant as never,
      api as unknown as Parameters<typeof publishLinuxShareAudio>[1],
    );

  it('publishes the microphone as the share’s audio', async () => {
    expect(await run()).toBe(true);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith(
      micConstraints('id:Meza screen share audio'),
    );
    expect(participant.publishTrack).toHaveBeenCalledWith(
      mst,
      expect.objectContaining({ source: Track.Source.ScreenShareAudio }),
    );
    expect(api.stop).not.toHaveBeenCalled();
  });

  it('stops the helper when the share’s audio is unpublished', async () => {
    await run();
    participant.emit(ParticipantEvent.LocalTrackUnpublished, publication);
    expect(api.stop).toHaveBeenCalledOnce();
    expect(mst.stop).toHaveBeenCalled();
    expect(ended).toBeNull();
  });

  it('unpublishes the audio when the share’s video ends on its own', async () => {
    await run();
    participant.emit(ParticipantEvent.LocalTrackUnpublished, {
      source: Track.Source.ScreenShare,
    });
    expect(participant.unpublishTrack).toHaveBeenCalledWith(
      publication.track,
      true,
    );
    expect(api.stop).toHaveBeenCalledOnce();
  });

  it('stops sending at once when the helper dies, and says so', async () => {
    const addToast = vi.spyOn(useToastStore.getState(), 'addToast');
    await run();
    ended?.('killed by SIGKILL');
    expect(mst.stop).toHaveBeenCalled();
    expect(participant.unpublishTrack).toHaveBeenCalledWith(
      publication.track,
      true,
    );
    expect(addToast).toHaveBeenCalledWith(LINUX_OWN_AUDIO_ENDED_NOTICE, 'info');
    // Unpublishing afterwards doesn't stop it twice.
    participant.emit(ParticipantEvent.LocalTrackUnpublished, publication);
    expect(api.stop).toHaveBeenCalledOnce();
  });

  it('gives up cleanly when the helper fails or the share already ended', async () => {
    api.start.mockResolvedValueOnce({ error: 'no PipeWire' });
    expect(await run()).toBe(false);
    expect(api.stop).toHaveBeenCalledOnce();

    participant.isScreenShareEnabled = false;
    expect(await run()).toBe(false);
    expect(mst.stop).toHaveBeenCalled();
    expect(participant.publishTrack).not.toHaveBeenCalled();
  });
});
