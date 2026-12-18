import { describe, expect, it } from 'vitest';
import {
  canExcludeOwnAudio,
  displayAudioConstraints,
  keepCapturedAudio,
  ownAudioExcluded,
  wantsShareAudio,
} from './screenShareOwnAudio.ts';

describe('canExcludeOwnAudio', () => {
  it('is supported on Windows 11 and not on Windows 10', () => {
    // Client hints: 13.0.0 and up is Windows 11, 1-10 is Windows 10.
    expect(
      canExcludeOwnAudio({ platform: 'Windows', platformVersion: '13.0.0' }),
    ).toBe(true);
    expect(
      canExcludeOwnAudio({ platform: 'Windows', platformVersion: '19.0.0' }),
    ).toBe(true);
    expect(
      canExcludeOwnAudio({ platform: 'Windows', platformVersion: '10.0.0' }),
    ).toBe(false);
    expect(
      canExcludeOwnAudio({ platform: 'Windows', platformVersion: '0.3.0' }),
    ).toBe(false);
  });

  it('is supported from macOS 14.2', () => {
    const mac = (platformVersion: string) =>
      canExcludeOwnAudio({ platform: 'macOS', platformVersion });
    expect(mac('14.2.0')).toBe(true);
    expect(mac('14.2')).toBe(true);
    expect(mac('14.5.1')).toBe(true);
    expect(mac('15.0.0')).toBe(true);
    expect(mac('26.1.0')).toBe(true);
    expect(mac('14.1.2')).toBe(false);
    expect(mac('13.6.0')).toBe(false);
  });

  it('is not supported on Linux, ChromeOS or an unknown browser', () => {
    expect(
      canExcludeOwnAudio({ platform: 'Linux', platformVersion: '6.12.0' }),
    ).toBe(false);
    expect(
      canExcludeOwnAudio({ platform: 'Chrome OS', platformVersion: '16.0.0' }),
    ).toBe(false);
    expect(canExcludeOwnAudio(null)).toBe(false);
  });

  it('treats a garbled version as the oldest', () => {
    expect(
      canExcludeOwnAudio({ platform: 'Windows', platformVersion: '' }),
    ).toBe(false);
    expect(
      canExcludeOwnAudio({ platform: 'macOS', platformVersion: 'x.y' }),
    ).toBe(false);
  });
});

describe('wantsShareAudio', () => {
  it('uses "Share audio" where our sound is kept out', () => {
    expect(
      wantsShareAudio({ shareAudio: true, shareAudioWithCall: false }, true),
    ).toBe(true);
    expect(
      wantsShareAudio({ shareAudio: false, shareAudioWithCall: true }, true),
    ).toBe(false);
  });

  it('needs the separate opt-in where it would carry the call', () => {
    expect(
      wantsShareAudio({ shareAudio: true, shareAudioWithCall: false }, false),
    ).toBe(false);
    expect(
      wantsShareAudio({ shareAudio: false, shareAudioWithCall: true }, false),
    ).toBe(true);
  });
});

describe('displayAudioConstraints', () => {
  it('asks to restrict our own audio without voice processing, or for no audio', () => {
    expect(displayAudioConstraints(true)).toEqual({
      restrictOwnAudio: true,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });
    expect(displayAudioConstraints(false)).toBe(false);
  });
});

describe('ownAudioExcluded', () => {
  it('trusts the setting or the capability', () => {
    expect(ownAudioExcluded({ setting: true })).toBe(true);
    expect(ownAudioExcluded({ capability: [false, true] })).toBe(true);
    expect(
      ownAudioExcluded({ setting: false, capability: [false, true] }),
    ).toBe(true);
  });

  it('is false when neither says so, or neither is reported', () => {
    expect(ownAudioExcluded({ setting: false, capability: [false] })).toBe(
      false,
    );
    expect(ownAudioExcluded({})).toBe(false);
  });
});

describe('keepCapturedAudio', () => {
  it('drops audio expected to be clean that carries the call', () => {
    expect(
      keepCapturedAudio({
        expectedExclusion: true,
        track: { setting: false, capability: [false] },
      }),
    ).toBe(false);
    expect(keepCapturedAudio({ expectedExclusion: true, track: {} })).toBe(
      false,
    );
  });

  it('keeps clean audio', () => {
    expect(
      keepCapturedAudio({
        expectedExclusion: true,
        track: { setting: true, capability: [false, true] },
      }),
    ).toBe(true);
  });

  it('keeps audio the user chose to share with the call', () => {
    expect(
      keepCapturedAudio({
        expectedExclusion: false,
        track: { setting: false, capability: [false] },
      }),
    ).toBe(true);
  });
});
