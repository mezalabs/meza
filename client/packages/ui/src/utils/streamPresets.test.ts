import type { ScreenSharePresetKey, StreamSettingsState } from '@meza/core';
import { describe, expect, it } from 'vitest';
import {
  buildPublishOptions,
  degradationPreferenceFor,
  getScreenSharePreset,
  getSimulcastLayers,
  initialTrackHint,
  preferredScreenShareCodec,
} from './streamPresets.ts';

const WIN_ELECTRON =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) meza/0.4.4 Chrome/142.0.0.0 Electron/45.5.0 Safari/537.36';
const WIN_FIREFOX =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';
const MAC_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const LINUX_ELECTRON =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Electron/45.5.0 Safari/537.36';

// Only the fields these functions read; cast so that settings added
// elsewhere don't have to be listed here.
const state = (over: Partial<StreamSettingsState> = {}) =>
  ({
    preset: 'h1080fps30',
    contentHint: 'detail',
    simulcast: false,
    ...over,
  }) as StreamSettingsState;

describe('initialTrackHint', () => {
  it('starts Auto as detail and keeps manual choices', () => {
    expect(initialTrackHint('auto')).toBe('detail');
    expect(initialTrackHint('detail')).toBe('detail');
    expect(initialTrackHint('motion')).toBe('motion');
  });
});

describe('degradationPreferenceFor', () => {
  it('keeps the frame rate for motion and the resolution for detail', () => {
    expect(degradationPreferenceFor('motion')).toBe('maintain-framerate');
    expect(degradationPreferenceFor('detail')).toBe('maintain-resolution');
  });
});

describe('preferredScreenShareCodec', () => {
  it('prefers H.264 on Chromium for Windows', () => {
    expect(preferredScreenShareCodec(WIN_ELECTRON, true)).toBe('h264');
  });

  it('stays on the default when the browser cannot send H.264', () => {
    expect(preferredScreenShareCodec(WIN_ELECTRON, false)).toBeUndefined();
  });

  it('leaves Firefox and other platforms on the default', () => {
    expect(preferredScreenShareCodec(WIN_FIREFOX, true)).toBeUndefined();
    expect(preferredScreenShareCodec(MAC_CHROME, true)).toBeUndefined();
    expect(preferredScreenShareCodec(LINUX_ELECTRON, true)).toBeUndefined();
  });
});

describe('buildPublishOptions', () => {
  it('sets codec and degradation preference on Windows', () => {
    const opts = buildPublishOptions(
      state({ contentHint: 'motion' }),
      WIN_ELECTRON,
      true,
    );
    expect(opts.videoCodec).toBe('h264');
    expect(opts.degradationPreference).toBe('maintain-framerate');
    expect(opts.screenShareEncoding?.maxFramerate).toBe(30);
  });

  it('publishes Auto with the sharpness behaviour', () => {
    const opts = buildPublishOptions(
      state({ contentHint: 'auto' }),
      LINUX_ELECTRON,
      true,
    );
    expect(opts.degradationPreference).toBe('maintain-resolution');
  });

  it('omits the codec elsewhere so LiveKit keeps its default', () => {
    const opts = buildPublishOptions(state(), LINUX_ELECTRON, true);
    expect('videoCodec' in opts).toBe(false);
    expect(opts.degradationPreference).toBe('maintain-resolution');
  });

  it('publishes the audio for music: 160 kbps stereo, no DTX', () => {
    const opts = buildPublishOptions(state(), LINUX_ELECTRON, true);
    expect(opts.audioPreset?.maxBitrate).toBe(160_000);
    expect(opts.forceStereo).toBe(true);
    expect(opts.dtx).toBe(false);
    expect(opts.red).toBe(false);
  });

  it('always publishes a small layer for slow viewers', () => {
    const layer = (preset: ScreenSharePresetKey) => {
      const opts = buildPublishOptions(state({ preset }), LINUX_ELECTRON, true);
      expect(opts.simulcast).toBe(true);
      return opts.screenShareSimulcastLayers?.map((p) => [
        p.height,
        p.encoding.maxFramerate,
        p.encoding.maxBitrate,
      ]);
    };
    expect(layer('h1080fps30')).toEqual([[360, 30, 600_000]]);
    expect(layer('h1080fps60')).toEqual([[360, 30, 600_000]]);
    // Never more than a quarter of the share itself.
    expect(layer('h720fps15')).toEqual([[360, 15, 375_000]]);
    // Too small for a smaller one: LiveKit's default.
    expect(layer('h360fps15')).toBeUndefined();
  });

  it('adds simulcast layers only when enabled', () => {
    const opts = buildPublishOptions(
      state({ preset: 'h1080fps60', simulcast: true }),
      LINUX_ELECTRON,
      true,
    );
    expect(opts.screenShareSimulcastLayers?.map((p) => p.height)).toEqual([
      720, 360,
    ]);
  });
});

describe('60 fps presets', () => {
  it('encode at 60 fps', () => {
    for (const key of ['h720fps60', 'h1080fps60'] as const) {
      const preset = getScreenSharePreset(key);
      expect(preset.encoding.maxFramerate).toBe(60);
      expect(preset.resolution.frameRate).toBe(60);
    }
    expect(getScreenSharePreset('h1080fps60').height).toBe(1080);
  });

  it('have simulcast layers that resolve to presets', () => {
    for (const p of getSimulcastLayers('h720fps60')) {
      expect(p.encoding.maxBitrate).toBeGreaterThan(0);
    }
  });
});
