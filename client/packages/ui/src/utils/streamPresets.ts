import type {
  ContentHint,
  ScreenSharePresetKey,
  StreamSettingsState,
  TrackContentHint,
  ViewerQuality,
} from '@meza/core';
import type {
  ScreenShareCaptureOptions,
  TrackPublishOptions,
  VideoCodec,
} from 'livekit-client';
import { ScreenSharePresets, VideoPreset, VideoQuality } from 'livekit-client';

/**
 * 60 fps presets for games and video. LiveKit ships none, so they are
 * defined here. Bitrates scale LiveKit's 30 fps presets (720p 2 Mbps,
 * 1080p 5 Mbps) by ~1.6-2x: a game is high-entropy content.
 */
const CUSTOM_PRESETS = {
  h720fps60: new VideoPreset(1280, 720, 4_000_000, 60, 'medium'),
  h1080fps60: new VideoPreset(1920, 1080, 8_000_000, 60, 'medium'),
} as const;

/** Map a user-facing preset key to a screen share VideoPreset. */
export function getScreenSharePreset(key: ScreenSharePresetKey): VideoPreset {
  if (key === 'h720fps60' || key === 'h1080fps60') return CUSTOM_PRESETS[key];
  return ScreenSharePresets[key];
}

const SIMULCAST_LAYER_MAP: Record<
  ScreenSharePresetKey,
  ScreenSharePresetKey[]
> = {
  h1080fps60: ['h720fps30', 'h360fps15'],
  h1080fps30: ['h720fps15', 'h360fps3'],
  h1080fps15: ['h720fps5', 'h360fps3'],
  h720fps60: ['h360fps15'],
  h720fps30: ['h360fps15'],
  h720fps15: ['h360fps3'],
  h720fps5: ['h360fps3'],
  h360fps15: ['h360fps3'],
  h360fps3: [],
  original: ['h720fps15', 'h360fps3'],
};

/** Derive simulcast layers from the selected preset. */
export function getSimulcastLayers(key: ScreenSharePresetKey): VideoPreset[] {
  return SIMULCAST_LAYER_MAP[key].map(getScreenSharePreset);
}

const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '';

const isSafari = /^((?!chrome|android).)*safari/i.test(userAgent);

/**
 * Which way the encoder should give when the machine can't keep up.
 *
 * LiveKit sets 'maintain-resolution' on every screen share. Under CPU or
 * bandwidth pressure (a game running beside the encoder), that drops frames
 * to keep pixels, which is what makes a game stream choppy. It also
 * overrides the browser's own contentHint-based choice, so picking "motion"
 * changed nothing here. Follow the hint instead: motion keeps the frame rate
 * and lets resolution drop; detail keeps text sharp and lets frames drop.
 */
export function degradationPreferenceFor(
  hint: TrackContentHint,
): RTCDegradationPreference {
  return hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
}

/**
 * The hint a share starts with. Auto starts as "Text & images" and
 * screenShareController moves it from there.
 */
export function initialTrackHint(mode: ContentHint): TrackContentHint {
  return mode === 'auto' ? 'detail' : mode;
}

/**
 * Codec for a screen share, or undefined for LiveKit's default (VP8).
 *
 * Chromium on Windows has no hardware VP8 encoder, so VP8 encodes in
 * software (libvpx) on the same cores a game is using. H.264 goes through
 * Media Foundation to the GPU's fixed-function encoder (NVENC, Quick Sync,
 * AMF) when one exists, and falls back to OpenH264, which costs about what
 * libvpx does. LiveKit's E2EE worker supports H.264 (it leaves NAL headers
 * clear; same key and AES-GCM as VP8). Every browser Meza supports decodes
 * it. Firefox is left on the default: its encoder path differs.
 */
export function preferredScreenShareCodec(
  ua: string,
  canSendH264: boolean,
): VideoCodec | undefined {
  const isWindows = /Windows NT/i.test(ua);
  const isFirefox = /Firefox\//i.test(ua);
  return isWindows && !isFirefox && canSendH264 ? 'h264' : undefined;
}

/**
 * Hidden override for A/B measurements and as an escape hatch:
 * localStorage['meza:stream_codec'] = 'vp8' | 'h264'. Anything else, or
 * nothing, means automatic.
 */
const CODEC_OVERRIDE_KEY = 'meza:stream_codec';

function codecOverride(): VideoCodec | undefined {
  try {
    const v = globalThis.localStorage?.getItem(CODEC_OVERRIDE_KEY);
    return v === 'vp8' || v === 'h264' ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Whether this browser can send H.264 at all (a build without it can't). */
function canSendH264(): boolean {
  if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) {
    return false;
  }
  return (
    RTCRtpSender.getCapabilities('video')?.codecs.some(
      (c) => c.mimeType.toLowerCase() === 'video/h264',
    ) ?? false
  );
}

/** Build ScreenShareCaptureOptions from store state. */
export function buildCaptureOptions(
  state: StreamSettingsState,
): ScreenShareCaptureOptions {
  const preset = getScreenSharePreset(state.preset);

  // Audio is the caller's: whether to ask for it depends on the platform
  // (see screenShareOwnAudio.ts) and on retries without it.
  return {
    selfBrowserSurface: 'exclude',
    contentHint: initialTrackHint(state.contentHint),
    // Safari 17 bug: any resolution constraint leads to low-res capture.
    ...(isSafari ? {} : { resolution: preset.resolution }),
  };
}

/**
 * How a screen share's audio is encoded. setScreenShareEnabled hands one set
 * of publish options to both of the share's tracks; LiveKit applies these
 * to the audio one only.
 *
 * Without them the share got the room defaults, which suit a microphone:
 * 48 kbps (AudioPresets.music) with Opus DTX, and mono whenever the capture
 * doesn't report two channels. Measured end to end with a 31-tone test
 * signal (music-like), the coding noise between the tones was -31 dB at
 * 48 kbps, -38 dB at 128 kbps, -40 dB at 160 kbps and -41 dB at 192 kbps.
 * DTX stops sending in quiet passages, which music and games have. RED
 * stays off: LiveKit drops it under E2EE anyway, and Opus in-band FEC still
 * covers loss.
 */
const SCREEN_SHARE_AUDIO_PUBLISH = {
  audioPreset: { maxBitrate: 160_000 },
  dtx: false,
  red: false,
  forceStereo: true,
} satisfies TrackPublishOptions;

/** Build TrackPublishOptions from store state. */
export function buildPublishOptions(
  state: StreamSettingsState,
  ua: string = userAgent,
  h264: boolean = canSendH264(),
): TrackPublishOptions {
  const preset = getScreenSharePreset(state.preset);
  const videoCodec = codecOverride() ?? preferredScreenShareCodec(ua, h264);

  return {
    ...SCREEN_SHARE_AUDIO_PUBLISH,
    screenShareEncoding: preset.encoding,
    degradationPreference: degradationPreferenceFor(
      initialTrackHint(state.contentHint),
    ),
    ...(videoCodec ? { videoCodec } : {}),
    // Always on: LiveKit can't add a layer to a live share. Without
    // "Multi-quality broadcasting" this publishes LiveKit's default pair,
    // the share plus a half-size fallback, and screenShareController sends
    // the fallback only while the streamer has CPU and upload to spare.
    simulcast: true,
    ...(state.simulcast
      ? { screenShareSimulcastLayers: getSimulcastLayers(state.preset) }
      : {}),
  };
}

/** Map ViewerQuality to VideoQuality enum, or null for "auto". */
export function viewerQualityToVideoQuality(
  quality: ViewerQuality,
): VideoQuality | null {
  switch (quality) {
    case 'low':
      return VideoQuality.LOW;
    case 'medium':
      return VideoQuality.MEDIUM;
    case 'high':
      return VideoQuality.HIGH;
    case 'auto':
      return null;
  }
}
