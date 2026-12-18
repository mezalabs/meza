/**
 * Pure helpers for turning a failed screen share into something the user can
 * read, and for deciding when to retry without system audio.
 *
 * Errors come from two places in `setScreenShareEnabled`:
 * - capture: `getDisplayMedia()` rejecting with a DOMException, or LiveKit
 *   rejecting the stream it got (no video track);
 * - publish: LiveKit publishing the captured track (signalling, transport,
 *   E2EE). The caller tells these apart, since the error alone can't.
 */

/** Prefix for every screen share console message, so logs can be grepped. */
export const SCREEN_SHARE_LOG_PREFIX = '[meza:screen-share]';

export type ScreenSharePhase = 'capture' | 'publish';

export type ScreenShareErrorKind =
  | 'cancelled'
  | 'permission-denied'
  | 'source-gone'
  | 'audio-failed'
  | 'capture-failed'
  | 'publish-failed';

export interface ScreenShareErrorContext {
  phase: ScreenSharePhase;
  /** Whether the failed attempt asked for system audio. */
  audioRequested: boolean;
  /**
   * True when Meza's own picker chose the source (desktop, not Wayland).
   * The browser's or the OS portal's picker is the user's to cancel, so a
   * NotAllowedError there is usually a cancel, not a denial.
   */
  ownPicker: boolean;
  /** `process.platform`-style name ('darwin', 'win32', 'linux'), if known. */
  platform?: string;
}

export interface ClassifiedScreenShareError {
  kind: ScreenShareErrorKind;
  /** What to show the user, or null when there's nothing to say (a cancel). */
  message: string | null;
}

/**
 * Why system audio can fail on Linux: Chromium captures it from the default
 * output's PulseAudio monitor (PipeWire serves it through pipewire-pulse).
 * With bare ALSA there is no monitor to open.
 */
const LINUX_AUDIO_HINT =
  ' On Linux this needs PulseAudio, or PipeWire with pipewire-pulse.';

function audioHint(platform: string | undefined): string {
  return platform === 'linux' ? LINUX_AUDIO_HINT : '';
}

/** Shown when a share went ahead without the system audio it asked for. */
export function audioFallbackNotice(platform: string | undefined): string {
  return `Sharing without sound: system audio couldn't be captured.${audioHint(platform)}`;
}

function errorName(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err) {
    const name = (err as { name: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return '';
}

function errorMessage(err: unknown): string {
  if (err instanceof Error || (err && typeof err === 'object')) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string') return msg;
  }
  return typeof err === 'string' ? err : '';
}

/** A short, human reason taken from the error, for the end of a message. */
function reasonSuffix(err: unknown): string {
  const msg = errorMessage(err).trim();
  const name = errorName(err);
  const reason = msg || name;
  if (!reason) return '';
  return ` (${reason.replace(/\.$/, '')})`;
}

const VIDEO_WORDS = /\b(video|screen|window|tab|display)\b/i;
const AUDIO_WORDS = /\baudio\b/i;

/**
 * Whether a capture error was caused by the audio half of the request.
 *
 * Chromium reports a failed loopback capture as
 * `NotReadableError: Could not start audio source` (seen on Windows), and
 * some paths surface it as an AbortError. With Meza's own picker the video
 * source was picked and validated already, so an unlabeled NotReadable or
 * Abort with audio requested is most likely audio too; anything that names
 * video is not. Elsewhere only an error that says "audio" counts.
 */
export function isAudioCaptureError(
  err: unknown,
  ctx: Pick<ScreenShareErrorContext, 'phase' | 'audioRequested' | 'ownPicker'>,
): boolean {
  if (ctx.phase !== 'capture' || !ctx.audioRequested) return false;
  const name = errorName(err);
  if (name !== 'NotReadableError' && name !== 'AbortError') return false;
  const msg = errorMessage(err);
  if (AUDIO_WORDS.test(msg)) return true;
  if (VIDEO_WORDS.test(msg)) return false;
  return ctx.ownPicker;
}

/**
 * Whether to retry the share once with video only. Only where a retry is
 * invisible to the user: Meza's own picker, which can re-arm the source it
 * chose. The web and Wayland paths would show the browser's or the OS
 * portal's picker a second time.
 */
export function shouldRetryWithoutAudio(
  err: unknown,
  ctx: Pick<
    ScreenShareErrorContext,
    'phase' | 'audioRequested' | 'ownPicker'
  > & {
    canRetry: boolean;
  },
): boolean {
  return ctx.canRetry && isAudioCaptureError(err, ctx);
}

const MAC_SCREEN_RECORDING_HINT =
  ' Allow Meza in System Settings → Privacy & Security → Screen Recording, then restart the app.';

/** Classify a screen share failure and word it for the user. */
export function classifyScreenShareError(
  err: unknown,
  ctx: ScreenShareErrorContext,
): ClassifiedScreenShareError {
  if (ctx.phase === 'publish') {
    return {
      kind: 'publish-failed',
      message: `Your screen was captured but couldn't be sent to the call${reasonSuffix(err)}.`,
    };
  }

  const name = errorName(err);
  const msg = errorMessage(err);
  const macHint = ctx.platform === 'darwin' ? MAC_SCREEN_RECORDING_HINT : '';

  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError': {
      // Chromium says "Permission denied by system" when the OS blocks
      // capture; a plain "Permission denied" in a browser is the user
      // closing its picker.
      const bySystem = /system/i.test(msg);
      if (!ctx.ownPicker && !bySystem && name === 'NotAllowedError') {
        return { kind: 'cancelled', message: null };
      }
      return {
        kind: 'permission-denied',
        message: `Screen sharing was blocked: permission denied.${macHint}`,
      };
    }
    case 'NotFoundError':
      return {
        kind: 'source-gone',
        message:
          'The screen or window you picked is no longer available. Pick it again.',
      };
    default:
      break;
  }

  if (isAudioCaptureError(err, ctx)) {
    return {
      kind: 'audio-failed',
      message: `Couldn't start sharing: system audio couldn't be captured.${audioHint(ctx.platform)}`,
    };
  }

  return {
    kind: 'capture-failed',
    message: `Couldn't capture your screen${reasonSuffix(err)}.${macHint}`,
  };
}
