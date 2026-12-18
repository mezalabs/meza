/**
 * Keeping Meza's own sound out of a screen share's audio.
 *
 * System audio capture records everything the sharer's computer plays,
 * Meza's voice call and the streams it is watching included, so viewers
 * would hear themselves back through the stream. Chromium can leave its own
 * audio out when getDisplayMedia is asked with `restrictOwnAudio: true`:
 *
 * - Windows 11: WASAPI process loopback that excludes the audio service's
 *   process tree (Windows 10 has no such API).
 * - macOS 14.2+: a Core Audio tap that excludes the audio service.
 * - Everywhere else (Windows 10, older macOS, Linux PulseAudio/PipeWire
 *   monitors): not available. Chromium silently ignores the constraint and
 *   captures everything.
 *
 * Electron 45 honours the constraint for `audio: 'loopback'` from
 * setDisplayMediaRequestHandler (electron/electron#52455). In browsers it
 * applies to "Share system audio".
 *
 * These helpers are pure so they can be tested in node.
 */

import type { AudioCaptureOptions } from 'livekit-client';

/** The bits of `navigator.userAgentData` this module needs. */
export interface UaPlatform {
  /** `userAgentData.platform`: 'Windows', 'macOS', 'Linux', ... */
  platform: string;
  /** The high-entropy `platformVersion`, e.g. '15.0.0' or '14.2.1'. */
  platformVersion: string;
}

function versionParts(v: string): number[] {
  return v.split('.').map((p) => Number.parseInt(p, 10) || 0);
}

function atLeast(version: string, min: readonly number[]): boolean {
  const parts = versionParts(version);
  for (let i = 0; i < min.length; i++) {
    const a = parts[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * Whether this platform can capture system audio without Meza's own, as
 * Chromium decides it (media::IsRestrictOwnAudioSupported). On Windows the
 * client hints report 13.0.0 and up for Windows 11, 1-10 for Windows 10.
 * Unknown (no client hints: Firefox, Safari) counts as no.
 */
export function canExcludeOwnAudio(ua: UaPlatform | null): boolean {
  if (!ua) return false;
  switch (ua.platform) {
    case 'Windows':
      return atLeast(ua.platformVersion, [13]);
    case 'macOS':
      return atLeast(ua.platformVersion, [14, 2]);
    default:
      return false;
  }
}

/** The settings that decide whether a share asks for audio. */
export interface ShareAudioPrefs {
  /** "Share audio" where Meza's own sound is kept out. Default on. */
  shareAudio: boolean;
  /**
   * "Share audio" where it can't be: viewers would also hear the call.
   * Default off, so only someone who chose it gets the echo.
   */
  shareAudioWithCall: boolean;
}

/** Whether to ask for audio, given which kind of capture this platform has. */
export function wantsShareAudio(
  prefs: ShareAudioPrefs,
  canExclude: boolean,
): boolean {
  return canExclude ? prefs.shareAudio : prefs.shareAudioWithCall;
}

/**
 * The getDisplayMedia audio constraint for a share: always ask Chromium to
 * leave our own audio out (ignored where unsupported), and turn off the
 * voice processing meant for microphones. Chromium applies echo
 * cancellation, noise suppression and auto gain to system audio unless
 * told not to; they mangle music and games, and on Linux (PulseAudio and
 * PipeWire monitors) echo cancellation with auto gain turns the captured
 * system audio into silence.
 */
export function displayAudioConstraints(
  wanted: boolean,
): false | DisplayAudioConstraints {
  if (!wanted) return false;
  return {
    restrictOwnAudio: true,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
}

/**
 * LiveKit passes screen share audio options to getDisplayMedia unchanged;
 * its type doesn't know `restrictOwnAudio` yet (nor does lib.dom).
 */
export type DisplayAudioConstraints = AudioCaptureOptions & {
  restrictOwnAudio?: boolean;
};

/** What a captured audio track reports about `restrictOwnAudio`. */
export interface OwnAudioTrackInfo {
  /** `getSettings().restrictOwnAudio` */
  setting?: boolean;
  /** `getCapabilities().restrictOwnAudio` */
  capability?: readonly boolean[];
}

/**
 * Whether a captured display audio track has Meza's own audio left out.
 * Blink sets the setting to "requested and supported" and lists `true` in
 * the capabilities only where it is supported; either is enough. A browser
 * that reports neither (older Chromium, other engines) counts as no.
 */
export function ownAudioExcluded(info: OwnAudioTrackInfo): boolean {
  return info.setting === true || info.capability?.includes(true) === true;
}

/**
 * After a desktop share starts with system audio: keep it, or drop the audio
 * track because it carries the call although the user only agreed to audio
 * without it. When they turned on "share audio with the call" there is
 * nothing to protect.
 */
export function keepCapturedAudio(opts: {
  /** Which setting asked for audio: the one that assumes exclusion? */
  expectedExclusion: boolean;
  track: OwnAudioTrackInfo;
}): boolean {
  if (!opts.expectedExclusion) return true;
  return ownAudioExcluded(opts.track);
}

export const OWN_AUDIO_DROPPED_NOTICE =
  "Sharing without sound: this computer can't keep the call out of shared audio, so viewers would hear themselves.";

export const SHARE_AUDIO_WITH_CALL_HINT =
  "This computer can't keep Meza's sound out of shared audio: viewers will hear the call echo back.";

/**
 * Where the OS portal picks the source (Linux Wayland), Meza's picker and its
 * audio switch never show, so say where the switch is.
 */
export const PORTAL_AUDIO_HINT =
  'Sharing without sound. To share what your computer plays, turn on “Share audio” in Settings → Screen Share.';
